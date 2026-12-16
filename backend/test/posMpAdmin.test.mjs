import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listMpIssues, assignMpPayment, resolveMpPayment, listMpSurplus, listPendingTransfers, listMpDay, MP_NOT_CONNECTED } from '../posMpAdmin.mjs';
import { DEFAULT_PAYMENT_METHODS, DEFAULT_LOCALES, withMethodDefaults } from '../posConfig.mjs';
import { createFakeFirestore } from './helpers/fakeFirestore.mjs';

const methodsById = new Map(DEFAULT_PAYMENT_METHODS.map((m) => [m.id, withMethodDefaults(m)]));
const getLocale = async (id) => DEFAULT_LOCALES.find((l) => l.id === id);
const admin = { name: 'Nancy', role: 'admin' };
const customer = { docNumber: '30123456', name: 'Ana Pérez', phone: '1155550000', email: 'ana@x.com' };
const confirmedAt = new Date('2026-12-15T14:30:00-03:00');

const order = (id, extra = {}) => ({
  number: `BL-${id}`, localId: 'BL', status: 'confirmado', confirmedAt, customer, mpOpen: true,
  payments: [{ methodId: 'transferencia', amount: 10000 }],
  mp: { 'transferencia:#1': { status: 'dudoso', candidates: ['900', '901'], amount: 10000, checkedAt: '2026-12-15T17:30:00.000Z', deadline: '2026-12-18T17:30:00.000Z' } },
  ...extra,
});
const mpPay = (id, extra = {}) => ({
  id, amount: 10000, status: 'approved', createdAt: '2026-12-15T17:40:00.000Z', kind: 'transfer', storeId: null, payerDoc: '27301234565', ...extra,
});
const fakeMp = (payments) => ({
  calls: [],
  async getPayment(id) { this.calls.push(['getPayment', id]); return payments.find((p) => p.id === String(id)) ?? null; },
  async searchPayments(range) { this.calls.push(['searchPayments', range]); return payments; },
});

async function seed(orders, links = {}) {
  const db = createFakeFirestore();
  for (const [id, o] of Object.entries(orders)) await db.collection('pos_orders').doc(id).set(o);
  for (const [id, l] of Object.entries(links)) await db.collection('pos_mp_links').doc(id).set(l);
  return db;
}
const readOrder = async (db, id) => (await db.collection('pos_orders').doc(id).get()).data();
const readLink = async (db, id) => (await db.collection('pos_mp_links').doc(id).get()).data();

test('assignMpPayment: pago aprobado con el monto → verificado y ligado; ya ligado a otra venta → error "Ese pago ya está asignado a <número>"', async () => {
  const db = await seed({ o1: order('0001'), o2: order('0002', { mp: { 'transferencia:#1': { status: 'verificado', paymentId: '901', amount: 10000 } } }) }, {
    901: { orderId: 'o2', key: 'transferencia:#1' },
  });
  const mp = fakeMp([mpPay('900', { amount: 10000.5 }), mpPay('901')]);
  const res = await assignMpPayment('o1', { key: 'transferencia:#1', paymentId: '900' }, admin, { db, mp });
  const entry = (await readOrder(db, 'o1')).mp['transferencia:#1'];
  assert.equal(entry.status, 'verificado');
  assert.equal(entry.paymentId, '900');
  assert.equal(entry.resolvedBy, 'Nancy');
  assert.equal(entry.candidates, undefined, 'sin candidatos');
  assert.equal(entry.deadline, '2026-12-18T17:30:00.000Z', 'conserva el plazo');
  assert.deepEqual(await readLink(db, '900').then(({ orderId, key }) => ({ orderId, key })), { orderId: 'o1', key: 'transferencia:#1' });
  assert.equal((await readOrder(db, 'o1')).mpOpen, false, 'sin conciliación prendida (MP_RECONCILE) el verificado sale del cruce');
  assert.equal(res.mp['transferencia:#1'].status, 'verificado');

  const db2 = await seed({ o1: order('0001'), o2: order('0002') }, { 901: { orderId: 'o2', key: 'transferencia:#1' } });
  await assert.rejects(
    assignMpPayment('o1', { key: 'transferencia:#1', paymentId: '901' }, admin, { db: db2, mp }),
    { message: 'Ese pago ya está asignado a BL-0002' },
  );
  assert.equal((await readOrder(db2, 'o1')).mp['transferencia:#1'].status, 'dudoso', 'no cambia nada');
  assert.equal((await readLink(db2, '901')).orderId, 'o2');
});

test('assignMpPayment: monto distinto en más de $1 → error', async () => {
  const db = await seed({ o1: order('0001') });
  const mp = fakeMp([mpPay('900', { amount: 10001.5 }), mpPay('902', { status: 'pending' })]);
  await assert.rejects(assignMpPayment('o1', { key: 'transferencia:#1', paymentId: '900' }, admin, { db, mp }), /no coincide/);
  await assert.rejects(assignMpPayment('o1', { key: 'transferencia:#1', paymentId: '902' }, admin, { db, mp }), /no está aprobado/);
  await assert.rejects(assignMpPayment('o1', { key: 'transferencia:#1', paymentId: '999' }, admin, { db, mp }), /No existe ese pago/);
  await assert.rejects(assignMpPayment('o1', { key: 'transferencia:#1', paymentId: '900' }, admin, { db, mp: null }), { message: MP_NOT_CONNECTED });
  assert.equal((await readOrder(db, 'o1')).mp['transferencia:#1'].status, 'dudoso');
  assert.equal(await readLink(db, '900'), undefined);
});

test('resolveMpPayment: sin motivo → error; con motivo → resuelto', async () => {
  const db = await seed({ o1: order('0001', { mp: { 'debito:': { status: 'no_encontrado', amount: 5000, checkedAt: 'x' } } }) });
  await assert.rejects(resolveMpPayment('o1', { key: 'debito:', reason: '   ' }, admin, { db }), /motivo/);
  assert.equal((await readOrder(db, 'o1')).mp['debito:'].status, 'no_encontrado');
  await resolveMpPayment('o1', { key: 'debito:', reason: 'Cobrado con otro posnet' }, admin, { db });
  const data = await readOrder(db, 'o1');
  assert.equal(data.mp['debito:'].status, 'resuelto');
  assert.equal(data.mp['debito:'].resolvedReason, 'Cobrado con otro posnet');
  assert.equal(data.mp['debito:'].resolvedBy, 'Nancy');
  assert.equal(data.mpOpen, false, 'sale del cruce');
  await assert.rejects(resolveMpPayment('o1', { key: 'debito:', reason: 'otra vez' }, admin, { db }), /ya está resuelto/);
});

test('resolveMpPayment: con el aviso del remito puesto la venta sigue en el cruce hasta sacarlo', async () => {
  const db = await seed({ o1: order('0001', { pickingWarningOn: true, pickingWarningCleared: false, mp: { 'transferencia:#1': { status: 'no_encontrado', amount: 10000 } } }) });
  await resolveMpPayment('o1', { key: 'transferencia:#1', reason: 'Pagó en efectivo' }, admin, { db });
  assert.equal((await readOrder(db, 'o1')).mpOpen, true);
});

test('listMpIssues: filtra por local y estado y trae teléfono del cliente', async () => {
  const db = await seed({
    o1: order('0001'),
    o2: order('0002', { localId: 'LL', number: 'LL-0002' }),
    o3: order('0003', { mp: { 'debito:': { status: 'no_encontrado', amount: 5000 }, 'credito:3': { status: 'verificado', paymentId: '950', amount: 3000 } } }),
    o4: order('0004', { status: 'anulado' }),
    o5: order('0005', { mpOpen: false, mp: { 'debito:': { status: 'resuelto', amount: 1 } } }),
  }, { 901: { orderId: 'o9', key: 'transferencia:#1' } });
  const mp = fakeMp([mpPay('900'), mpPay('901')]);
  const all = await listMpIssues({ localId: 'BL' }, { db, mp, methodsById });
  assert.deepEqual(all.map((i) => [i.orderId, i.key, i.mp.status]).sort(), [['o1', 'transferencia:#1', 'dudoso'], ['o3', 'debito:', 'no_encontrado']]);
  const dudoso = all.find((i) => i.orderId === 'o1');
  assert.deepEqual(dudoso.customer, { name: 'Ana Pérez', docNumber: '30123456', phone: '1155550000' });
  assert.equal(dudoso.number, 'BL-0001');
  assert.equal(dudoso.localId, 'BL');
  assert.equal(dudoso.label, 'Transferencia');
  assert.equal(dudoso.amount, 10000);
  assert.equal(dudoso.date, confirmedAt.toISOString());
  assert.deepEqual(dudoso.candidates.map((c) => c.id), ['900'], 'saca el candidato ya ligado a otra venta');
  assert.equal(dudoso.candidates[0].amount, 10000);
  assert.equal(dudoso.candidates[0].payerDoc, '27301234565');
  assert.equal(all.find((i) => i.orderId === 'o3').label, 'Tarjeta débito');

  const onlyRed = await listMpIssues({ localId: 'BL', status: 'no_encontrado' }, { db, mp, methodsById });
  assert.deepEqual(onlyRed.map((i) => i.orderId), ['o3']);
  const ll = await listMpIssues({ localId: 'LL' }, { db, mp, methodsById });
  assert.deepEqual(ll.map((i) => i.number), ['LL-0002']);

  // Sin Mercado Pago la lista igual sale (los candidatos, solo con el id).
  const noMp = await listMpIssues({ localId: 'BL', status: 'dudoso' }, { db, mp: null, methodsById });
  assert.deepEqual(noMp[0].candidates, [{ id: '900' }]);
});

test('listMpSurplus: pagos del posnet del local ese día sin ligar', async () => {
  const db = await seed({}, { 801: { orderId: 'o1', key: 'debito:' } });
  const store = '72892788';
  const mp = fakeMp([
    mpPay('800', { kind: 'posnet', storeId: store, createdAt: '2026-12-15T15:00:00.000Z' }),
    mpPay('801', { kind: 'posnet', storeId: store }),
    mpPay('802', { kind: 'posnet', storeId: '47430197' }),
    mpPay('803', { kind: 'posnet', storeId: store, status: 'refunded' }),
    mpPay('804', { kind: 'transfer' }),
  ]);
  const out = await listMpSurplus({ localId: 'BL', date: '2026-12-15' }, { db, mp, getLocale });
  assert.deepEqual(out.map((p) => p.id), ['800']);
  const [, range] = mp.calls.find((c) => c[0] === 'searchPayments');
  assert.equal(range.from.toISOString(), '2026-12-15T03:00:00.000Z');
  assert.equal(range.to.toISOString(), '2026-12-16T03:00:00.000Z');
  await assert.rejects(listMpSurplus({ localId: 'BL', date: '2026-12-15' }, { db, mp: null, getLocale }), { message: MP_NOT_CONNECTED });
  await assert.rejects(listMpSurplus({ localId: 'BL', date: '15/12' }, { db, mp, getLocale }), /fecha/);
});

test('assignMpPayment: cobro devuelto → el pago nuevo queda ligado y el anterior se suelta', async () => {
  const db = await seed({ o1: order('0001', { mp: { 'debito:': { status: 'devuelto', paymentId: '700', amount: 5000 } } }) }, {
    700: { orderId: 'o1', key: 'debito:' },
  });
  const mp = fakeMp([mpPay('701', { amount: 5000, kind: 'posnet', storeId: '72892788' })]);
  await assignMpPayment('o1', { key: 'debito:', paymentId: '701' }, admin, { db, mp, getLocale });
  assert.equal((await readOrder(db, 'o1')).mp['debito:'].paymentId, '701');
  assert.equal(await readLink(db, '700'), undefined);
  assert.equal((await readLink(db, '701')).orderId, 'o1');
  await assert.rejects(assignMpPayment('o1', { key: 'debito:', paymentId: '701' }, admin, { db, mp, getLocale }), /ya está verificado/);
});

test('assignMpPayment: el pago tiene que ser del tipo del cobro y, si es posnet, del local de la venta', async () => {
  const devuelto = (key) => order('0001', { mp: { [key]: { status: 'dudoso', candidates: [], amount: 5000 } } });
  const mp = fakeMp([
    mpPay('800', { amount: 5000, kind: 'other' }),
    mpPay('801', { amount: 5000, kind: 'transfer' }),
    mpPay('802', { amount: 5000, kind: 'posnet', storeId: '47430197' }), // Las Lomas
    mpPay('803', { amount: 5000, kind: 'posnet', storeId: '72892788' }), // Belgrano
  ]);
  const db = await seed({ o1: devuelto('debito:'), o2: devuelto('transferencia:#1') });
  const assign = (orderId, key, paymentId) => assignMpPayment(orderId, { key, paymentId }, admin, { db, mp, getLocale });
  await assert.rejects(assign('o1', 'debito:', '800'), { message: 'Ese pago no es del tipo del cobro' });
  await assert.rejects(assign('o1', 'debito:', '801'), { message: 'Ese pago no es del tipo del cobro' });
  await assert.rejects(assign('o1', 'debito:', '802'), { message: 'Ese pago es de otro local' });
  await assert.rejects(assign('o2', 'transferencia:#1', '800'), { message: 'Ese pago no es del tipo del cobro' });
  await assert.rejects(assign('o2', 'transferencia:#1', '803'), { message: 'Ese pago no es del tipo del cobro' });
  assert.equal(await readLink(db, '802'), undefined, 'no liga nada');
  assert.equal((await assign('o1', 'debito:', '803')).mp['debito:'].status, 'verificado');
  assert.equal((await assign('o2', 'transferencia:#1', '801')).mp['transferencia:#1'].status, 'verificado');
});

test('listPendingTransfers: transferencias del local sin acreditar (pendiente, dudosa, no encontrada) de ventas confirmadas', async () => {
  const t = (status, extra = {}) => ({ status, amount: 10000, deadline: '2026-12-18T17:30:00.000Z', ...extra });
  const db = await seed({
    o1: order('0001', { mp: { 'transferencia:#1': t('pendiente', { deadline: '2026-12-19T17:30:00.000Z' }), 'debito:': { status: 'pendiente', amount: 1 } } }),
    o2: order('0002', { mp: { 'transferencia:#1': t('dudoso'), 'transferencia:#2': t('no_encontrado', { amount: 500 }) } }),
    o3: order('0003', { mp: { 'transferencia:#1': t('verificado') } }),
    o4: order('0004', { localId: 'LL', mp: { 'transferencia:#1': t('pendiente') } }),
    o5: order('0005', { status: 'pendiente', mp: { 'transferencia:#1': t('pendiente') } }),
    o6: order('0006', { mpOpen: false, mp: { 'transferencia:#1': t('pendiente') } }),
    o7: order('0007', { mp: { 'transferencia:#1': t('resuelto') } }),
  });
  const rows = await listPendingTransfers('BL', { db, methodsById });
  assert.deepEqual(rows.map((r) => [r.number, r.key, r.status]), [
    ['BL-0002', 'transferencia:#1', 'dudoso'],
    ['BL-0002', 'transferencia:#2', 'no_encontrado'],
    ['BL-0001', 'transferencia:#1', 'pendiente'],
  ]);
  assert.deepEqual(rows[2], {
    orderId: 'o1', number: 'BL-0001', customer: { name: 'Ana Pérez', phone: '1155550000' },
    key: 'transferencia:#1', label: 'Transferencia', amount: 10000, deadline: '2026-12-19T17:30:00.000Z', status: 'pendiente',
  });
  assert.equal(rows[1].label, 'Transferencia 2');
  await assert.rejects(listPendingTransfers('', { db, methodsById }), { message: 'Elegí el local' });
});

test('listMpDay: cobros de Mercado Pago de las ventas confirmadas ese día (Argentina), en cualquier estado, con el recibo de Odoo; filtra por local', async () => {
  const db = await seed({
    ok: order('0010', {
      mpOpen: false,
      mp: { 'transferencia:#1': { status: 'verificado', paymentId: '195664730212', amount: 80 } },
      odooPayments: { 'transferencia:#1': { journalId: 35, amount: 79.99, paymentId: 66100 } },
    }),
    legacy: order('0011', {
      confirmedAt: new Date('2026-12-15T23:50:00-03:00'),
      mp: { 'transferencia:#1': { status: 'pendiente', amount: 500 } },
      odooPayments: { 'transferencia:': { journalId: 35, amount: 500, paymentId: 7 } },
    }),
    otroLocal: order('0012', { localId: 'LL', mp: { 'tarjeta:1': { status: 'verificado', paymentId: '5', amount: 1 } } }),
    otroDia: order('0013', { confirmedAt: new Date('2026-12-16T00:10:00-03:00') }),
    sinMp: order('0014', { mp: {} }),
  });
  const rows = await listMpDay({ date: '2026-12-15' }, { db, methodsById });
  assert.deepEqual(rows.map((r) => [r.number, r.mp.status, r.odooPaymentId]), [
    ['BL-0011', 'pendiente', 7], ['BL-0010', 'verificado', 66100], ['BL-0012', 'verificado', null],
  ], 'la última confirmada primero; la transferencia vieja (clave "transferencia:") encuentra su recibo');
  const bl = await listMpDay({ date: '2026-12-15', localId: 'LL' }, { db, methodsById });
  assert.deepEqual(bl.map((r) => r.number), ['BL-0012']);
  assert.equal(rows.find((r) => r.number === 'BL-0010').mp.paymentId, '195664730212');
  await assert.rejects(listMpDay({ date: 'ayer' }, { db, methodsById }), /fecha válida/);
});
