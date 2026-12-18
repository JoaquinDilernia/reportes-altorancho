import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runMpCycle, runScheduledMpCycle, linkMpPayment, saveOrderMpChanges, listOpenMpOrders, listOpenRefundOrders, defaultMpDeps,
} from '../posMpJob.mjs';
import { MP_UNAVAILABLE, computeMpOpen } from '../posMpService.mjs';
import { DEFAULT_PAYMENT_METHODS, DEFAULT_LOCALES, withMethodDefaults } from '../posConfig.mjs';
import { createFakeFirestore } from './helpers/fakeFirestore.mjs';

const methodsById = new Map(DEFAULT_PAYMENT_METHODS.map((m) => [m.id, withMethodDefaults(m)]));
const customer = { docNumber: '30123456', name: 'Ana Pérez', phone: '11' };
const soldAt = new Date('2026-12-15T14:30:00-03:00');
const deadline = '2026-12-18T17:30:00.000Z';
const transferOrder = (extra = {}) => ({
  id: 'o1', number: 'BL-0001', localId: 'BL', status: 'confirmado', createdAt: soldAt, sentAt: soldAt, confirmedAt: soldAt, customer,
  payments: [{ methodId: 'transferencia', amount: 10000 }], totals: { collect: 10000, total: 10000 }, lines: [],
  odooOrders: [{ group: 'local', odooOrderId: 9000, odooOrderName: 'S9000' }, { group: 'rolon', odooOrderId: 9001, odooOrderName: 'S9001' }],
  mp: { 'transferencia:#1': { status: 'pendiente', amount: 10000, checkedAt: '2026-12-15T17:30:00.000Z', deadline } },
  mpOpen: true, mpPendingAccepted: true, pickingWarningOn: true, ...extra,
});
const posnetOrder = (extra = {}) => ({
  ...transferOrder(), id: 'o2', number: 'BL-0002', mpPendingAccepted: false, pickingWarningOn: false,
  payments: [{ methodId: 'debito', detailId: '', amount: 10000 }],
  mp: { 'debito:': { status: 'pendiente', amount: 10000, checkedAt: '2026-12-15T17:30:00.000Z' } }, ...extra,
});
const mpPay = (id, extra = {}) => ({
  id, amount: 10000, status: 'approved', createdAt: '2026-12-15T18:00:00.000Z', kind: 'transfer', storeId: null, payerDoc: '27301234565', ...extra,
});
const fakeMp = (payments, { failFirst = false } = {}) => {
  let n = 0;
  return {
    async searchPayments() { n += 1; if (failFirst && n === 1) throw new Error('Mercado Pago respondió 503'); return payments; },
    async getPayment(id) { return payments.find((p) => p.id === id) ?? null; },
  };
};

function fakeDeps(orders, { mp = fakeMp([]), owners = new Map() } = {}) {
  const calls = [];
  const saved = new Map(orders.map((o) => [o.id, structuredClone(o)]));
  const deps = {
    mp,
    listOpenOrders: async () => orders,
    getPaymentMethodsById: async () => methodsById,
    getLocale: async (id) => DEFAULT_LOCALES.find((l) => l.id === id),
    // Como el real: deja afuera los links de la misma venta.
    loadUsedMpIds: async (ids, exceptOrderId) => new Set([...owners].filter(([, o]) => o !== exceptOrderId).map(([id]) => id)),
    linkPayment: async (orderId, key, paymentId) => {
      calls.push(['linkPayment', orderId, key, paymentId]);
      if (owners.has(paymentId) && owners.get(paymentId) !== orderId) return false;
      owners.set(paymentId, orderId);
      return true;
    },
    saveOrderMp: async (orderId, patch) => {
      calls.push(['saveOrderMp', orderId, patch]);
      const cur = saved.get(orderId);
      const next = { ...cur, ...(patch.mp ? { mp: { ...cur.mp, ...patch.mp } } : {}), ...('mpOpen' in patch ? { mpOpen: patch.mpOpen } : {}), ...('pickingWarningCleared' in patch ? { pickingWarningCleared: patch.pickingWarningCleared } : {}) };
      saved.set(orderId, next);
      return next;
    },
    setPickingWarning: async (names, on) => { calls.push(['setPickingWarning', names, on]); },
  };
  return { deps, calls, saved, owners };
}
const named = (calls, name) => calls.filter((c) => c[0] === name);
// Con la conciliación prendida (MP_RECONCILE=1) un verificado sigue en el cruce; se restaura al terminar el test.
function reconcileOn(t, value = '1') {
  const prev = process.env.MP_RECONCILE;
  if (value === null) delete process.env.MP_RECONCILE; else process.env.MP_RECONCILE = value;
  t.after(() => { if (prev === undefined) delete process.env.MP_RECONCILE; else process.env.MP_RECONCILE = prev; });
}

test('runMpCycle: pendiente que aparece → verificado, liga el pago y saca la nota del remito', async () => {
  const { deps, calls, saved, owners } = fakeDeps([transferOrder()], { mp: fakeMp([mpPay('900')]) });
  const now = new Date('2026-12-15T16:00:00-03:00');
  const res = await runMpCycle(deps, now);
  assert.deepEqual(res, { checked: 1, verified: 1, expired: 0, reconciled: 0, errors: [] });
  assert.deepEqual(named(calls, 'linkPayment'), [['linkPayment', 'o1', 'transferencia:#1', '900']]);
  assert.equal(owners.get('900'), 'o1');
  const entry = saved.get('o1').mp['transferencia:#1'];
  assert.equal(entry.status, 'verificado');
  assert.equal(entry.paymentId, '900');
  assert.equal(entry.deadline, deadline, 'conserva el plazo original');
  assert.equal(entry.checkedAt, now.toISOString());
  assert.deepEqual(named(calls, 'setPickingWarning'), [['setPickingWarning', ['S9000', 'S9001'], false]]);
  assert.equal(saved.get('o1').pickingWarningCleared, true);
});

test('runMpCycle: si Odoo falla al sacar la nota, lo cuenta y la vuelve a sacar en la próxima vuelta', async () => {
  const { deps, calls, saved } = fakeDeps([transferOrder()], { mp: fakeMp([mpPay('900')]) });
  deps.setPickingWarning = async () => { throw new Error('Odoo no responde'); };
  const res = await runMpCycle(deps, new Date('2026-12-15T16:00:00-03:00'));
  assert.equal(res.verified, 1);
  assert.deepEqual(res.errors, ['BL-0001: Odoo no responde']);
  assert.equal(saved.get('o1').mp['transferencia:#1'].status, 'verificado');
  assert.equal(saved.get('o1').pickingWarningCleared, undefined);
  // Próxima vuelta: ya verificada, sin consultar Mercado Pago, saca la nota.
  const next = fakeDeps([saved.get('o1')], { mp: { searchPayments: async () => { throw new Error('no debería consultar'); }, getPayment: async () => null } });
  const r2 = await runMpCycle(next.deps, new Date('2026-12-15T16:15:00-03:00'));
  assert.deepEqual(r2, { checked: 0, verified: 0, expired: 0, reconciled: 0, errors: [] });
  assert.deepEqual(named(next.calls, 'setPickingWarning'), [['setPickingWarning', ['S9000', 'S9001'], false]]);
  assert.equal(next.saved.get('o1').pickingWarningCleared, true);
  assert.equal(named(calls, 'linkPayment').length, 1);
});

test('runMpCycle: el pago ya ligado a otra venta no se toma (queda pendiente y la nota queda)', async () => {
  const { deps, calls, saved } = fakeDeps([transferOrder()], { mp: fakeMp([mpPay('900')]) });
  // Se liga a otra venta entre la consulta y la escritura.
  deps.linkPayment = async (orderId, key, paymentId) => { calls.push(['linkPayment', orderId, key, paymentId]); return false; };
  const res = await runMpCycle(deps, new Date('2026-12-15T16:00:00-03:00'));
  assert.equal(res.verified, 0);
  const entry = saved.get('o1').mp['transferencia:#1'];
  assert.equal(entry.status, 'pendiente');
  assert.equal(entry.paymentId, undefined);
  assert.deepEqual(named(calls, 'setPickingWarning'), []);
});

test('runMpCycle: pendiente con deadline vencido → no_encontrado (la nota queda)', async () => {
  const { deps, calls, saved } = fakeDeps([transferOrder()]);
  const res = await runMpCycle(deps, new Date('2026-12-18T15:00:00-03:00'));
  assert.deepEqual(res, { checked: 1, verified: 0, expired: 1, reconciled: 0, errors: [] });
  assert.equal(saved.get('o1').mp['transferencia:#1'].status, 'no_encontrado');
  assert.deepEqual(named(calls, 'setPickingWarning'), []);
  // Antes del plazo sigue pendiente (y se actualiza checkedAt).
  const second = fakeDeps([transferOrder()]);
  const now = new Date('2026-12-18T14:00:00-03:00');
  const r2 = await runMpCycle(second.deps, now);
  assert.equal(r2.expired, 0);
  assert.equal(second.saved.get('o1').mp['transferencia:#1'].status, 'pendiente');
  assert.equal(second.saved.get('o1').mp['transferencia:#1'].checkedAt, now.toISOString());
});

test('runMpCycle: venta anulada → mpOpen false y no toca nada más', async () => {
  const mp = { searchPayments: async () => { throw new Error('no debería consultar'); }, getPayment: async () => null };
  const { deps, calls, saved } = fakeDeps([transferOrder({ status: 'anulado' })], { mp });
  const res = await runMpCycle(deps, new Date('2026-12-16T15:00:00-03:00'));
  assert.deepEqual(res, { checked: 0, verified: 0, expired: 0, reconciled: 0, errors: [] });
  assert.deepEqual(calls, [['saveOrderMp', 'o1', { mpOpen: false }]]);
  assert.equal(saved.get('o1').mpOpen, false);
  assert.equal(saved.get('o1').mp['transferencia:#1'].status, 'pendiente');
});

test('runMpCycle: error de Mercado Pago en una orden → sigue con las otras y lo cuenta en errors', async () => {
  const other = transferOrder({ id: 'o3', number: 'BL-0003' });
  const { deps, saved } = fakeDeps([transferOrder(), other], { mp: fakeMp([mpPay('900')], { failFirst: true }) });
  const res = await runMpCycle(deps, new Date('2026-12-15T16:00:00-03:00'));
  assert.equal(res.checked, 2);
  assert.equal(res.verified, 1);
  assert.deepEqual(res.errors, [`BL-0001: ${MP_UNAVAILABLE}`]);
  assert.equal(saved.get('o1').mp['transferencia:#1'].status, 'pendiente');
  assert.equal(saved.get('o3').mp['transferencia:#1'].status, 'verificado');
  // Un error que no es de Mercado Pago (config, Firestore) tampoco frena.
  const broken = fakeDeps([transferOrder({ localId: 'XX' }), other], { mp: fakeMp([mpPay('900')]) });
  const getLocale = broken.deps.getLocale;
  broken.deps.getLocale = async (id) => { if (id === 'XX') throw new Error('Local desconocido: XX'); return getLocale(id); };
  const r2 = await runMpCycle(broken.deps, new Date('2026-12-15T16:00:00-03:00'));
  assert.deepEqual(r2.errors, ['BL-0001: Local desconocido: XX']);
  assert.equal(broken.saved.get('o3').mp['transferencia:#1'].status, 'verificado');
});

test('runMpCycle: posnet sin verificar el día siguiente → no_encontrado', async () => {
  const sameDay = fakeDeps([posnetOrder()]);
  await runMpCycle(sameDay.deps, new Date('2026-12-15T23:50:00-03:00'));
  assert.equal(sameDay.saved.get('o2').mp['debito:'].status, 'pendiente');
  const nextDay = fakeDeps([posnetOrder()]);
  const res = await runMpCycle(nextDay.deps, new Date('2026-12-16T00:10:00-03:00'));
  assert.equal(res.expired, 1);
  assert.equal(nextDay.saved.get('o2').mp['debito:'].status, 'no_encontrado');
  assert.deepEqual(named(nextDay.calls, 'setPickingWarning'), [], 'posnet no lleva nota en el remito');
});

test('runMpCycle: verificado, dudoso, conciliado o venta sin confirmar no se consultan', async (t) => {
  reconcileOn(t);
  const mp = { searchPayments: async () => { throw new Error('no debería consultar'); }, getPayment: async () => null };
  const { deps, calls } = fakeDeps([
    transferOrder({ pickingWarningCleared: true, mp: { 'transferencia:#1': { status: 'verificado', paymentId: '900', amount: 10000 } } }),
    transferOrder({ id: 'o4', mp: { 'transferencia:#1': { status: 'dudoso', candidates: ['901'], amount: 10000 } } }),
    transferOrder({ id: 'o5', status: 'error' }),
  ], { mp });
  const res = await runMpCycle(deps, new Date('2026-12-16T15:00:00-03:00'));
  assert.deepEqual(res, { checked: 0, verified: 0, expired: 0, reconciled: 0, errors: [] });
  assert.deepEqual(calls, []);
});

test('runMpCycle: con otra transferencia de la venta sin verificar la nota queda', async () => {
  const order = transferOrder({
    payments: [{ methodId: 'transferencia', amount: 10000 }, { methodId: 'transferencia', amount: 5000 }],
    totals: { collect: 15000, total: 15000 },
    mp: {
      'transferencia:#1': { status: 'pendiente', amount: 10000, checkedAt: '2026-12-15T17:30:00.000Z', deadline },
      'transferencia:#2': { status: 'pendiente', amount: 5000, checkedAt: '2026-12-15T17:30:00.000Z', deadline },
    },
  });
  const { deps, calls, saved } = fakeDeps([order], { mp: fakeMp([mpPay('900')]) });
  const res = await runMpCycle(deps, new Date('2026-12-15T16:00:00-03:00'));
  assert.equal(res.verified, 1);
  assert.equal(saved.get('o1').mp['transferencia:#2'].status, 'pendiente');
  assert.deepEqual(named(calls, 'setPickingWarning'), []);
});

test('runScheduledMpCycle: no arranca una vuelta si la anterior sigue corriendo', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let listed = 0;
  const deps = { listOpenOrders: async () => { listed += 1; await gate; return []; } };
  const first = runScheduledMpCycle(() => deps);
  const second = await runScheduledMpCycle(() => deps);
  assert.equal(second, null);
  release();
  assert.deepEqual(await first, { checked: 0, verified: 0, expired: 0, reconciled: 0, errors: [] });
  assert.equal(listed, 1);
  await runScheduledMpCycle(() => deps);
  assert.equal(listed, 2, 'terminada la anterior, la próxima corre');
});

// ---- Firestore ----
test('linkMpPayment: liga un pago libre o propio; uno de otra venta no', async () => {
  const db = createFakeFirestore();
  await db.collection('pos_mp_links').doc('902').set({ orderId: 'o2', key: 'debito:' });
  assert.equal(await linkMpPayment(db, 'o1', 'transferencia:#1', '900'), true);
  assert.deepEqual((await db.collection('pos_mp_links').doc('900').get()).data().orderId, 'o1');
  assert.equal(await linkMpPayment(db, 'o1', 'transferencia:#1', '900'), true);
  assert.equal(await linkMpPayment(db, 'o1', 'transferencia:#1', '902'), false);
  assert.equal(await linkMpPayment(db, 'o1', 'transferencia:#2', '900'), false, 'otro cobro de la misma venta no lo toma');
  assert.equal((await db.collection('pos_mp_links').doc('902').get()).data().orderId, 'o2');
});

test('saveOrderMpChanges: solo pisa cobros que siguen pendientes y recalcula mpOpen; anulada solo mpOpen', async (t) => {
  reconcileOn(t);
  const db = createFakeFirestore();
  await db.collection('pos_orders').doc('o1').set({
    status: 'confirmado', mpOpen: true,
    mp: { 'transferencia:#1': { status: 'pendiente' }, 'debito:': { status: 'resuelto', resolvedBy: 'Nancy' } },
  });
  const saved = await saveOrderMpChanges(db, 'o1', { mp: { 'transferencia:#1': { status: 'verificado', paymentId: '900' }, 'debito:': { status: 'no_encontrado' } } });
  assert.equal(saved.mp['debito:'].status, 'resuelto', 'lo que resolvió administración no se pisa');
  const data = (await db.collection('pos_orders').doc('o1').get()).data();
  assert.equal(data.mp['transferencia:#1'].status, 'verificado');
  assert.equal(data.mp['debito:'].status, 'resuelto');
  assert.equal(data.mpOpen, true, 'verificado sigue abierto hasta conciliar');
  await db.collection('pos_orders').doc('o2').set({ status: 'confirmado', mpOpen: true, mp: { 'debito:': { status: 'pendiente' } } });
  await db.collection('pos_orders').doc('o3').set({ status: 'anulado', mpOpen: true, mp: { 'debito:': { status: 'pendiente' } } });
  await saveOrderMpChanges(db, 'o3', { mpOpen: false });
  await saveOrderMpChanges(db, 'o2', { pickingWarningCleared: true });
  assert.equal((await db.collection('pos_orders').doc('o2').get()).data().pickingWarningCleared, true);
  assert.equal((await db.collection('pos_orders').doc('o2').get()).data().mpOpen, true);
  const o3 = (await db.collection('pos_orders').doc('o3').get()).data();
  assert.equal(o3.mpOpen, false);
  assert.equal(o3.mp['debito:'].status, 'pendiente');
  assert.deepEqual((await listOpenMpOrders(db)).map((o) => o.id), ['o1', 'o2']);
});

test('runMpCycle: un pago ya de otra transferencia de la misma venta no se usa para la pendiente', async () => {
  const twoTransfers = (mpPays) => {
    const order = transferOrder({
      payments: [{ methodId: 'transferencia', amount: 10000 }, { methodId: 'transferencia', amount: 10000 }],
      totals: { collect: 20000, total: 20000 },
      mp: {
        'transferencia:#1': { status: 'verificado', paymentId: '900', amount: 10000, checkedAt: '2026-12-15T17:30:00.000Z', deadline },
        'transferencia:#2': { status: 'pendiente', amount: 10000, checkedAt: '2026-12-15T17:30:00.000Z', deadline },
      },
    });
    return fakeDeps([order], { mp: fakeMp(mpPays), owners: new Map([['900', 'o1']]) });
  };
  // Solo está el pago de la #1: la #2 sigue pendiente (ni verificada ni dudosa con el 900).
  const only = twoTransfers([mpPay('900')]);
  const res = await runMpCycle(only.deps, new Date('2026-12-15T16:00:00-03:00'));
  assert.equal(res.verified, 0);
  assert.deepEqual(only.saved.get('o1').mp['transferencia:#2'], { status: 'pendiente', amount: 10000, checkedAt: new Date('2026-12-15T16:00:00-03:00').toISOString(), deadline });
  assert.equal(only.saved.get('o1').mp['transferencia:#1'].paymentId, '900', 'la verificada no se toca');
  assert.deepEqual(named(only.calls, 'linkPayment'), []);
  // Entra el segundo pago: la #2 se verifica con ése (no queda dudosa) y se saca la nota.
  const both = twoTransfers([mpPay('900'), mpPay('901', { createdAt: '2026-12-15T18:30:00.000Z' })]);
  const r2 = await runMpCycle(both.deps, new Date('2026-12-15T16:00:00-03:00'));
  assert.equal(r2.verified, 1);
  assert.equal(both.saved.get('o1').mp['transferencia:#2'].status, 'verificado');
  assert.equal(both.saved.get('o1').mp['transferencia:#2'].paymentId, '901');
  assert.deepEqual(named(both.calls, 'linkPayment'), [['linkPayment', 'o1', 'transferencia:#2', '901']]);
  assert.deepEqual(named(both.calls, 'setPickingWarning'), [['setPickingWarning', ['S9000', 'S9001'], false]]);
});

test('runMpCycle: confirmada en un reintento sin aceptar la pendiente (pickingWarningOn) → al verificarse saca la nota', async () => {
  const { deps, calls, saved } = fakeDeps([transferOrder({ mpPendingAccepted: false })], { mp: fakeMp([mpPay('900')]) });
  await runMpCycle(deps, new Date('2026-12-15T16:00:00-03:00'));
  assert.deepEqual(named(calls, 'setPickingWarning'), [['setPickingWarning', ['S9000', 'S9001'], false]]);
  assert.equal(saved.get('o1').pickingWarningCleared, true);
  // Sin aviso puesto, no se llama a Odoo.
  const none = fakeDeps([transferOrder({ pickingWarningOn: false })], { mp: fakeMp([mpPay('900')]) });
  await runMpCycle(none.deps, new Date('2026-12-15T16:00:00-03:00'));
  assert.deepEqual(named(none.calls, 'setPickingWarning'), []);
});

test('runMpCycle: transferencia resuelta por administración → la venta sigue en el cruce hasta sacar la nota, después mpOpen false', async () => {
  const db = createFakeFirestore();
  const order = transferOrder({ mp: { 'transferencia:#1': { status: 'resuelto', amount: 10000, resolvedBy: 'Nancy' } } });
  const { id, ...data } = order;
  await db.collection('pos_orders').doc(id).set(data);
  assert.equal(computeMpOpen(order), true, 'con la nota puesta sigue abierta');
  assert.equal(computeMpOpen({ ...order, pickingWarningCleared: true }), false);
  const calls = [];
  const deps = {
    ...defaultMpDeps(db),
    mp: { searchPayments: async () => { throw new Error('no debería consultar'); }, getPayment: async () => null },
    getPaymentMethodsById: async () => methodsById,
    getLocale: async (lid) => DEFAULT_LOCALES.find((l) => l.id === lid),
    setPickingWarning: async (names, on) => { calls.push([names, on]); },
  };
  const res = await runMpCycle(deps, new Date('2026-12-16T10:00:00-03:00'));
  assert.deepEqual(res.errors, []);
  assert.deepEqual(calls, [[['S9000', 'S9001'], false]]);
  const after = (await db.collection('pos_orders').doc('o1').get()).data();
  assert.equal(after.pickingWarningCleared, true);
  assert.equal(after.mpOpen, false);
  assert.deepEqual(await listOpenMpOrders(db), []);
});

// ---- Conciliación (Task 7): Odoo falso, nunca se toca producción ----
// Recibos de Odoo de la venta (odooPayments) y la conciliación inyectada.
function fakeReconcile({ lines = {}, payments = {}, failWrite = null, approvedSessions = null } = {}) {
  const calls = [];
  return {
    calls,
    reconcile: {
      // Cajas con el OK de Mercado Pago (null: todas).
      isSessionMpApproved: async (sessionId) => { calls.push(['isSessionMpApproved', sessionId]); return approvedSessions ? approvedSessions.includes(sessionId) : true; },
      findStatementLine: async (mpId) => { calls.push(['findStatementLine', mpId]); return lines[mpId] ?? null; },
      readOdooPayment: async (id) => { calls.push(['readOdooPayment', id]); return payments[id] ?? null; },
      reconcileStatementLine: async (args) => {
        calls.push(['reconcileStatementLine', args]);
        if (failWrite) throw failWrite;
      },
    },
  };
}
const verifiedOrder = (extra = {}) => transferOrder({
  pickingWarningCleared: true, cashSessionId: 'S1',
  mp: { 'transferencia:#1': { status: 'verificado', paymentId: '900', amount: 10000, checkedAt: '2026-12-15T17:30:00.000Z', deadline } },
  odooPayments: { 'transferencia:#1': { journalId: 35, amount: 10000, paymentId: 77 } },
  ...extra,
});

test('runMpCycle: verificado + línea importada → conciliado; si todos los cobros MP de la orden quedan conciliados → mpOpen false', async (t) => {
  reconcileOn(t);
  const db = createFakeFirestore();
  // Transferencia (clave vieja `transferencia:` en odooPayments) y débito, los dos verificados.
  const order = verifiedOrder({
    payments: [{ methodId: 'transferencia', amount: 10000 }, { methodId: 'debito', detailId: '', amount: 5000 }],
    totals: { collect: 15000, total: 15000 },
    mp: {
      'transferencia:#1': { status: 'verificado', paymentId: '900', amount: 10000, deadline },
      'debito:': { status: 'verificado', paymentId: '901', amount: 5000 },
    },
    odooPayments: { 'transferencia:': { journalId: 35, amount: 10000, paymentId: 77 }, 'debito:': { journalId: 35, amount: 4999.5, paymentId: 78 } },
  });
  const { id, ...data } = order;
  await db.collection('pos_orders').doc(id).set(data);
  const payments = { 77: { id: 77, state: 'posted', amount: 10000 }, 78: { id: 78, state: 'posted', amount: 4999.5 } };
  const mpClient = fakeMp([mpPay('900'), mpPay('901', { amount: 5000, kind: 'posnet' })]);
  const depsWith = (lines) => {
    const fake = fakeReconcile({ lines, payments });
    return {
      fake,
      deps: {
        ...defaultMpDeps(db), mp: mpClient, reconcile: fake.reconcile,
        getPaymentMethodsById: async () => methodsById,
        getLocale: async (lid) => DEFAULT_LOCALES.find((l) => l.id === lid),
        setPickingWarning: async () => { throw new Error('no debería tocar los remitos'); },
      },
    };
  };

  // Primera vuelta: Nancy importó solo la transferencia → conciliada; el débito espera.
  const first = depsWith({ 900: { id: 5, amount: 10000, isReconciled: false } });
  const r1 = await runMpCycle(first.deps, new Date('2026-12-16T10:00:00-03:00'));
  assert.deepEqual(r1, { checked: 0, verified: 0, expired: 0, reconciled: 1, errors: [] });
  assert.deepEqual(first.fake.calls.filter((c) => c[0] === 'reconcileStatementLine'), [['reconcileStatementLine', { statementLineId: 5, paymentId: 77 }]]);
  let after = (await db.collection('pos_orders').doc('o1').get()).data();
  assert.equal(after.mp['transferencia:#1'].status, 'conciliado');
  assert.equal(after.mp['transferencia:#1'].paymentId, '900');
  assert.equal(after.mp['debito:'].status, 'verificado');
  assert.equal(after.mpOpen, true);

  // Segunda vuelta: aparece el débito ($0,50 de diferencia con el recibo) → conciliado con ajuste y la venta sale del cruce.
  const second = depsWith({ 901: { id: 6, amount: 5000, isReconciled: false } });
  const r2 = await runMpCycle(second.deps, new Date('2026-12-17T10:00:00-03:00'));
  assert.deepEqual(r2, { checked: 0, verified: 0, expired: 0, reconciled: 1, errors: [] });
  assert.deepEqual(second.fake.calls.filter((c) => c[0] === 'reconcileStatementLine'), [['reconcileStatementLine', { statementLineId: 6, paymentId: 78, writeoffAccountId: 141 }]]);
  assert.ok(!second.fake.calls.some((c) => c[1] === '900'), 'la conciliada no se vuelve a buscar');
  after = (await db.collection('pos_orders').doc('o1').get()).data();
  assert.equal(after.mp['debito:'].status, 'conciliado');
  assert.equal(after.mpOpen, false);
  assert.deepEqual(await listOpenMpOrders(db), []);
});

test('runMpCycle: pago devuelto en Mercado Pago (status refunded/cancelled) → devuelto, sin conciliar', async () => {
  for (const status of ['refunded', 'cancelled', 'charged_back']) {
    const fake = fakeReconcile({ lines: { 900: { id: 5, amount: 10000, isReconciled: false } }, payments: { 77: { id: 77, state: 'posted', amount: 10000 } } });
    const { deps, saved } = fakeDeps([verifiedOrder()], { mp: fakeMp([mpPay('900', { status })]) });
    deps.reconcile = fake.reconcile;
    const res = await runMpCycle(deps, new Date('2026-12-16T10:00:00-03:00'));
    assert.deepEqual(res, { checked: 0, verified: 0, expired: 0, reconciled: 0, errors: [] });
    assert.deepEqual(fake.calls.filter((c) => c[0] === 'reconcileStatementLine'), [], status);
    const entry = saved.get('o1').mp['transferencia:#1'];
    assert.equal(entry.status, 'devuelto', status);
    assert.equal(entry.paymentId, '900');
    assert.equal(entry.mpStatus, status);
  }
});

test('runMpCycle: conciliar — sin línea espera; monto distinto → dudoso; recibo cancelado → resuelto (venta anulada)', async (t) => {
  reconcileOn(t);
  const lines = { 900: { id: 5, amount: 10000, isReconciled: false } };
  // Sin línea: queda verificado, sin guardar nada.
  const waiting = fakeDeps([verifiedOrder()], { mp: fakeMp([mpPay('900')]) });
  waiting.deps.reconcile = fakeReconcile({ payments: { 77: { id: 77, state: 'posted', amount: 10000 } } }).reconcile;
  assert.deepEqual(await runMpCycle(waiting.deps, new Date('2026-12-16T10:00:00-03:00')), { checked: 0, verified: 0, expired: 0, reconciled: 0, errors: [] });
  assert.deepEqual(named(waiting.calls, 'saveOrderMp'), []);
  // $2 de diferencia: dudoso con el pago como candidato, sin escribir en Odoo.
  const off = fakeReconcile({ lines, payments: { 77: { id: 77, state: 'posted', amount: 9998 } } });
  const doubt = fakeDeps([verifiedOrder()], { mp: fakeMp([mpPay('900')]) });
  doubt.deps.reconcile = off.reconcile;
  await runMpCycle(doubt.deps, new Date('2026-12-16T10:00:00-03:00'));
  const d = doubt.saved.get('o1').mp['transferencia:#1'];
  assert.equal(d.status, 'dudoso');
  assert.deepEqual(d.candidates, ['900']);
  assert.match(d.error, /no coincide/);
  assert.deepEqual(off.calls.filter((c) => c[0] === 'reconcileStatementLine'), []);
  // Recibo cancelado en Odoo: sale del cruce sin tocar la línea.
  const cancel = fakeReconcile({ lines, payments: { 77: { id: 77, state: 'cancel', amount: 10000 } } });
  const annulled = fakeDeps([verifiedOrder()], { mp: fakeMp([mpPay('900')]) });
  annulled.deps.reconcile = cancel.reconcile;
  await runMpCycle(annulled.deps, new Date('2026-12-16T10:00:00-03:00'));
  const a = annulled.saved.get('o1').mp['transferencia:#1'];
  assert.equal(a.status, 'resuelto');
  assert.equal(a.resolvedReason, 'Venta anulada');
  assert.deepEqual(cancel.calls.filter((c) => c[0] === 'findStatementLine' || c[0] === 'reconcileStatementLine'), []);
});

test('runMpCycle: conciliar — sin recibo de Odoo o si Odoo falla, queda verificado, se cuenta y sigue con las otras', async (t) => {
  reconcileOn(t);
  const other = verifiedOrder({ id: 'o3', number: 'BL-0003' });
  const fake = fakeReconcile({
    lines: { 900: { id: 5, amount: 10000, isReconciled: false } },
    payments: { 77: { id: 77, state: 'posted', amount: 10000 } },
    failWrite: new Error('Conciliación por API pendiente de la prueba técnica (Task 6)'),
  });
  const { deps, saved, calls } = fakeDeps([verifiedOrder({ odooPayments: { 'transferencia:#1': { journalId: 35, amount: 10000 } } }), other], { mp: fakeMp([mpPay('900')]) });
  deps.reconcile = fake.reconcile;
  const res = await runMpCycle(deps, new Date('2026-12-16T10:00:00-03:00'));
  assert.deepEqual(res.errors, ['BL-0001: Falta el recibo de Odoo', 'BL-0003: Conciliación por API pendiente de la prueba técnica (Task 6)']);
  assert.equal(res.reconciled, 0);
  assert.equal(saved.get('o1').mp['transferencia:#1'].status, 'verificado');
  assert.equal(saved.get('o3').mp['transferencia:#1'].status, 'verificado');
  assert.deepEqual(named(calls, 'saveOrderMp'), []);
});

test('defaultMpDeps: la conciliación solo se arma con { reconcile: true } (MP_RECONCILE=1)', () => {
  const db = createFakeFirestore();
  assert.equal(defaultMpDeps(db).reconcile, null);
  const on = defaultMpDeps(db, { reconcile: true }).reconcile;
  assert.equal(typeof on.findStatementLine, 'function');
  assert.equal(typeof on.readOdooPayment, 'function');
  assert.equal(typeof on.reconcileStatementLine, 'function');
  assert.equal(typeof on.isSessionMpApproved, 'function');
});

// Mercado Pago falso que anota qué pagos se consultan.
function countingMp(payments) {
  const ids = [];
  const mp = fakeMp(payments);
  return { ids, mp: { ...mp, getPayment: async (id) => { ids.push(id); return mp.getPayment(id); } } };
}

test('runMpCycle: conciliar — solo ventas de cajas con el OK de Mercado Pago; sin OK ni se consulta Mercado Pago', async (t) => {
  reconcileOn(t);
  const { ids, mp } = countingMp([mpPay('900')]);
  const fake = fakeReconcile({
    lines: { 900: { id: 5, amount: 10000, isReconciled: false } },
    payments: { 77: { id: 77, state: 'posted', amount: 10000 } },
    approvedSessions: ['S2'],
  });
  const { deps, saved, calls } = fakeDeps([
    verifiedOrder(), // caja S1 sin OK
    verifiedOrder({ id: 'o2', number: 'BL-0002', cashSessionId: undefined }), // sin caja
    verifiedOrder({ id: 'o3', number: 'BL-0003', cashSessionId: 'S2' }), // caja S2 con OK
    verifiedOrder({ id: 'o4', number: 'BL-0004' }), // otra de la caja S1
  ], { mp });
  deps.reconcile = fake.reconcile;
  const res = await runMpCycle(deps, new Date('2026-12-16T10:00:00-03:00'));
  assert.deepEqual(res, { checked: 0, verified: 0, expired: 0, reconciled: 1, errors: [] });
  assert.deepEqual(named(calls, 'saveOrderMp').map((c) => c[1]), ['o3']);
  assert.equal(saved.get('o3').mp['transferencia:#1'].status, 'conciliado');
  assert.deepEqual(ids, ['900'], 'solo la venta de la caja aprobada consulta Mercado Pago');
  // Cada caja se lee una vez por vuelta.
  assert.deepEqual(fake.calls.filter((c) => c[0] === 'isSessionMpApproved').map((c) => c[1]), ['S1', 'S2']);
});

test('runMpCycle: conciliar — sin la línea en el extracto no se consulta Mercado Pago; con ella, la línea se busca una vez', async (t) => {
  reconcileOn(t);
  const payments = { 77: { id: 77, state: 'posted', amount: 10000 } };
  const waitingMp = countingMp([mpPay('900')]);
  const a = fakeDeps([verifiedOrder()], { mp: waitingMp.mp });
  a.deps.reconcile = fakeReconcile({ payments }).reconcile;
  await runMpCycle(a.deps, new Date('2026-12-16T10:00:00-03:00'));
  assert.deepEqual(waitingMp.ids, []);

  const readyMp = countingMp([mpPay('900')]);
  const ready = fakeReconcile({ lines: { 900: { id: 5, amount: 10000, isReconciled: false } }, payments });
  const b = fakeDeps([verifiedOrder()], { mp: readyMp.mp });
  b.deps.reconcile = ready.reconcile;
  const res = await runMpCycle(b.deps, new Date('2026-12-16T10:00:00-03:00'));
  assert.equal(res.reconciled, 1);
  assert.deepEqual(readyMp.ids, ['900']);
  assert.equal(ready.calls.filter((c) => c[0] === 'findStatementLine').length, 1);
});

test('saveOrderMpChanges: con from verificado solo pisa el cobro si sigue verificado con el mismo pago', async () => {
  const db = createFakeFirestore();
  await db.collection('pos_orders').doc('o1').set({
    status: 'confirmado', mpOpen: true,
    mp: {
      'transferencia:#1': { status: 'verificado', paymentId: '900' },
      'debito:': { status: 'verificado', paymentId: '905' },
      'credito:': { status: 'resuelto', paymentId: '906' },
    },
  });
  await saveOrderMpChanges(db, 'o1', {
    from: 'verificado',
    mp: {
      'transferencia:#1': { status: 'conciliado', paymentId: '900' },
      'debito:': { status: 'conciliado', paymentId: '901' },
      'credito:': { status: 'conciliado', paymentId: '906' },
    },
  });
  const data = (await db.collection('pos_orders').doc('o1').get()).data();
  assert.equal(data.mp['transferencia:#1'].status, 'conciliado');
  assert.equal(data.mp['debito:'].status, 'verificado', 'administración le cambió el pago: no se pisa');
  assert.equal(data.mp['credito:'].status, 'resuelto');
});

// ---- Cruce acotado (mpOpen) ----
test('runMpCycle: sin conciliación prendida un verificado sale del cruce (mpOpen false); con ella, a los 30 días', async (t) => {
  reconcileOn(t, null);
  const db = createFakeFirestore();
  const { id, ...data } = verifiedOrder();
  await db.collection('pos_orders').doc(id).set(data);
  const deps = { ...defaultMpDeps(db), mp: fakeMp([]), getPaymentMethodsById: async () => methodsById, getLocale: async () => null };
  const res = await runMpCycle(deps, new Date('2026-12-16T10:00:00-03:00'));
  assert.deepEqual(res, { checked: 0, verified: 0, expired: 0, reconciled: 0, errors: [] });
  assert.equal((await db.collection('pos_orders').doc(id).get()).data().mpOpen, false);
  assert.equal((await db.collection('pos_orders').doc(id).get()).data().mp['transferencia:#1'].status, 'verificado');

  process.env.MP_RECONCILE = '1';
  await db.collection('pos_orders').doc(id).update({ mpOpen: true });
  await runMpCycle(deps, new Date('2027-01-13T10:00:00-03:00')); // 29 días: sigue esperando la conciliación
  assert.equal((await db.collection('pos_orders').doc(id).get()).data().mpOpen, true);
  await runMpCycle(deps, new Date('2027-01-15T10:00:00-03:00')); // más de 30 días: sale
  assert.equal((await db.collection('pos_orders').doc(id).get()).data().mpOpen, false);
});

test('runMpCycle: conciliar — sin recibo de Odoo por más de 3 días → dudoso "Falta el recibo de Odoo" (no se reintenta)', async (t) => {
  reconcileOn(t);
  const noReceipt = () => verifiedOrder({ odooPayments: {} });
  const early = fakeDeps([noReceipt()], { mp: fakeMp([mpPay('900')]) });
  early.deps.reconcile = fakeReconcile().reconcile;
  const r1 = await runMpCycle(early.deps, new Date('2026-12-18T14:00:00-03:00')); // verificado hace menos de 3 días
  assert.deepEqual(r1.errors, ['BL-0001: Falta el recibo de Odoo']);
  assert.deepEqual(named(early.calls, 'saveOrderMp'), []);

  const late = fakeDeps([noReceipt()], { mp: fakeMp([mpPay('900')]) });
  late.deps.reconcile = fakeReconcile().reconcile;
  const r2 = await runMpCycle(late.deps, new Date('2026-12-18T15:00:00-03:00'));
  assert.deepEqual(r2.errors, []);
  const entry = late.saved.get('o1').mp['transferencia:#1'];
  assert.equal(entry.status, 'dudoso');
  assert.equal(entry.error, 'Falta el recibo de Odoo');
  assert.deepEqual(entry.candidates, ['900']);
  assert.deepEqual(named(late.calls, 'saveOrderMp').map((c) => c[2].from), ['verificado']);
});

test('saveOrderMpChanges: sin conciliación prendida un cobro verificado no deja la venta en el cruce', async (t) => {
  reconcileOn(t, null);
  const db = createFakeFirestore();
  await db.collection('pos_orders').doc('o1').set({ status: 'confirmado', mpOpen: true, mp: { 'transferencia:#1': { status: 'pendiente' } } });
  await saveOrderMpChanges(db, 'o1', { mp: { 'transferencia:#1': { status: 'verificado', paymentId: '900' } } });
  assert.equal((await db.collection('pos_orders').doc('o1').get()).data().mpOpen, false);
});

// ---- Reintegros por Mercado Pago (Task 7 de reintegros): Firestore, Mercado Pago y Odoo falsos ----
const refundEntry = (extra = {}) => ({
  purchaseOrderId: 'p1', purchaseNumber: 'BL-0001', key: 'credito:3', amount: 15000, status: 'devolviendo',
  approvedBy: 'Nancy', approvedAt: '2026-12-16T15:00:00.000Z', ...extra,
});
const refundOrder = (extra = {}) => ({
  number: 'BL-R-0001', localId: 'BL', status: 'confirmado', confirmedAt: soldAt, customer, mpRefundOpen: true,
  mpRefunds: { 555: refundEntry() }, ...extra,
});
const refundNow = new Date('2026-12-16T15:10:00.000Z');
const mpRefundPayment = (extra = {}) => ({ id: '555', amount: 30000, status: 'approved', refundedAmount: 0, refunds: [], ...extra });
function refundMp({ pay = mpRefundPayment(), refund = null } = {}) {
  const calls = [];
  return {
    calls,
    async searchPayments() { throw new Error('no debería buscar'); },
    async getPayment(id) { calls.push(['getPayment', id]); return pay; },
    async refundPayment(id, amount, key) {
      calls.push(['refundPayment', id, amount, key]);
      if (refund instanceof Error) throw refund;
      return refund ?? { id: 'r-99', amount, status: 'approved' };
    },
  };
}
function refundOdoo(result = { odooPaymentIds: [901], warning: null }) {
  const calls = [];
  const fn = async (order, paymentId) => { calls.push([order.number, paymentId, order.mpRefunds[paymentId].status]); return result; };
  return Object.assign(fn, { calls });
}
async function refundDeps(orders, { mp = refundMp(), payRefundInOdoo = refundOdoo(), reconcile = null } = {}) {
  const db = createFakeFirestore();
  for (const [id, o] of Object.entries(orders)) await db.collection('pos_orders').doc(id).set(o);
  const deps = {
    mp,
    listOpenOrders: async () => [],
    getPaymentMethodsById: async () => methodsById,
    getLocale: async (id) => DEFAULT_LOCALES.find((l) => l.id === id),
    saveOrderMp: async () => { throw new Error('no debería tocar ventas'); },
    refunds: { db, listOpenOrders: () => listOpenRefundOrders(db), payRefundInOdoo, reconcile },
  };
  const read = async (id) => (await db.collection('pos_orders').doc(id).get()).data();
  return { db, deps, read };
}

test('runMpCycle: devolviendo cuyo reembolso ya está en Mercado Pago → devuelto sin llamar a refundPayment', async () => {
  const mp = refundMp({
    pay: mpRefundPayment({
      status: 'partially_refunded', refundedAmount: 30000,
      refunds: [
        { id: 'r-1', amount: 15000, createdAt: '2026-12-10T12:00:00.000Z', status: 'approved' }, // de antes: otra devolución
        { id: 'r-77', amount: 15000, createdAt: '2026-12-16T15:00:03.000Z', status: 'approved' },
      ],
    }),
  });
  const payRefundInOdoo = refundOdoo();
  const { deps, read } = await refundDeps({
    r1: refundOrder({ mpRefunds: { 555: refundEntry({ error: 'Mercado Pago no respondió: se reintenta solo' }) } }),
    // Aprobado hace 30 segundos, sin error: administración todavía espera a Mercado Pago, la tarea no lo toca.
    r2: refundOrder({ number: 'BL-R-0002', mpRefunds: { 556: refundEntry({ approvedAt: '2026-12-16T15:09:30.000Z' }) } }),
  }, { mp, payRefundInOdoo });
  const res = await runMpCycle(deps, refundNow);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(mp.calls, [['getPayment', '555']]);
  const e = (await read('r1')).mpRefunds['555'];
  assert.equal(e.status, 'devuelto');
  assert.equal(e.refundId, 'r-77');
  assert.equal(e.refundAmount, 15000);
  assert.equal(e.refundedAt, '2026-12-16T15:00:03.000Z');
  assert.equal(e.error, undefined);
  assert.equal(e.amount, 15000, 'el monto no cambia');
  assert.equal(e.odooPaymentId, 901);
  assert.equal(e.odooWarning, null);
  assert.deepEqual(payRefundInOdoo.calls, [['BL-R-0001', '555', 'devuelto']]);
  assert.equal((await read('r2')).mpRefunds['556'].status, 'devolviendo');
  assert.equal((await read('r1')).mpRefundOpen, true, 'devuelto sigue abierto hasta conciliar');
});

test('runMpCycle: devolviendo sin reembolso en Mercado Pago → reintenta con la misma clave de idempotencia', async () => {
  // El pago ya figura devuelto entero (refundedAmount): en el reintento no se vuelve a mirar lo que queda.
  const mp = refundMp({ pay: mpRefundPayment({ status: 'refunded', refundedAmount: 30000, refunds: [{ id: 'r-1', amount: 30000, createdAt: '2026-12-10T12:00:00.000Z', status: 'approved' }] }) });
  const { deps, read } = await refundDeps({ r1: refundOrder() }, { mp });
  const res = await runMpCycle(deps, refundNow);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(mp.calls, [['getPayment', '555'], ['refundPayment', '555', 15000, 'pos-refund-r1-555']]);
  const e = (await read('r1')).mpRefunds['555'];
  assert.equal(e.status, 'devuelto');
  assert.equal(e.refundId, 'r-99');
  assert.equal(e.odooPaymentId, 901);

  // Mercado Pago sigue sin responder: queda devolviendo con el error y se cuenta; si rechaza, a mano.
  const down = Object.assign(new Error('Mercado Pago respondió 503'), { status: 503 });
  const again = await refundDeps({ r1: refundOrder() }, { mp: refundMp({ refund: down }) });
  const r2 = await runMpCycle(again.deps, refundNow);
  assert.deepEqual(r2.errors, ['BL-R-0001: Mercado Pago no respondió: se reintenta solo']);
  const e2 = (await again.read('r1')).mpRefunds['555'];
  assert.equal(e2.status, 'devolviendo');
  assert.equal(e2.error, 'Mercado Pago no respondió: se reintenta solo');
  const rejected = Object.assign(new Error('Mercado Pago respondió 400'), { status: 400, mpMessage: 'Payment too old to be refunded' });
  const no = await refundDeps({ r1: refundOrder() }, { mp: refundMp({ refund: rejected }) });
  await runMpCycle(no.deps, refundNow);
  const e3 = (await no.read('r1')).mpRefunds['555'];
  assert.equal(e3.status, 'a_mano');
  assert.match(e3.reason, /Payment too old to be refunded/);
});

test('runMpCycle: devolviendo con MP_REFUNDS=0 → no devuelve (solo toma un reembolso que ya esté en Mercado Pago)', async (t) => {
  process.env.MP_REFUNDS = '0';
  t.after(() => { delete process.env.MP_REFUNDS; });
  const mp = refundMp();
  const { deps, read } = await refundDeps({ r1: refundOrder() }, { mp });
  await runMpCycle(deps, refundNow);
  assert.deepEqual(mp.calls, [['getPayment', '555']]);
  assert.equal((await read('r1')).mpRefunds['555'].status, 'devolviendo');
});

test('runMpCycle: devuelto sin pago en Odoo → payRefundInOdoo una vez', async () => {
  const payRefundInOdoo = refundOdoo({ odooPaymentIds: [], warning: 'Sin nota de crédito: registrá el reintegro a mano en Odoo' });
  const mp = refundMp();
  const { deps, read } = await refundDeps({
    r1: refundOrder({ mpRefunds: { 555: refundEntry({ status: 'devuelto', refundId: 'r-77', refundedAt: '2026-12-16T15:00:03.000Z' }) } }),
    r2: refundOrder({ number: 'BL-R-0002', mpRefunds: { 556: refundEntry({ status: 'devuelto', refundId: 'r-78', odooPaymentId: null, odooWarning: 'Odoo caído' }) } }),
    r3: refundOrder({ number: 'BL-R-0003', mpRefunds: { 557: refundEntry({ status: 'devuelto', refundId: 'r-79', odooPaymentId: 902, odooWarning: null }) } }),
    // Devolución sin confirmar: no se toca.
    r4: refundOrder({ number: 'BL-R-0004', status: 'error', mpRefunds: { 558: refundEntry({ status: 'devuelto', refundId: 'r-80' }) } }),
  }, { mp, payRefundInOdoo });
  await runMpCycle(deps, refundNow);
  assert.deepEqual(payRefundInOdoo.calls, [['BL-R-0001', '555', 'devuelto']]);
  assert.deepEqual(mp.calls, [], 'un devuelto no consulta Mercado Pago');
  const e = (await read('r1')).mpRefunds['555'];
  assert.equal(e.status, 'devuelto');
  assert.equal(e.odooPaymentId, null);
  assert.match(e.odooWarning, /Sin nota de crédito/);
  // Próxima vuelta: ya tiene el aviso, no se vuelve a llamar.
  await runMpCycle(deps, new Date(refundNow.getTime() + 15 * 60_000));
  assert.equal(payRefundInOdoo.calls.length, 1);
});

function fakeRefundReconcile(lines = {}) {
  const calls = [];
  return {
    calls,
    reconcile: {
      findRefundStatementLine: async (mpId, amount) => { calls.push(['findRefundStatementLine', mpId, amount]); return lines[mpId] ?? null; },
      reconcileStatementLine: async (args) => { calls.push(['reconcileStatementLine', args]); },
    },
  };
}

test('runMpCycle: con MP_RECONCILE=1 y la línea "Devolución parcial de cobro <id>" → conciliado; sin la línea → sigue devuelto', async () => {
  const done = (id, extra = {}) => refundEntry({ status: 'devuelto', refundId: `r-${id}`, refundAmount: 15000, odooPaymentId: 901, odooWarning: null, ...extra });
  const fake = fakeRefundReconcile({ 555: { id: 8, amount: -15000, isReconciled: false }, 557: { id: 9, amount: -15000, isReconciled: true } });
  const { deps, read } = await refundDeps({
    r1: refundOrder({ mpRefunds: { 555: done('555') } }),
    r2: refundOrder({ number: 'BL-R-0002', mpRefunds: { 556: done('556') } }),
    r3: refundOrder({ number: 'BL-R-0003', mpRefunds: { 557: done('557') } }),
    // Sin pago en Odoo (solo el aviso): no hay contra qué conciliar.
    r4: refundOrder({ number: 'BL-R-0004', mpRefunds: { 558: done('558', { odooPaymentId: null, odooWarning: 'Sin nota de crédito' }) } }),
  }, { reconcile: fake.reconcile });
  const res = await runMpCycle(deps, refundNow);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(fake.calls.filter((c) => c[0] === 'reconcileStatementLine'), [['reconcileStatementLine', { statementLineId: 8, paymentId: 901 }]]);
  assert.deepEqual(fake.calls.filter((c) => c[0] === 'findRefundStatementLine').map((c) => c.slice(1)), [['555', 15000], ['556', 15000], ['557', 15000]]);
  const r1 = await read('r1');
  assert.equal(r1.mpRefunds['555'].status, 'conciliado');
  assert.ok(r1.mpRefunds['555'].reconciledAt);
  assert.equal(r1.mpRefundOpen, false, 'todo conciliado → sale del listado de abiertos');
  assert.equal((await read('r2')).mpRefunds['556'].status, 'devuelto');
  assert.equal((await read('r3')).mpRefunds['557'].status, 'conciliado', 'la línea ya conciliada a mano no se vuelve a escribir');
  assert.equal((await read('r4')).mpRefunds['558'].status, 'devuelto');

  // Sin MP_RECONCILE (reconcile null): nada se concilia.
  const off = await refundDeps({ r1: refundOrder({ mpRefunds: { 555: done('555') } }) });
  await runMpCycle(off.deps, refundNow);
  assert.equal((await off.read('r1')).mpRefunds['555'].status, 'devuelto');

  // La escritura en Odoo todavía tira (prueba técnica pendiente): queda devuelto y se cuenta.
  const failing = fakeRefundReconcile({ 555: { id: 8, amount: -15000, isReconciled: false } });
  failing.reconcile.reconcileStatementLine = async () => { throw new Error('Conciliación por API pendiente de la prueba técnica (Task 6)'); };
  const f = await refundDeps({ r1: refundOrder({ mpRefunds: { 555: done('555') } }) }, { reconcile: failing.reconcile });
  const rf = await runMpCycle(f.deps, refundNow);
  assert.deepEqual(rf.errors, ['BL-R-0001: Conciliación por API pendiente de la prueba técnica (Task 6)']);
  assert.equal((await f.read('r1')).mpRefunds['555'].status, 'devuelto');
});

test('defaultMpDeps: los reintegros concilian solo con { reconcile: true } (MP_RECONCILE=1)', () => {
  const db = createFakeFirestore();
  const off = defaultMpDeps(db).refunds;
  assert.equal(typeof off.listOpenOrders, 'function');
  assert.equal(typeof off.payRefundInOdoo, 'function');
  assert.equal(off.reconcile, null);
  const on = defaultMpDeps(db, { reconcile: true }).refunds.reconcile;
  assert.equal(typeof on.findRefundStatementLine, 'function');
  assert.equal(typeof on.reconcileStatementLine, 'function');
});

test('reconcileOrder: cobro refunded cubierto por un reintegro del POS → no pasa a devuelto', async (t) => {
  reconcileOn(t);
  const payments = { 77: { id: 77, state: 'posted', amount: 10000 } };
  const lines = { 900: { id: 5, amount: 10000, isReconciled: false } };
  // Cubierto: el índice pos_purchase_refunds de la venta tiene los 10000 devueltos por el POS → se concilia el cobro como siempre.
  const fake = fakeReconcile({ lines, payments });
  const covered = fakeDeps([verifiedOrder()], { mp: fakeMp([mpPay('900', { status: 'refunded', refundedAmount: 10000 })]) });
  covered.deps.reconcile = fake.reconcile;
  const asked = [];
  covered.deps.loadPurchaseRefunds = async (id) => { asked.push(id); return { 'transferencia:#1': 10000 }; };
  const res = await runMpCycle(covered.deps, new Date('2026-12-16T10:00:00-03:00'));
  assert.deepEqual(res.errors, []);
  assert.deepEqual(asked, ['o1']);
  assert.equal(covered.saved.get('o1').mp['transferencia:#1'].status, 'conciliado');
  // No cubierto (el POS devolvió solo 4000): devuelto, como antes.
  const partial = fakeDeps([verifiedOrder()], { mp: fakeMp([mpPay('900', { status: 'refunded', refundedAmount: 10000 })]) });
  partial.deps.reconcile = fakeReconcile({ lines, payments }).reconcile;
  partial.deps.loadPurchaseRefunds = async () => ({ 'transferencia:#1': 4000 });
  await runMpCycle(partial.deps, new Date('2026-12-16T10:00:00-03:00'));
  assert.equal(partial.saved.get('o1').mp['transferencia:#1'].status, 'devuelto');
  // Contracargo: siempre devuelto aunque el índice lo cubra.
  const cb = fakeDeps([verifiedOrder()], { mp: fakeMp([mpPay('900', { status: 'charged_back' })]) });
  cb.deps.reconcile = fakeReconcile({ lines, payments }).reconcile;
  cb.deps.loadPurchaseRefunds = async () => ({ 'transferencia:#1': 10000 });
  await runMpCycle(cb.deps, new Date('2026-12-16T10:00:00-03:00'));
  assert.equal(cb.saved.get('o1').mp['transferencia:#1'].status, 'devuelto');
});

// ---- Fix round 1: un reembolso para una sola devolución; un solo pago en Odoo ----
const links = async (db) => Object.fromEntries((await db.collection('pos_mp_refund_links').get()).docs.map((d) => [d.id, d.data()]));

test('runMpCycle: refundPayment devuelve un reembolso ya ligado a otra devolución → a_mano, sin pagar en Odoo', async () => {
  const payRefundInOdoo = refundOdoo();
  const { db, deps, read } = await refundDeps({ r1: refundOrder() }, { payRefundInOdoo });
  await db.collection('pos_mp_refund_links').doc('r-99').set({ orderId: 'r0', paymentId: '555' });
  await runMpCycle(deps, refundNow);
  const e = (await read('r1')).mpRefunds['555'];
  assert.equal(e.status, 'a_mano');
  assert.equal(e.reason, 'El reembolso de Mercado Pago ya es de otra devolución');
  assert.deepEqual(payRefundInOdoo.calls, []);
  assert.equal((await links(db))['r-99'].orderId, 'r0');
});

test('runMpCycle: devuelto liga el reembolso; uno ya ligado (devolución conciliada, fuera del listado) no se toma', async () => {
  const mp = refundMp({ pay: mpRefundPayment({ refunds: [{ id: 'r-77', amount: 15000, createdAt: '2026-12-16T15:00:03.000Z', status: 'approved' }] }) });
  const { db, deps, read } = await refundDeps({
    r0: refundOrder({ number: 'BL-R-0000', mpRefundOpen: false, mpRefunds: { 555: refundEntry({ status: 'conciliado', refundId: 'r-77' }) } }),
    r1: refundOrder(),
  }, { mp });
  await db.collection('pos_mp_refund_links').doc('r-77').set({ orderId: 'r0', paymentId: '555' });
  await runMpCycle(deps, refundNow);
  assert.deepEqual(mp.calls, [['getPayment', '555'], ['refundPayment', '555', 15000, 'pos-refund-r1-555']]);
  assert.equal((await read('r1')).mpRefunds['555'].refundId, 'r-99');
  assert.equal((await links(db))['r-99'].orderId, 'r1');
});

test('runMpCycle: dos candidatos, o otra devolución del mismo pago y monto devolviéndose → refundPayment con su propia clave', async () => {
  const two = refundMp({ pay: mpRefundPayment({ refunds: [
    { id: 'r-77', amount: 15000, createdAt: '2026-12-16T15:00:03.000Z', status: 'approved' },
    { id: 'r-78', amount: 15000, createdAt: '2026-12-16T15:00:09.000Z', status: 'approved' },
  ] }) });
  const a = await refundDeps({ r1: refundOrder() }, { mp: two });
  await runMpCycle(a.deps, refundNow);
  assert.deepEqual(two.calls.map(([c]) => c), ['getPayment', 'refundPayment']);
  assert.equal((await a.read('r1')).mpRefunds['555'].refundId, 'r-99');

  const one = refundMp({ pay: mpRefundPayment({ refunds: [{ id: 'r-77', amount: 15000, createdAt: '2026-12-16T15:00:03.000Z', status: 'approved' }] }) });
  const b = await refundDeps({
    r1: refundOrder(),
    // Otra devolución del mismo pago y monto, aprobada recién (administración espera a Mercado Pago).
    r2: refundOrder({ number: 'BL-R-0002', mpRefunds: { 555: refundEntry({ approvedAt: '2026-12-16T15:09:30.000Z' }) } }),
  }, { mp: one });
  await runMpCycle(b.deps, refundNow);
  assert.deepEqual(one.calls, [['getPayment', '555'], ['refundPayment', '555', 15000, 'pos-refund-r1-555']]);
});

test('runMpCycle: un reembolso de más de 60 segundos antes de la aprobación no se toma', async () => {
  const mp = refundMp({ pay: mpRefundPayment({ refunds: [{ id: 'r-70', amount: 15000, createdAt: '2026-12-16T14:58:30.000Z', status: 'approved' }] }) });
  const { deps, read } = await refundDeps({ r1: refundOrder() }, { mp });
  await runMpCycle(deps, refundNow);
  assert.deepEqual(mp.calls.map(([c]) => c), ['getPayment', 'refundPayment']);
  assert.equal((await read('r1')).mpRefunds['555'].refundId, 'r-99');
});

test('runMpCycle: aprobación pagando en Odoo (odooPayingAt reciente) → la tarea no llama a payRefundInOdoo; vencido (más de 5 min) sí', async () => {
  const payRefundInOdoo = refundOdoo();
  const { deps, read } = await refundDeps({
    r1: refundOrder({ mpRefunds: { 555: refundEntry({ status: 'devuelto', refundId: 'r-77', odooPayingAt: '2026-12-16T15:09:00.000Z' }) } }),
    r2: refundOrder({ number: 'BL-R-0002', mpRefunds: { 556: refundEntry({ status: 'devuelto', refundId: 'r-78', odooPayingAt: '2026-12-16T15:04:00.000Z' }) } }),
  }, { payRefundInOdoo });
  await runMpCycle(deps, refundNow);
  assert.deepEqual(payRefundInOdoo.calls, [['BL-R-0002', '556', 'devuelto']]);
  assert.equal((await read('r1')).mpRefunds['555'].odooPaymentId, undefined);
  const e2 = (await read('r2')).mpRefunds['556'];
  assert.equal(e2.odooPaymentId, 901);
  assert.equal(e2.odooPayingAt, undefined, 'con el resultado se saca la marca');
});

test('runMpCycle: si la conciliación no se guarda (el reintegro cambió mientras tanto) no se cuenta', async () => {
  const fake = fakeRefundReconcile({ 555: { id: 8, amount: -15000, isReconciled: false } });
  const { db, deps, read } = await refundDeps({
    r1: refundOrder({ mpRefunds: { 555: refundEntry({ status: 'devuelto', refundId: 'r-555', refundAmount: 15000, odooPaymentId: 901, odooWarning: null }) } }),
  }, { reconcile: fake.reconcile });
  fake.reconcile.reconcileStatementLine = async () => {
    const cur = (await db.collection('pos_orders').doc('r1').get()).data();
    await db.collection('pos_orders').doc('r1').update({ mpRefunds: { 555: { ...cur.mpRefunds['555'], odooPaymentId: 999 } } });
  };
  const res = await runMpCycle(deps, refundNow);
  assert.equal(res.refunds, undefined);
  assert.equal((await read('r1')).mpRefunds['555'].status, 'devuelto');
});
