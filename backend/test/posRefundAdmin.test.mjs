import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { listRefunds, approveRefund, rejectRefund, markRefundDone } from '../posRefundAdmin.mjs';
import { MP_NOT_CONNECTED } from '../posMpAdmin.mjs';
import { DEFAULT_PAYMENT_METHODS, withMethodDefaults } from '../posConfig.mjs';
import { createFakeFirestore } from './helpers/fakeFirestore.mjs';

const methodsById = new Map(DEFAULT_PAYMENT_METHODS.map((m) => [m.id, withMethodDefaults(m)]));
const admin = { name: 'Nancy', role: 'admin' };
const customer = { docNumber: '30123456', name: 'Ana Pérez', phone: '1155550000' };
const confirmedAt = new Date('2026-12-15T14:30:00-03:00');
const NOW = new Date('2026-12-16T12:00:00-03:00');

const mpEntry = (extra = {}) => ({
  purchaseOrderId: 'p1', purchaseNumber: 'BL-0001', key: 'credito:3', amount: 15000, status: 'por_aprobar', ...extra,
});
const ret = (extra = {}) => ({
  number: 'BL-R-0001', localId: 'BL', status: 'confirmado', confirmedAt, customer, mpRefundOpen: true,
  mpRefunds: { 555: mpEntry() },
  ...extra,
});
const payment = (extra = {}) => ({ id: '555', amount: 30000, status: 'approved', refundedAmount: 0, refunds: [], ...extra });
const tick = () => new Promise((r) => setTimeout(r, 5));
const fakeMp = ({ pay = payment(), refund = null } = {}) => ({
  calls: [],
  async getPayment(id) { this.calls.push(['getPayment', id]); return pay; },
  async refundPayment(id, amount, key) {
    this.calls.push(['refundPayment', id, amount, key]);
    await tick();
    if (refund instanceof Error) throw refund;
    return refund ?? { id: 'r-77', amount, status: 'approved' };
  },
});
const odooOk = () => {
  const calls = [];
  const fn = async (order, paymentId) => { calls.push([order.number, paymentId, order.mpRefunds[paymentId].status]); return { odooPaymentIds: [901], warning: null }; };
  return Object.assign(fn, { calls });
};

async function seed(orders) {
  const db = createFakeFirestore();
  for (const [id, o] of Object.entries(orders)) await db.collection('pos_orders').doc(id).set(o);
  return db;
}
const readOrder = async (db, id) => (await db.collection('pos_orders').doc(id).get()).data();

afterEach(() => { delete process.env.MP_REFUNDS; });

test('approveRefund: por_aprobar → devuelto con refundId y llama a Odoo', async () => {
  const db = await seed({ r1: ret() });
  const mp = fakeMp();
  const payRefundInOdoo = odooOk();
  const res = await approveRefund('r1', { paymentId: '555' }, admin, { db, mp, payRefundInOdoo });
  assert.deepEqual(mp.calls, [['getPayment', '555'], ['refundPayment', '555', 15000, 'pos-refund-r1-555']]);
  const e = (await readOrder(db, 'r1')).mpRefunds['555'];
  assert.equal(e.status, 'devuelto');
  assert.equal(e.refundId, 'r-77');
  assert.equal(e.amount, 15000, 'el monto no cambia');
  assert.equal(e.approvedBy, 'Nancy');
  assert.ok(e.approvedAt && e.refundedAt);
  assert.equal(e.odooPaymentId, 901);
  assert.equal(e.odooWarning, null);
  assert.deepEqual(payRefundInOdoo.calls, [['BL-R-0001', '555', 'devuelto']]);
  assert.equal((await readOrder(db, 'r1')).mpRefundOpen, true, 'devuelto sigue abierto hasta conciliar');
  assert.equal(res.mpRefunds['555'].status, 'devuelto');
});

test('approveRefund: Odoo sin pago (aviso) o con error → devuelto igual; el aviso se guarda', async () => {
  const db = await seed({ r1: ret(), r2: ret() });
  const noPayment = async () => ({ odooPaymentIds: [], warning: 'Sin nota de crédito: registrá el reintegro a mano en Odoo' });
  await approveRefund('r1', { paymentId: '555' }, admin, { db, mp: fakeMp(), payRefundInOdoo: noPayment });
  const e1 = (await readOrder(db, 'r1')).mpRefunds['555'];
  assert.equal(e1.status, 'devuelto');
  assert.equal(e1.odooPaymentId, null);
  assert.match(e1.odooWarning, /Sin nota de crédito/);
  const failing = async () => { throw new Error('Odoo caído'); };
  await approveRefund('r2', { paymentId: '555' }, admin, { db, mp: fakeMp({ refund: { id: 'r-78', amount: 15000, status: 'approved' } }), payRefundInOdoo: failing });
  const e2 = (await readOrder(db, 'r2')).mpRefunds['555'];
  assert.equal(e2.status, 'devuelto', 'un error de Odoo no deshace el reintegro');
  assert.match(e2.odooWarning, /Odoo caído/);
});

test('approveRefund: dos aprobaciones a la vez → una sola llamada a refundPayment; la otra "ya se está devolviendo"', async () => {
  const db = await seed({ r1: ret() });
  const mp = fakeMp();
  const deps = { db, mp, payRefundInOdoo: odooOk() };
  const results = await Promise.allSettled([
    approveRefund('r1', { paymentId: '555' }, admin, deps),
    approveRefund('r1', { paymentId: '555' }, { name: 'María' }, deps),
  ]);
  assert.equal(mp.calls.filter(([c]) => c === 'refundPayment').length, 1);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.find((r) => r.status === 'rejected');
  assert.equal(rejected.reason.message, 'Ese reintegro ya se está devolviendo o ya se devolvió');
  assert.equal((await readOrder(db, 'r1')).mpRefunds['555'].status, 'devuelto');
  await assert.rejects(approveRefund('r1', { paymentId: '555' }, admin, deps), { message: 'Ese reintegro ya se está devolviendo o ya se devolvió' });
});

test('approveRefund: el pago ya tiene 20000 devueltos a mano de 30000 y se piden 15000 → a_mano "queda $ 10.000"', async () => {
  const db = await seed({ r1: ret() });
  const mp = fakeMp({ pay: payment({ refundedAmount: 20000 }) });
  const res = await approveRefund('r1', { paymentId: '555' }, admin, { db, mp, payRefundInOdoo: odooOk() });
  assert.deepEqual(mp.calls.map(([c]) => c), ['getPayment'], 'no devuelve');
  const e = (await readOrder(db, 'r1')).mpRefunds['555'];
  assert.equal(e.status, 'a_mano');
  assert.equal(e.reason, 'En Mercado Pago queda $ 10.000 para devolver de ese pago');
  assert.equal(res.mpRefunds['555'].status, 'a_mano');

  const db2 = await seed({ r1: ret() });
  const mp2 = fakeMp({ pay: payment({ status: 'refunded', refundedAmount: 30000 }) });
  await approveRefund('r1', { paymentId: '555' }, admin, { db: db2, mp: mp2, payRefundInOdoo: odooOk() });
  assert.equal((await readOrder(db2, 'r1')).mpRefunds['555'].reason, 'En Mercado Pago queda $ 0 para devolver de ese pago');
});

test('approveRefund: Mercado Pago rechaza (400) → a_mano con el mensaje; 503 → queda devolviendo', async () => {
  const db = await seed({ r1: ret(), r2: ret(), r3: ret() });
  const rejected = Object.assign(new Error('Mercado Pago respondió 400'), { status: 400, mpMessage: 'Payment too old to be refunded' });
  const payRefundInOdoo = odooOk();
  await approveRefund('r1', { paymentId: '555' }, admin, { db, mp: fakeMp({ refund: rejected }), payRefundInOdoo });
  const e1 = (await readOrder(db, 'r1')).mpRefunds['555'];
  assert.equal(e1.status, 'a_mano');
  assert.match(e1.reason, /Payment too old to be refunded/);
  assert.equal(payRefundInOdoo.calls.length, 0, 'sin devolución no se paga en Odoo');

  const down = Object.assign(new Error('Mercado Pago respondió 503'), { status: 503 });
  await assert.rejects(
    approveRefund('r2', { paymentId: '555' }, admin, { db, mp: fakeMp({ refund: down }), payRefundInOdoo }),
    { message: 'Mercado Pago no respondió: se reintenta solo' },
  );
  const e2 = (await readOrder(db, 'r2')).mpRefunds['555'];
  assert.equal(e2.status, 'devolviendo');
  assert.equal(e2.approvedBy, 'Nancy');
  assert.equal((await readOrder(db, 'r2')).mpRefundOpen, true);

  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  await assert.rejects(
    approveRefund('r3', { paymentId: '555' }, admin, { db, mp: fakeMp({ refund: timeout }), payRefundInOdoo }),
    { message: 'Mercado Pago no respondió: se reintenta solo' },
  );
  assert.equal((await readOrder(db, 'r3')).mpRefunds['555'].status, 'devolviendo');
});

test('approveRefund: MP_REFUNDS=0 → error, no cambia nada; sin conexión, error', async () => {
  process.env.MP_REFUNDS = '0';
  const db = await seed({ r1: ret() });
  const mp = fakeMp();
  await assert.rejects(approveRefund('r1', { paymentId: '555' }, admin, { db, mp }), { message: 'Los reintegros por Mercado Pago están apagados' });
  assert.equal(mp.calls.length, 0);
  assert.equal((await readOrder(db, 'r1')).mpRefunds['555'].status, 'por_aprobar');
  delete process.env.MP_REFUNDS;
  await assert.rejects(approveRefund('r1', { paymentId: '555' }, admin, { db, mp: null }), { message: MP_NOT_CONNECTED });
  assert.equal((await readOrder(db, 'r1')).mpRefunds['555'].status, 'por_aprobar');
});

test('approveRefund / rejectRefund / markRefundDone: solo devoluciones confirmadas', async () => {
  const db = await seed({ e1: ret({ status: 'error', mpRefunds: { 555: mpEntry(), 'manual:transferencia': { amount: 1000, status: 'a_mano', reason: 'x' } } }) });
  const mp = fakeMp();
  const msg = { message: 'La devolución no está confirmada' };
  await assert.rejects(approveRefund('e1', { paymentId: '555' }, admin, { db, mp }), msg);
  await assert.rejects(rejectRefund('e1', { paymentId: '555', reason: 'cargada mal' }, admin, { db }), msg);
  await assert.rejects(markRefundDone('e1', { key: 'manual:transferencia', note: 'ok' }, admin, { db }), msg);
  assert.equal(mp.calls.length, 0);
  assert.equal((await readOrder(db, 'e1')).mpRefunds['555'].status, 'por_aprobar');
  await assert.rejects(approveRefund('nope', { paymentId: '555' }, admin, { db, mp }), /no encontrada/);
});

test('rejectRefund: solo por_aprobar y con motivo → a_mano "Rechazado: <motivo>"', async () => {
  const db = await seed({ r1: ret() });
  await assert.rejects(rejectRefund('r1', { paymentId: '555', reason: '  ' }, admin, { db }), /motivo/);
  assert.equal((await readOrder(db, 'r1')).mpRefunds['555'].status, 'por_aprobar');
  await rejectRefund('r1', { paymentId: '555', reason: 'Cargada con el medio equivocado' }, admin, { db });
  const data = await readOrder(db, 'r1');
  assert.equal(data.mpRefunds['555'].status, 'a_mano');
  assert.equal(data.mpRefunds['555'].reason, 'Rechazado: Cargada con el medio equivocado');
  assert.equal(data.mpRefunds['555'].rejectedBy, 'Nancy');
  assert.equal(data.mpRefundOpen, true);
  await assert.rejects(rejectRefund('r1', { paymentId: '555', reason: 'otra vez' }, admin, { db }), /no está por aprobar/);
});

test('markRefundDone: solo a_mano y con nota → hecho; todos cerrados → mpRefundOpen false', async () => {
  const db = await seed({ r1: ret({ mpRefunds: {
    555: mpEntry({ status: 'conciliado', refundId: 'r-1' }),
    'manual:transferencia': { amount: 2000, status: 'a_mano', reason: 'La compra no es del POS' },
  } }) });
  await assert.rejects(markRefundDone('r1', { key: 'manual:transferencia', note: '' }, admin, { db }), /nota/);
  await assert.rejects(markRefundDone('r1', { key: '555', note: 'listo' }, admin, { db }), /no está a mano/);
  await markRefundDone('r1', { key: 'manual:transferencia', note: 'Transferido al CBU el 17/12' }, admin, { db });
  const data = await readOrder(db, 'r1');
  assert.equal(data.mpRefunds['manual:transferencia'].status, 'hecho');
  assert.equal(data.mpRefunds['manual:transferencia'].doneBy, 'Nancy');
  assert.equal(data.mpRefunds['manual:transferencia'].doneNote, 'Transferido al CBU el 17/12');
  assert.equal(data.mpRefundOpen, false);
  await assert.rejects(markRefundDone('r1', { key: 'manual:debito', note: 'x' }, admin, { db }), /no tiene ese reintegro/);
});

test('listRefunds: filtra por estado, local y fechas; devuelto de hace 8 días → reconcileByHand', async () => {
  const day = (s) => new Date(`${s}T12:00:00-03:00`);
  const db = await seed({
    a: ret({ number: 'BL-R-1', confirmedAt: day('2026-12-15'), mpRefunds: {
      555: mpEntry(),
      'manual:transferencia': { amount: 2000, status: 'a_mano', reason: 'La compra no es del POS' },
    } }),
    b: ret({ number: 'PA-R-2', localId: 'PA', confirmedAt: day('2026-12-07'), mpRefunds: {
      777: mpEntry({ key: 'debito:', status: 'devuelto', refundId: 'r-9', refundedAt: '2026-12-08T15:00:00.000Z', approvedBy: 'María', odooPaymentId: 44 }),
    } }),
    // Cerrada: solo aparece si el rango de fechas la incluye.
    c: ret({ number: 'BL-R-3', confirmedAt: day('2026-12-10'), mpRefundOpen: false, mpRefunds: {
      888: mpEntry({ status: 'conciliado', refundId: 'r-3', refundedAt: '2026-12-10T16:00:00.000Z' }),
    } }),
    // En error: nunca aparece.
    d: ret({ number: 'BL-R-4', status: 'error' }),
  });
  const deps = { db, methodsById, now: NOW };

  const all = await listRefunds({}, deps);
  assert.deepEqual(all.map((r) => `${r.number}/${r.key}`).sort(), ['BL-R-1/555', 'BL-R-1/manual:transferencia', 'PA-R-2/777']);
  const a555 = all.find((r) => r.key === '555');
  assert.equal(a555.orderId, 'a');
  assert.equal(a555.paymentId, '555');
  assert.equal(a555.methodLabel, 'Tarjeta crédito · 3 cuotas');
  assert.equal(a555.purchaseNumber, 'BL-0001');
  assert.equal(a555.amount, 15000);
  assert.equal(a555.status, 'por_aprobar');
  assert.deepEqual(a555.customer, { name: 'Ana Pérez', docNumber: '30123456', phone: '1155550000' });
  assert.equal(a555.date, day('2026-12-15').toISOString());
  assert.equal(a555.reconcileByHand, false);
  const manual = all.find((r) => r.key === 'manual:transferencia');
  assert.equal(manual.methodLabel, 'Transferencia');
  assert.equal(manual.paymentId, null);
  assert.equal(manual.reason, 'La compra no es del POS');
  const b777 = all.find((r) => r.key === '777');
  assert.equal(b777.reconcileByHand, true, 'devuelto hace 8 días');
  assert.equal(b777.refundId, 'r-9');
  assert.equal(b777.odooPaymentId, 44);
  assert.equal(b777.approvedBy, 'María');
  assert.equal(b777.methodLabel, 'Tarjeta débito');

  assert.deepEqual((await listRefunds({ status: 'a_mano' }, deps)).map((r) => r.key), ['manual:transferencia']);
  assert.deepEqual((await listRefunds({ status: 'por_aprobar,a_mano' }, deps)).map((r) => r.key).sort(), ['555', 'manual:transferencia']);
  assert.deepEqual((await listRefunds({ localId: 'PA' }, deps)).map((r) => r.key), ['777']);
  const ranged = await listRefunds({ from: '2026-12-09', to: '2026-12-15' }, deps);
  assert.deepEqual(ranged.map((r) => `${r.number}/${r.key}`).sort(), ['BL-R-1/555', 'BL-R-1/manual:transferencia', 'BL-R-3/888']);
  assert.deepEqual((await listRefunds({ from: '2026-12-01', to: '2026-12-09' }, deps)).map((r) => r.number).sort(), ['PA-R-2']);
  await assert.rejects(listRefunds({ status: 'raro' }, deps), /Estado inválido/);
  await assert.rejects(listRefunds({ from: '15/12' }, deps), /fecha/);
});

test('approveRefund: Mercado Pago no responde al consultar el pago → vuelve a por_aprobar sin devolver', async () => {
  const db = await seed({ r1: ret() });
  const mp = fakeMp();
  mp.getPayment = async () => { throw Object.assign(new Error('fetch failed'), { name: 'TypeError' }); };
  await assert.rejects(approveRefund('r1', { paymentId: '555' }, admin, { db, mp }), { message: 'No pudimos consultar Mercado Pago' });
  assert.equal(mp.calls.length, 0, 'no llama a refundPayment');
  const e = (await readOrder(db, 'r1')).mpRefunds['555'];
  assert.equal(e.status, 'por_aprobar');
  assert.equal(e.approvedBy, undefined);
});

test('approveRefund: monto 0, negativo o no numérico → a_mano "Monto inválido" sin llamar a Mercado Pago', async () => {
  for (const amount of [0, -100, 'abc', null]) {
    const db = await seed({ r1: ret({ mpRefunds: { 555: mpEntry({ amount }) } }) });
    const mp = fakeMp();
    const payRefundInOdoo = odooOk();
    await approveRefund('r1', { paymentId: '555' }, admin, { db, mp, payRefundInOdoo });
    assert.deepEqual(mp.calls, [], String(amount));
    const e = (await readOrder(db, 'r1')).mpRefunds['555'];
    assert.equal(e.status, 'a_mano', String(amount));
    assert.equal(e.reason, 'Monto inválido');
    assert.equal(payRefundInOdoo.calls.length, 0);
  }
});

test('approveRefund: el reembolso queda ligado a la devolución; si Mercado Pago devuelve uno ya de otra devolución → a_mano', async () => {
  const db = await seed({ r1: ret(), r2: ret({ number: 'BL-R-0002' }) });
  const payRefundInOdoo = odooOk();
  await approveRefund('r1', { paymentId: '555' }, admin, { db, mp: fakeMp(), payRefundInOdoo });
  const link = (await db.collection('pos_mp_refund_links').doc('r-77').get()).data();
  assert.equal(link.orderId, 'r1');
  assert.equal(link.paymentId, '555');
  // r2 recibe el mismo reembolso r-77 (no debería pasar con claves distintas, pero no se cuenta dos veces).
  await approveRefund('r2', { paymentId: '555' }, admin, { db, mp: fakeMp(), payRefundInOdoo });
  const e2 = (await readOrder(db, 'r2')).mpRefunds['555'];
  assert.equal(e2.status, 'a_mano');
  assert.equal(e2.reason, 'El reembolso de Mercado Pago ya es de otra devolución');
  assert.deepEqual(payRefundInOdoo.calls, [['BL-R-0001', '555', 'devuelto']], 'Odoo se paga una sola vez');
});
