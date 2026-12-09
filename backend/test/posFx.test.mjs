import test from 'node:test';
import assert from 'node:assert/strict';
import { round2 } from '../posPricing.mjs';
import { fxRateOf, fxDateOf, ensureDailyRate, getDailyRate } from '../posFx.mjs';

// Firestore falso mínimo: colección -> doc -> { get, create, update }.
function fakeDb(initial = {}) {
  const store = new Map(Object.entries(initial));
  const writes = [];
  const db = {
    store, writes,
    collection: (col) => ({
      doc: (id) => {
        const key = `${col}/${id}`;
        return {
          id,
          get: async () => ({ exists: store.has(key), data: () => store.get(key) }),
          create: async (data) => {
            if (store.has(key)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
            store.set(key, data); writes.push(['create', key]);
          },
          update: async (patch) => { store.set(key, { ...store.get(key), ...patch }); writes.push(['update', key]); },
        };
      },
    }),
  };
  return db;
}

const blueFetch = (compra = 1655, venta = 1675) => async () => ({ ok: true, json: async () => ({ compra, venta }) });

test('fxRateOf: promedio de compra y venta', () => {
  assert.equal(fxRateOf({ compra: 1655, venta: 1675 }), 1665);
  assert.equal(fxRateOf({ compra: 1655.5, venta: 1675 }), 1665.25);
  assert.equal(fxRateOf({ compra: 1655.55, venta: 1675 }), round2((1655.55 + 1675) / 2));
  assert.equal(fxRateOf({ compra: 1655.55, venta: 1675 }), 1665.28);
  assert.throws(() => fxRateOf({ compra: 0, venta: 1675 }), /Cotización inválida/);
  assert.throws(() => fxRateOf({ compra: 'x', venta: 1675 }), /Cotización inválida/);
});

test('fxDateOf: fecha en hora Argentina', () => {
  assert.equal(fxDateOf(Date.parse('2026-12-10T02:30:00Z')), '2026-12-09');
});

test('ensureDailyRate: sin cotización guardada trae el blue, guarda y escribe en Odoo', async () => {
  const db = fakeDb();
  const odoo = [];
  const r = await ensureDailyRate({ date: '2026-12-09', db, fetchImpl: blueFetch(), writeOdooRate: async (d, rate) => { odoo.push([d, rate]); return 77; } });
  assert.equal(r.rate, 1665);
  assert.equal(r.source, 'blue');
  assert.equal(r.date, '2026-12-09');
  assert.deepEqual(odoo, [['2026-12-09', 1665]]);
  assert.equal(r.odooRateId, 77);
  assert.equal(db.store.get('pos_fx/2026-12-09').rate, 1665);
});

test('ensureDailyRate: con cotización ya guardada no llama a nadie', async () => {
  const db = fakeDb({ 'pos_fx/2026-12-09': { date: '2026-12-09', rate: 1600, source: 'blue' } });
  const r = await ensureDailyRate({
    date: '2026-12-09', db,
    fetchImpl: async () => { throw new Error('no debería'); },
    writeOdooRate: async () => { throw new Error('no debería'); },
  });
  assert.equal(r.rate, 1600);
  assert.deepEqual(db.writes, []);
});

test('ensureDailyRate: si Odoo falla guarda igual con odooError', async () => {
  const db = fakeDb();
  const r = await ensureDailyRate({ date: '2026-12-09', db, fetchImpl: blueFetch(), writeOdooRate: async () => { throw new Error('No puedes crear informes'); } });
  assert.equal(r.rate, 1665);
  assert.match(r.odooError, /No puedes crear informes/);
  assert.match(db.store.get('pos_fx/2026-12-09').odooError, /No puedes crear informes/);
});

test('ensureDailyRate: si dolarapi falla tira y no guarda nada', async () => {
  const db = fakeDb();
  await assert.rejects(
    ensureDailyRate({ date: '2026-12-09', db, fetchImpl: async () => { throw new Error('red caída'); } }),
    /No hay cotización del dólar de hoy/,
  );
  assert.deepEqual(db.writes, []);
});

test('ensureDailyRate: si otro la creó antes devuelve la existente', async () => {
  const db = fakeDb();
  const realCollection = db.collection;
  db.collection = (col) => {
    const c = realCollection(col);
    return { doc: (id) => ({ ...c.doc(id), create: async () => {
      db.store.set(`${col}/${id}`, { date: id, rate: 1700, source: 'blue' });
      throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
    } }) };
  };
  const r = await ensureDailyRate({ date: '2026-12-09', db, fetchImpl: blueFetch(), writeOdooRate: null });
  assert.equal(r.rate, 1700);
});

test('getDailyRate: solo lectura, null si no hay', async () => {
  const db = fakeDb({ 'pos_fx/2026-12-09': { rate: 1600 } });
  assert.equal((await getDailyRate('2026-12-09', db)).rate, 1600);
  assert.equal(await getDailyRate('2026-12-08', db), null);
});

// ---- Cobro en dólares ----
import { settleUsdPayments } from '../posFx.mjs';

const fx = { rate: 1665, due: 50000 };
const usdPay = (usd) => ({ methodId: 'efectivo_usd', detailId: null, amount: null, usd });

test('settleUsdPayments: único medio, paga de más y el vuelto va en pesos enteros', () => {
  const [p] = settleUsdPayments([usdPay(40)], fx);
  assert.equal(p.amount, 50000);
  assert.equal(p.change, 16600);
  assert.equal(p.usd, 40);
  assert.equal(p.rate, 1665);
});

test('settleUsdPayments: único medio, un centavo de dólar abajo se acepta sin vuelto', () => {
  const [p] = settleUsdPayments([usdPay(30.03)], fx); // 49.999,95
  assert.equal(p.amount, 50000);
  assert.equal(p.change, 0);
});

test('settleUsdPayments: único medio que no alcanza dice cuántos dólares faltan', () => {
  assert.throws(() => settleUsdPayments([usdPay(30)], fx), /Faltan US\$ 0,03/); // 49.950
});

test('settleUsdPayments: pago dividido, el USD cubre el resto (tolerancia de centavos) y no hay vuelto', () => {
  const credito = { methodId: 'credito', detailId: '6', amount: 20000 };
  const out = settleUsdPayments([usdPay(18.02), credito], fx); // 30.003,30
  assert.equal(out[0].amount, 30000);
  assert.equal(out[0].change, 0);
  assert.equal(out[0].usd, 18.02);
  assert.deepEqual(out[1], credito);
});

test('settleUsdPayments: pago dividido que no suma el total tira como los pagos en pesos', () => {
  const credito = { methodId: 'credito', detailId: '6', amount: 20000 };
  assert.throws(() => settleUsdPayments([usdPay(10), credito], fx), /Los pagos suman \$ 36\.650 y el total es \$ 50\.000/);
});

// ---- Cron de las 9:00: solo con Efectivo USD activo ----
import { shouldFixDailyRate, dailyFxJob } from '../posFx.mjs';

test('shouldFixDailyRate: solo si Efectivo USD está activo', () => {
  assert.equal(shouldFixDailyRate([{ id: 'efectivo', active: true }, { id: 'efectivo_usd', active: true }]), true);
  assert.equal(shouldFixDailyRate([{ id: 'efectivo_usd' }]), true);
  assert.equal(shouldFixDailyRate([{ id: 'efectivo_usd', active: false }]), false);
  assert.equal(shouldFixDailyRate([{ id: 'efectivo', active: true }]), false);
  assert.equal(shouldFixDailyRate([]), false);
  assert.equal(shouldFixDailyRate(null), false);
});

test('dailyFxJob: con Efectivo USD inactivo no fija cotización; activo, la fija', async () => {
  let ensured = 0;
  const logs = [];
  const ensure = async () => { ensured += 1; };
  const log = (msg) => logs.push(msg);
  await dailyFxJob({ loadMethods: async () => [{ id: 'efectivo_usd', active: false }], ensure, log });
  assert.equal(ensured, 0);
  assert.deepEqual(logs, ['[fx] Efectivo USD inactivo: no se fija cotización']);
  await dailyFxJob({ loadMethods: async () => [{ id: 'efectivo_usd', active: true }], ensure, log });
  assert.equal(ensured, 1);
  assert.equal(logs.length, 1);
});
