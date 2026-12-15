import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isMpPayment, mpPaymentsOf, checkOrderMp, loadUsedMpIds, planMpConfirm, MP_UNAVAILABLE,
  PENDING_TRANSFER_ERROR, PENDING_TRANSFER_DELIVERY_ERROR,
} from '../posMpService.mjs';
import { businessDeadline } from '../posMpMatch.mjs';
import { DEFAULT_PAYMENT_METHODS, DEFAULT_LOCALES, withMethodDefaults } from '../posConfig.mjs';
import { createFakeFirestore } from './helpers/fakeFirestore.mjs';

const methodsById = new Map(DEFAULT_PAYMENT_METHODS.map((m) => [m.id, withMethodDefaults(m)]));
const locale = DEFAULT_LOCALES.find((l) => l.id === 'BL');
const now = new Date('2026-12-15T15:00:00-03:00');
const customer = { docNumber: '30123456', name: 'Ana Pérez' };
const order = (payments, extra = {}) => ({
  id: 'o1', localId: 'BL', status: 'pendiente', createdAt: new Date('2026-12-15T14:30:00-03:00'), customer,
  payments, totals: { collect: 10000, total: 10000 }, lines: [], ...extra,
});
const mpPay = (id, extra = {}) => ({
  id, amount: 10000, status: 'approved', createdAt: '2026-12-15T17:40:00.000Z', kind: 'transfer', storeId: null, payerDoc: '27301234565', ...extra,
});
const fakeMp = (payments, { fail = false } = {}) => ({
  calls: [],
  async searchPayments(range) { this.calls.push(range); if (fail) throw new Error('Mercado Pago respondió 503'); return payments; },
  async getPayment(id) { if (fail) throw new Error('Mercado Pago respondió 503'); return payments.find((p) => p.id === id) ?? null; },
});

test('isMpPayment: débito, crédito y transferencia (diario 35); no efectivo ni GoCuotas', () => {
  assert.equal(isMpPayment(methodsById.get('transferencia')), true);
  assert.equal(isMpPayment(methodsById.get('debito')), true);
  assert.equal(isMpPayment(methodsById.get('credito')), true);
  assert.equal(isMpPayment(methodsById.get('efectivo')), false);
  assert.equal(isMpPayment(methodsById.get('gocuotas')), false);
  assert.equal(isMpPayment({ id: 'transferencia' }), true, 'sin odooJournal toma el valor inicial');
  assert.equal(isMpPayment({ id: 'transferencia', odooJournal: 7 }), false);
  assert.equal(isMpPayment(undefined), false);
});

test('mpPaymentsOf: claves como en Odoo (transferencias numeradas) y solo medios de Mercado Pago', () => {
  const o = order([
    { methodId: 'efectivo', amount: 1000 },
    { methodId: 'transferencia', amount: 4000 },
    { methodId: 'credito', detailId: '6', amount: 2000, operationNumber: '555' },
    { methodId: 'transferencia', amount: 3000 },
  ]);
  assert.deepEqual(mpPaymentsOf(o, methodsById), [
    { key: 'transferencia:#1', transfer: true, amount: 4000, operationNumber: null },
    { key: 'credito:6', transfer: false, amount: 2000, operationNumber: '555' },
    { key: 'transferencia:#2', transfer: true, amount: 3000, operationNumber: null },
  ]);
  assert.deepEqual(mpPaymentsOf(order([{ methodId: 'transferencia', amount: null }]), methodsById).map((e) => e.amount), [10000]);
});

test('checkOrderMp: transferencia encontrada → verificado; no encontrada → pendiente con deadline a 3 días hábiles', async () => {
  const found = await checkOrderMp(order([{ methodId: 'transferencia', amount: null }]), {
    mp: fakeMp([mpPay('900')]), locale, methodsById, usedIds: new Set(), now,
  });
  assert.equal(found['transferencia:#1'].status, 'verificado');
  assert.equal(found['transferencia:#1'].paymentId, '900');
  assert.equal(found['transferencia:#1'].checkedAt, now.toISOString());

  const missing = await checkOrderMp(order([{ methodId: 'transferencia', amount: null }]), {
    mp: fakeMp([]), locale, methodsById, usedIds: new Set(), now,
  });
  const r = missing['transferencia:#1'];
  assert.equal(r.status, 'pendiente');
  assert.equal(r.paymentId, undefined);
  // Martes 15/12 15:00 → viernes 18/12 15:00 (hora de Argentina).
  assert.equal(r.deadline, '2026-12-18T18:00:00.000Z');
  assert.equal(r.deadline, businessDeadline(now).toISOString());
});

test('checkOrderMp: Mercado Pago falla → pendiente con error "No pudimos consultar Mercado Pago" y no tira', async () => {
  const o = order([{ methodId: 'transferencia', amount: 6000 }, { methodId: 'debito', amount: 4000 }]);
  const failed = await checkOrderMp(o, { mp: fakeMp([], { fail: true }), locale, methodsById, usedIds: new Set(), now });
  assert.equal(MP_UNAVAILABLE, 'No pudimos consultar Mercado Pago');
  assert.deepEqual(Object.keys(failed), ['transferencia:#1', 'debito:']);
  for (const r of Object.values(failed)) {
    assert.equal(r.status, 'pendiente');
    assert.equal(r.error, 'No pudimos consultar Mercado Pago');
  }
  assert.ok(failed['transferencia:#1'].deadline, 'la transferencia lleva plazo');
  assert.equal(failed['debito:'].deadline, undefined, 'el posnet no');
  // Sin token (sin cliente) es lo mismo.
  const noClient = await checkOrderMp(o, { mp: null, locale, methodsById, usedIds: new Set(), now });
  assert.equal(noClient['transferencia:#1'].error, 'No pudimos consultar Mercado Pago');
});

test('checkOrderMp: sin cobros de Mercado Pago no consulta', async () => {
  const mp = fakeMp([]);
  assert.deepEqual(await checkOrderMp(order([{ methodId: 'efectivo', amount: null }]), { mp, locale, methodsById, now }), {});
  assert.equal(mp.calls.length, 0);
});

test('checkOrderMp: posnet del local por n° de operación; un pago ya usado no es candidato; dos transferencias iguales no usan el mismo pago', async () => {
  const pos = mpPay('777', { kind: 'posnet', storeId: locale.mpStoreId, amount: 4000, payerDoc: null });
  const o = order([
    { methodId: 'debito', amount: 4000, operationNumber: '777' },
    { methodId: 'transferencia', amount: 3000 },
    { methodId: 'transferencia', amount: 3000 },
  ], { totals: { collect: 10000 } });
  const r = await checkOrderMp(o, {
    mp: fakeMp([pos, mpPay('901', { amount: 3000 }), mpPay('902', { amount: 3000 }), mpPay('903', { amount: 3000 })]),
    locale, methodsById, usedIds: new Set(['901']), now,
  });
  assert.equal(r['debito:'].status, 'verificado');
  assert.equal(r['debito:'].paymentId, '777');
  assert.equal(r['transferencia:#1'].status, 'dudoso', '902 y 903 son del mismo CUIT');
  assert.deepEqual(r['transferencia:#1'].candidates, ['902', '903']);

  const one = await checkOrderMp(order([{ methodId: 'transferencia', amount: 3000 }, { methodId: 'transferencia', amount: 3000 }]), {
    mp: fakeMp([mpPay('902', { amount: 3000 })]), locale, methodsById, usedIds: async () => new Set(), now,
  });
  assert.equal(one['transferencia:#1'].paymentId, '902');
  assert.equal(one['transferencia:#2'].status, 'pendiente');
});

test('loadUsedMpIds: ids ligados a otras órdenes (todos o solo los pedidos)', async () => {
  const db = createFakeFirestore();
  await db.collection('pos_mp_links').doc('900').set({ orderId: 'o1', key: 'transferencia:#1' });
  await db.collection('pos_mp_links').doc('901').set({ orderId: 'o2', key: 'debito:' });
  assert.deepEqual([...await loadUsedMpIds(db)].sort(), ['900', '901']);
  assert.deepEqual([...await loadUsedMpIds(db, { exceptOrderId: 'o1' })], ['901']);
  assert.deepEqual([...await loadUsedMpIds(db, { ids: ['900', '999'] })], ['900']);
});

const lines = (delivery) => [{ lineId: 'L1', delivery, status: 'activo' }];
const transferEntries = [{ key: 'transferencia:#1', transfer: true, amount: 10000, operationNumber: null }];
const pending = { 'transferencia:#1': { status: 'pendiente', amount: 10000, checkedAt: now.toISOString(), deadline: '2026-12-18T18:00:00.000Z' } };

test('planMpConfirm: transferencia pendiente sin aceptar, o con entrega en el acto, no confirma', () => {
  assert.throws(() => planMpConfirm({ id: 'o1', lines: lines('envio') }, transferEntries, pending, { owners: new Map(), now }),
    { message: PENDING_TRANSFER_ERROR });
  assert.throws(() => planMpConfirm({ id: 'o1', lines: lines('ahora') }, transferEntries, pending, { owners: new Map(), acceptPendingTransfer: true, now }),
    { message: PENDING_TRANSFER_DELIVERY_ERROR });
});

test('planMpConfirm: pago ya ligado a otra orden → pendiente; ligar y soltar los propios', () => {
  const verified = { 'transferencia:#1': { status: 'verificado', paymentId: '900', amount: 10000, checkedAt: now.toISOString(), deadline: 'x' } };
  const taken = planMpConfirm({ id: 'o1', lines: lines('envio') }, transferEntries, verified, {
    owners: new Map([['900', 'o2']]), acceptPendingTransfer: true, now,
  });
  assert.equal(taken.mp['transferencia:#1'].status, 'pendiente');
  assert.equal(taken.mp['transferencia:#1'].paymentId, undefined);
  assert.deepEqual(taken.link, []);
  assert.equal(taken.mpOpen, true);
  assert.equal(taken.mpPendingAccepted, true);

  const mine = planMpConfirm({ id: 'o1', lines: lines('ahora'), mp: { 'transferencia:#1': { status: 'verificado', paymentId: '800' } } }, transferEntries, verified, {
    owners: new Map([['800', 'o1']]), now,
  });
  assert.equal(mine.mp['transferencia:#1'].status, 'verificado');
  assert.deepEqual(mine.link, [{ paymentId: '900', key: 'transferencia:#1' }]);
  assert.deepEqual(mine.unlink, ['800']);
  assert.equal(mine.mpPendingAccepted, false);
});

test('planMpConfirm: sin resultado para un cobro → pendiente sin consultar; posnet sin verificar no frena', () => {
  const entries = [{ key: 'debito:', transfer: false, amount: 10000, operationNumber: null }];
  const plan = planMpConfirm({ id: 'o1', lines: lines('ahora') }, entries, undefined, { owners: new Map(), now });
  assert.deepEqual(plan.mp['debito:'], { status: 'pendiente', amount: 10000, checkedAt: now.toISOString(), error: MP_UNAVAILABLE });
  assert.equal(plan.mpOpen, true);
});

// ---- Borrador: "Buscar en Mercado Pago" ----
import { checkDraftMp } from '../posOrders.mjs';

test('checkDraftMp: consulta con el monto que se cobra y guarda order.mp del borrador (sin ligar)', async () => {
  const db = createFakeFirestore();
  await db.collection('pos_orders').doc('o1').set({
    localId: 'BL', status: 'pendiente', createdAt: new Date('2026-12-15T14:30:00-03:00'), customer, wantsInvoice: true,
    lines: [{ lineId: 'L1', qty: 1, basePrice: 12500, status: 'activo', delivery: 'envio' }],
    payments: [{ methodId: 'transferencia', detailId: null, amount: null }],
  });
  const deps = { db, mp: fakeMp([mpPay('900')]), now, getPaymentMethodsById: async () => methodsById, listActivePromotions: async () => [], getLocale: async () => locale };
  const { mp } = await checkDraftMp('o1', deps);
  // 12.500 con 20 % de transferencia = 10.000.
  assert.equal(mp['transferencia:#1'].status, 'verificado');
  assert.equal((await db.collection('pos_orders').doc('o1').get()).data().mp['transferencia:#1'].paymentId, '900');
  assert.equal((await db.collection('pos_mp_links').doc('900').get()).exists, false);
});

test('checkOrderMp: busca desde 2 h antes de mandar a caja, y nunca más de 7 días atrás', async () => {
  const mp = fakeMp([]);
  await checkOrderMp(order([{ methodId: 'transferencia', amount: null }], { sentAt: new Date('2026-12-15T14:00:00-03:00') }), { mp, locale, methodsById, now });
  assert.equal(mp.calls[0].from.toISOString(), new Date('2026-12-15T12:00:00-03:00').toISOString());
  assert.equal(mp.calls[0].to.toISOString(), now.toISOString());
  const old = fakeMp([]);
  await checkOrderMp(order([{ methodId: 'transferencia', amount: null }], { createdAt: new Date('2026-11-01T10:00:00-03:00') }), { mp: old, locale, methodsById, now });
  assert.equal(old.calls[0].from.toISOString(), new Date('2026-12-08T15:00:00-03:00').toISOString());
});

test('checkOrderMp: cada resultado lleva el monto consultado', async () => {
  const r = await checkOrderMp(order([{ methodId: 'transferencia', amount: null }]), { mp: fakeMp([]), locale, methodsById, now });
  assert.equal(r['transferencia:#1'].amount, 10000);
  const failed = await checkOrderMp(order([{ methodId: 'debito', amount: null }]), { mp: null, locale, methodsById, now });
  assert.equal(failed['debito:'].amount, 10000);
});

test('planMpConfirm: resultado consultado con otro monto → no se usa (pendiente, sin ligar) y la regla de entrega aplica', () => {
  const stale = { 'transferencia:#1': { status: 'verificado', paymentId: '900', amount: 9000, checkedAt: 'x', deadline: '2026-12-18T18:00:00.000Z' } };
  assert.throws(() => planMpConfirm({ id: 'o1', lines: lines('ahora') }, transferEntries, stale, { owners: new Map(), acceptPendingTransfer: true, now }),
    { message: PENDING_TRANSFER_DELIVERY_ERROR });
  const plan = planMpConfirm({ id: 'o1', lines: lines('envio') }, transferEntries, stale, { owners: new Map(), acceptPendingTransfer: true, now });
  assert.deepEqual(plan.mp['transferencia:#1'], {
    status: 'pendiente', amount: 10000, checkedAt: now.toISOString(), error: MP_UNAVAILABLE, deadline: '2026-12-18T18:00:00.000Z',
  });
  assert.deepEqual(plan.link, []);
  // Sin monto (resultado viejo) tampoco se usa.
  const noAmount = { 'transferencia:#1': { status: 'verificado', paymentId: '900', checkedAt: 'x' } };
  assert.equal(planMpConfirm({ id: 'o1', lines: lines('envio') }, transferEntries, noAmount, { owners: new Map(), acceptPendingTransfer: true, now }).mp['transferencia:#1'].status, 'pendiente');
});

// ---- Venta anulada: suelta sus pagos de Mercado Pago ----
import { releaseMpLinks } from '../posMpService.mjs';
import { annulOrderReleasingGifts } from '../posGiftCardsService.mjs';

test('releaseMpLinks: borra solo los links de la orden y pone mpOpen false; si falla, no tira', async () => {
  const db = createFakeFirestore();
  await db.collection('pos_orders').doc('o1').set({ status: 'anulado', mpOpen: true });
  await db.collection('pos_mp_links').doc('900').set({ orderId: 'o1', key: 'transferencia:#1' });
  await db.collection('pos_mp_links').doc('901').set({ orderId: 'o1', key: 'debito:' });
  await db.collection('pos_mp_links').doc('902').set({ orderId: 'o2', key: 'debito:' });
  const r = await releaseMpLinks({ id: 'o1' }, db);
  assert.deepEqual(r.released.sort(), ['900', '901']);
  assert.deepEqual([...await loadUsedMpIds(db)], ['902']);
  assert.equal((await db.collection('pos_orders').doc('o1').get()).data().mpOpen, false);
  const broken = { collection: () => { throw new Error('Firestore caído'); } };
  assert.deepEqual(await releaseMpLinks({ id: 'o1' }, broken), { released: [], error: 'Firestore caído' });
});

test('annulOrderReleasingGifts: al anular una venta con cobros de Mercado Pago suelta sus pagos; sin mp no toca nada', async () => {
  const released = [];
  const deps = { releaseMpLinks: async (o) => { released.push(o.id); return { released: ['900'] }; } };
  const res = await annulOrderReleasingGifts('o1', 'Ana', 'motivo', { ...deps, markOrderAnnulled: async () => ({ id: 'o1', status: 'anulado', mp: { 'transferencia:#1': { status: 'pendiente' } }, mpOpen: true }) });
  assert.deepEqual(released, ['o1']);
  assert.equal(res.mpOpen, false);
  await annulOrderReleasingGifts('o2', 'Ana', '', { ...deps, markOrderAnnulled: async () => ({ id: 'o2', status: 'anulado' }) });
  assert.deepEqual(released, ['o1']);
});

// ---- Cruce acotado y tiempo de consulta ----
import { computeMpOpen } from '../posMpService.mjs';
import { createMpClient } from '../posMp.mjs';
import { checkMpForOrder } from '../posOrders.mjs';

function envFor(t, vars) {
  for (const [k, v] of Object.entries(vars)) {
    const prev = process.env[k];
    if (v === null) delete process.env[k]; else process.env[k] = v;
    t.after(() => { if (prev === undefined) delete process.env[k]; else process.env[k] = prev; });
  }
}

test('computeMpOpen: verificado abierto solo con MP_RECONCILE=1 y menos de 30 días (checkedAt o confirmedAt); el resto como antes', (t) => {
  const at = new Date('2026-12-15T12:00:00.000Z');
  const day = 24 * 60 * 60_000;
  const v = (checkedAt) => ({ mp: { 'debito:': { status: 'verificado', paymentId: '1', ...(checkedAt ? { checkedAt } : {}) } }, confirmedAt: at });
  envFor(t, { MP_RECONCILE: null });
  assert.equal(computeMpOpen(v(at.toISOString()), at), false, 'sin conciliación no hay nada que esperar');
  assert.equal(computeMpOpen({ mp: { a: { status: 'pendiente' } } }, at), true);
  assert.equal(computeMpOpen({ mp: { a: { status: 'dudoso' } } }, at), true);
  assert.equal(computeMpOpen({ mp: { a: { status: 'conciliado' } }, pickingWarningOn: true }, at), true, 'con el aviso del remito sin sacar');
  process.env.MP_RECONCILE = '1';
  assert.equal(computeMpOpen(v(at.toISOString()), new Date(at.getTime() + 29 * day)), true);
  assert.equal(computeMpOpen(v(at.toISOString()), new Date(at.getTime() + 31 * day)), false);
  assert.equal(computeMpOpen(v(null), new Date(at.getTime() + 31 * day)), false, 'sin checkedAt cuenta desde la confirmación');
  assert.equal(computeMpOpen({ mp: { a: { status: 'conciliado' }, b: { status: 'resuelto' } } }, at), false);
});

test('checkOrderMp: no repite un pago que viene en la búsqueda y también por n° de operación', async () => {
  const p = mpPay('900', { kind: 'posnet', storeId: locale.mpStoreId });
  const mp = { searchPayments: async () => [p, { ...p }], getPayment: async () => ({ ...p }) };
  const out = await checkOrderMp(order([{ methodId: 'debito', detailId: '', amount: 10000, operationNumber: '900' }]), { mp, locale, methodsById, now });
  assert.equal(out['debito:'].status, 'verificado');
  assert.equal(out['debito:'].paymentId, '900');
  const noOp = await checkOrderMp(order([{ methodId: 'debito', detailId: '', amount: 10000 }]), { mp, locale, methodsById, now });
  assert.equal(noOp['debito:'].status, 'verificado', 'sin duplicados no queda dudoso consigo mismo');
});

test('checkMpForOrder (al confirmar): Mercado Pago lento → corta a tiempo (budgetMs) y los cobros quedan pendientes "No pudimos consultar Mercado Pago"', async () => {
  const db = createFakeFirestore();
  await db.collection('pos_orders').doc('o1').set({
    localId: 'BL', status: 'pendiente', createdAt: new Date('2026-12-15T14:30:00-03:00'), customer, wantsInvoice: true,
    lines: [{ lineId: 'L1', qty: 1, basePrice: 10000, status: 'activo', delivery: 'envio' }],
    payments: [{ methodId: 'transferencia', detailId: null, amount: null }],
  });
  let aborted = 0;
  // Fetch que nunca responde salvo que lo corten.
  const fetchImpl = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { aborted += 1; reject(signal.reason); }, { once: true });
  });
  const mp = createMpClient({ token: 't', fetchImpl });
  const err = console.error;
  console.error = () => {};
  const t0 = Date.now();
  let res;
  try {
    res = await checkMpForOrder('o1', {
      db, mp, now, budgetMs: 100,
      getPaymentMethodsById: async () => methodsById, listActivePromotions: async () => [], getLocale: async () => locale,
    });
  } finally {
    console.error = err;
  }
  assert.ok(Date.now() - t0 < 2000, `tardó ${Date.now() - t0} ms`);
  assert.equal(res.results['transferencia:#1'].status, 'pendiente');
  assert.equal(res.results['transferencia:#1'].error, MP_UNAVAILABLE);
  assert.equal(aborted, 1, 'el pedido a Mercado Pago se cortó');
});

test('checkOrderMp: budgetMs también corta un cliente que no respeta el signal', async () => {
  const mp = { searchPayments: () => new Promise(() => {}), getPayment: () => new Promise(() => {}) };
  const err = console.error;
  console.error = () => {};
  try {
    const out = await checkOrderMp(order([{ methodId: 'transferencia', amount: 10000 }]), { mp, locale, methodsById, now, budgetMs: 50 });
    assert.equal(out['transferencia:#1'].status, 'pendiente');
    assert.equal(out['transferencia:#1'].error, MP_UNAVAILABLE);
  } finally {
    console.error = err;
  }
});
