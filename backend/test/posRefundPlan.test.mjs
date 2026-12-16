import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  purchaseRefundables, refundCaps, validateRefundMethods, planRefunds, PURCHASE_REFUNDS, mpRefundsEnabled,
} from '../posRefundPlan.mjs';
import { DEFAULT_PAYMENT_METHODS, withMethodDefaults } from '../posConfig.mjs';
import { SALDO_METHOD } from '../posCredits.mjs';

const methodsById = new Map([
  ...DEFAULT_PAYMENT_METHODS.map((m) => [m.id, withMethodDefaults(m)]),
  [SALDO_METHOD.id, SALDO_METHOD],
]);
const purchase = (id, payments, total, extra = {}) => ({
  id, number: `BL-${id}`, source: 'app', payments, totals: { collect: total, total }, mp: {}, ...extra,
});
const line = (purchaseId, qty, unitValue, source = 'app') => ({ source, purchaseId, qty, unitValue });
const byId = (...ps) => new Map(ps.map((p) => [p.id, p]));

test('PURCHASE_REFUNDS: colección del índice de lo reintegrado por compra', () => {
  assert.equal(PURCHASE_REFUNDS, 'pos_purchase_refunds');
});

test('purchaseRefundables: transferencia verificada con paymentId, tarjeta pendiente sin paymentId, efectivo; resta lo ya reintegrado', () => {
  const p = purchase('p1', [
    { methodId: 'transferencia', amount: 5000 },
    { methodId: 'credito', detailId: 'c1', amount: 3000 },
    { methodId: 'efectivo', amount: 2000 },
    { methodId: 'saldo', amount: 1000 },
  ], 11000, {
    mp: {
      'transferencia:#1': { status: 'verificado', paymentId: 900, amount: 5000 },
      'credito:c1': { status: 'pendiente', paymentId: null, amount: 3000 },
    },
  });
  const r = purchaseRefundables(p, methodsById, { 'transferencia:#1': 1500, 'efectivo:': 500 });
  assert.deepEqual(r, [
    { purchaseId: 'p1', purchaseNumber: 'BL-p1', key: 'transferencia:#1', methodId: 'transferencia', amount: 5000, available: 3500, paymentId: '900' },
    { purchaseId: 'p1', purchaseNumber: 'BL-p1', key: 'credito:c1', methodId: 'credito', amount: 3000, available: 3000, paymentId: null },
    { purchaseId: 'p1', purchaseNumber: 'BL-p1', key: 'efectivo:', methodId: 'efectivo', amount: 2000, available: 1500, paymentId: null },
  ]);
});

test('purchaseRefundables: pago único sin monto toma el total; conciliado da paymentId; devuelto no', () => {
  const p = purchase('p2', [{ methodId: 'debito', amount: null }], 7000, {
    mp: { 'debito:': { status: 'conciliado', paymentId: '77', amount: 7000 } },
  });
  assert.deepEqual(purchaseRefundables(p, methodsById).map((x) => [x.key, x.amount, x.available, x.paymentId]), [['debito:', 7000, 7000, '77']]);
  const q = purchase('p3', [{ methodId: 'debito', amount: null }], 7000, {
    mp: { 'debito:': { status: 'devuelto', paymentId: '78', amount: 7000 } },
  });
  assert.equal(purchaseRefundables(q, methodsById)[0].paymentId, null);
});

test('purchaseRefundables: cobro devuelto a mano en Mercado Pago → available 0 y el reintegro por ese medio no pasa', () => {
  const p = purchase('p', [{ methodId: 'credito', detailId: 'c1', amount: null }], 5000, {
    mp: { 'credito:c1': { status: 'devuelto', paymentId: '42', amount: 5000 } },
  });
  const [r] = purchaseRefundables(p, methodsById);
  assert.equal(r.available, 0);
  assert.equal(r.paymentId, null);
  const capsInfo = refundCaps([line('p', 1, 5000)], byId(p), methodsById, {});
  assert.deepEqual(capsInfo.caps, { credito: 0 });
  assert.throws(
    () => validateRefundMethods({ cashBack: [{ methodId: 'credito', amount: 5000 }] }, capsInfo, methodsById),
    { message: 'El reintegro por Tarjeta crédito puede ser hasta $ 0' },
  );
});

test('refundCaps: devolución solo de compras del POS → restricted con topes por medio; con una línea tpv → sin restricción', () => {
  const a = purchase('a', [{ methodId: 'efectivo', amount: 4000 }, { methodId: 'debito', amount: 6000 }], 10000);
  const b = purchase('b', [{ methodId: 'debito', amount: null }], 5000);
  const lines = [line('a', 1, 10000), line('b', 1, 5000)];
  const caps = refundCaps(lines, byId(a, b), methodsById, { a: { 'debito:': 1000 } });
  assert.deepEqual(caps, { restricted: true, caps: { efectivo: 4000, debito: 10000 } });
  const mixed = refundCaps([...lines, line(null, 1, 2000, 'tpv')], byId(a, b), methodsById, {});
  assert.equal(mixed.restricted, false);
});

test('validateRefundMethods: compra en efectivo 10000 + crédito 20000, reintegro efectivo 12000 → tope', () => {
  const p = purchase('p', [{ methodId: 'efectivo', amount: 10000 }, { methodId: 'credito', detailId: 'c1', amount: 20000 }], 30000);
  const capsInfo = refundCaps([line('p', 1, 30000)], byId(p), methodsById, {});
  assert.throws(
    () => validateRefundMethods({ cashBack: [{ methodId: 'efectivo', amount: 12000 }, { methodId: 'credito', amount: 18000 }], credit: 0 }, capsInfo, methodsById),
    { message: 'El reintegro por Efectivo puede ser hasta $ 10.000' },
  );
  validateRefundMethods({ cashBack: [{ methodId: 'efectivo', amount: 10000 }, { methodId: 'credito', amount: 20000 }], credit: 0 }, capsInfo, methodsById);
});

test('validateRefundMethods: medio que no está en la compra → "no se usó en la compra"; saldo a favor siempre permitido', () => {
  const p = purchase('p', [{ methodId: 'efectivo', amount: null }], 10000);
  const capsInfo = refundCaps([line('p', 1, 10000)], byId(p), methodsById, {});
  assert.throws(
    () => validateRefundMethods({ cashBack: [{ methodId: 'debito', amount: 1000 }], credit: 9000 }, capsInfo, methodsById),
    { message: 'Tarjeta débito no se usó en la compra: el reintegro va por el mismo medio con que se pagó' },
  );
  validateRefundMethods({ cashBack: [], credit: 10000 }, capsInfo, methodsById);
  validateRefundMethods({ cashBack: [{ methodId: 'efectivo', amount: 4000 }], credit: 6000 }, capsInfo, methodsById);
  // Sin restricción (hay líneas tpv): cualquier medio.
  validateRefundMethods({ cashBack: [{ methodId: 'debito', amount: 50000 }] }, { restricted: false, caps: {} }, methodsById);
});

test('planRefunds: crédito 30000 sobre una compra con su pago 900 → mpRefunds["900"] por_aprobar 30000 y refundedDelta', () => {
  const p = purchase('p', [{ methodId: 'credito', detailId: 'c1', amount: null }], 30000, {
    mp: { 'credito:c1': { status: 'verificado', paymentId: 900, amount: 30000 } },
  });
  const order = { id: 'dev1', returnLines: [line('p', 1, 30000)] };
  const r = planRefunds({ order, refund: { cashBack: [{ methodId: 'credito', amount: 30000 }], credit: 0 }, purchasesById: byId(p), methodsById, refundedByPurchase: {} });
  assert.deepEqual(r, {
    mpRefunds: { 900: { purchaseOrderId: 'p', purchaseNumber: 'BL-p', key: 'credito:c1', amount: 30000, status: 'por_aprobar' } },
    refundedDelta: { p: { 'credito:c1': 30000 } },
  });
});

test('planRefunds: dos compras con tarjeta, devuelto 1/3 y 2/3 → reparto proporcional con tope', () => {
  const a = purchase('a', [{ methodId: 'debito', amount: null }], 3000, { mp: { 'debito:': { status: 'verificado', paymentId: '1', amount: 3000 } } });
  const b = purchase('b', [{ methodId: 'debito', amount: null }], 20000, { mp: { 'debito:': { status: 'conciliado', paymentId: '2', amount: 20000 } } });
  const order = { id: 'dev', returnLines: [line('a', 1, 1000), line('b', 2, 1000)] };
  const refund = { cashBack: [{ methodId: 'debito', amount: 9000 }], credit: 0 };
  // Sin tope: 3000 / 6000.
  const free = planRefunds({ order, refund, purchasesById: byId(a, b), methodsById, refundedByPurchase: {} });
  assert.equal(free.mpRefunds['1'].amount, 3000);
  assert.equal(free.mpRefunds['2'].amount, 6000);
  // A ya tiene 1000 reintegrados: tope 2000, lo que no entra va a B.
  const capped = planRefunds({ order, refund, purchasesById: byId(a, b), methodsById, refundedByPurchase: { a: { 'debito:': 1000 } } });
  assert.equal(capped.mpRefunds['1'].amount, 2000);
  assert.equal(capped.mpRefunds['2'].amount, 7000);
  assert.deepEqual(capped.refundedDelta, { a: { 'debito:': 2000 }, b: { 'debito:': 7000 } });
});

test('planRefunds: reparto con centavos suma exacto', () => {
  const ps = ['x', 'y', 'z'].map((id, i) => purchase(id, [{ methodId: 'debito', amount: null }], 1000, { mp: { 'debito:': { status: 'verificado', paymentId: `p${i}`, amount: 1000 } } }));
  const order = { id: 'dev', returnLines: ps.map((p) => line(p.id, 1, 100)) };
  const r = planRefunds({ order, refund: { cashBack: [{ methodId: 'debito', amount: 100 }] }, purchasesById: byId(...ps), methodsById, refundedByPurchase: {} });
  const amounts = Object.values(r.mpRefunds).map((m) => m.amount);
  assert.deepEqual(amounts, [33.33, 33.34, 33.33]);
  assert.equal(Math.round(amounts.reduce((s, n) => s + n, 0) * 100), 10000);
});

test('planRefunds: compra que fue un cambio pagada 5000 por Mercado Pago, reintegro 8000 → 5000 por_aprobar + manual a_mano', () => {
  const p = purchase('p', [{ methodId: 'saldo', amount: 3000 }, { methodId: 'debito', amount: 5000 }], 8000, {
    mp: { 'debito:': { status: 'verificado', paymentId: '555', amount: 5000 } },
  });
  const order = { id: 'dev', returnLines: [line('p', 1, 8000)] };
  const r = planRefunds({ order, refund: { cashBack: [{ methodId: 'debito', amount: 8000 }] }, purchasesById: byId(p), methodsById, refundedByPurchase: {} });
  assert.deepEqual(r.mpRefunds, {
    555: { purchaseOrderId: 'p', purchaseNumber: 'BL-p', key: 'debito:', amount: 5000, status: 'por_aprobar' },
    'manual:debito': { amount: 3000, status: 'a_mano', reason: 'Sin pago de Mercado Pago para devolver' },
  });
  assert.deepEqual(r.refundedDelta, { p: { 'debito:': 5000 } });
});

test('planRefunds: cobro sin paymentId (pendiente) → a_mano y cuenta para el tope', () => {
  const p = purchase('p', [{ methodId: 'transferencia', amount: null }], 4000, { mp: { 'transferencia:#1': { status: 'pendiente', amount: 4000 } } });
  const order = { id: 'dev', returnLines: [line('p', 1, 4000)] };
  const r = planRefunds({ order, refund: { cashBack: [{ methodId: 'transferencia', amount: 4000 }] }, purchasesById: byId(p), methodsById, refundedByPurchase: {} });
  assert.deepEqual(r.mpRefunds, { 'manual:transferencia': { amount: 4000, status: 'a_mano', reason: 'Sin pago de Mercado Pago para devolver' } });
  assert.deepEqual(r.refundedDelta, { p: { 'transferencia:#1': 4000 } });
});

test('planRefunds: compra tpv con reintegro por tarjeta → manual a_mano "La compra no es del POS"', () => {
  const order = { id: 'dev', returnLines: [line(null, 1, 6000, 'tpv')] };
  const r = planRefunds({ order, refund: { cashBack: [{ methodId: 'credito', amount: 6000 }] }, purchasesById: new Map(), methodsById, refundedByPurchase: {} });
  assert.deepEqual(r, {
    mpRefunds: { 'manual:credito': { amount: 6000, status: 'a_mano', reason: 'La compra no es del POS' } },
    refundedDelta: {},
  });
});

test('planRefunds: efectivo solo suma a refundedDelta, sin mpRefunds; dos compras se reparten', () => {
  const a = purchase('a', [{ methodId: 'efectivo', amount: null }], 1000);
  const b = purchase('b', [{ methodId: 'efectivo', amount: null }, ], 3000);
  const order = { id: 'dev', returnLines: [line('a', 1, 1000), line('b', 1, 3000)] };
  const r = planRefunds({ order, refund: { cashBack: [{ methodId: 'efectivo', amount: 2000 }], credit: 2000 }, purchasesById: byId(a, b), methodsById, refundedByPurchase: {} });
  assert.deepEqual(r, { mpRefunds: {}, refundedDelta: { a: { 'efectivo:': 500 }, b: { 'efectivo:': 1500 } } });
});

test('planRefunds mixta: la parte de la línea tpv no va a la tarjeta de la compra del POS', () => {
  const a = purchase('a', [{ methodId: 'credito', detailId: 'c1', amount: null }], 30000, {
    mp: { 'credito:c1': { status: 'verificado', paymentId: '111', amount: 30000 } },
  });
  const order = { id: 'dev', returnLines: [line('a', 1, 10000), line(null, 1, 50000, 'tpv')] };
  const r = planRefunds({ order, refund: { cashBack: [{ methodId: 'credito', amount: 40000 }] }, purchasesById: byId(a), methodsById, refundedByPurchase: {} });
  assert.deepEqual(r, {
    mpRefunds: {
      111: { purchaseOrderId: 'a', purchaseNumber: 'BL-a', key: 'credito:c1', amount: 6666.67, status: 'por_aprobar' },
      'manual:credito': { amount: 33333.33, status: 'a_mano', reason: 'La compra no es del POS' },
    },
    refundedDelta: { a: { 'credito:c1': 6666.67 } },
  });
});

test('planRefunds mixta: lo que la compra del POS no puede tomar va a mano, sin pasarse a otras', () => {
  const a = purchase('a', [{ methodId: 'debito', amount: null }], 1000, { mp: { 'debito:': { status: 'verificado', paymentId: '1', amount: 1000 } } });
  const b = purchase('b', [{ methodId: 'debito', amount: null }], 9000, { mp: { 'debito:': { status: 'verificado', paymentId: '2', amount: 9000 } } });
  const order = { id: 'dev', returnLines: [line('a', 1, 2000), line('b', 1, 2000), line(null, 1, 2000, 'web')] };
  const r = planRefunds({ order, refund: { cashBack: [{ methodId: 'debito', amount: 6000 }] }, purchasesById: byId(a, b), methodsById, refundedByPurchase: {} });
  assert.equal(r.mpRefunds['1'].amount, 1000);
  assert.equal(r.mpRefunds['2'].amount, 2000);
  assert.deepEqual(r.mpRefunds['manual:debito'], {
    amount: 3000, status: 'a_mano', reason: 'La compra no es del POS · Sin pago de Mercado Pago para devolver',
  });
});

test('planRefunds mixta: el efectivo de la línea tpv no consume el tope de efectivo de la compra del POS', () => {
  const a = purchase('a', [{ methodId: 'efectivo', amount: null }], 10000);
  const order = { id: 'dev', returnLines: [line('a', 1, 10000), line(null, 1, 10000, 'tpv')] };
  const r = planRefunds({ order, refund: { cashBack: [{ methodId: 'efectivo', amount: 10000 }] }, purchasesById: byId(a), methodsById, refundedByPurchase: {} });
  assert.deepEqual(r, { mpRefunds: {}, refundedDelta: { a: { 'efectivo:': 5000 } } });
});

test('planRefunds: dos transferencias de una compra se usan en orden, con lo ya reintegrado', () => {
  const p = purchase('p', [{ methodId: 'transferencia', amount: 3000 }, { methodId: 'transferencia', amount: 2000 }], 5000, {
    mp: {
      'transferencia:#1': { status: 'verificado', paymentId: 't1', amount: 3000 },
      'transferencia:#2': { status: 'conciliado', paymentId: 't2', amount: 2000 },
    },
  });
  const order = { id: 'dev', returnLines: [line('p', 1, 5000)] };
  const r = planRefunds({ order, refund: { cashBack: [{ methodId: 'transferencia', amount: 3500 }] }, purchasesById: byId(p), methodsById, refundedByPurchase: { p: { 'transferencia:#1': 1000 } } });
  assert.deepEqual(r, {
    mpRefunds: {
      t1: { purchaseOrderId: 'p', purchaseNumber: 'BL-p', key: 'transferencia:#1', amount: 2000, status: 'por_aprobar' },
      t2: { purchaseOrderId: 'p', purchaseNumber: 'BL-p', key: 'transferencia:#2', amount: 1500, status: 'por_aprobar' },
    },
    refundedDelta: { p: { 'transferencia:#1': 2000, 'transferencia:#2': 1500 } },
  });
});

test('mpRefundsEnabled: prendido salvo MP_REFUNDS=0', (t) => {
  const prev = process.env.MP_REFUNDS;
  t.after(() => { if (prev === undefined) delete process.env.MP_REFUNDS; else process.env.MP_REFUNDS = prev; });
  delete process.env.MP_REFUNDS;
  assert.equal(mpRefundsEnabled(), true);
  process.env.MP_REFUNDS = '0';
  assert.equal(mpRefundsEnabled(), false);
  process.env.MP_REFUNDS = '1';
  assert.equal(mpRefundsEnabled(), true);
});

test('migrationPatchOf: devoluciones desde el 2026-12-01 con reintegro no efectivo pasan a a_mano', async () => {
  const { migrationPatchOf } = await import('../posRefundPlan.mjs');
  const o = (extra = {}) => ({
    status: 'confirmado', confirmedAt: new Date('2026-12-05T15:00:00Z'),
    refund: { cashBack: [{ methodId: 'efectivo', amount: 100 }, { methodId: 'tarjeta', amount: 300 }, { methodId: 'tarjeta', amount: 50 }] },
    ...extra,
  });
  assert.deepEqual(migrationPatchOf(o(), methodsById), {
    mpRefunds: { 'manual:tarjeta': { amount: 350, status: 'a_mano', reason: 'Anterior a los reintegros por Mercado Pago' } },
    mpRefundOpen: true,
  });
  assert.equal(migrationPatchOf(o({ mpRefunds: {} }), methodsById), null, 'ya tiene mpRefunds');
  assert.equal(migrationPatchOf(o({ confirmedAt: new Date('2026-11-30T20:00:00Z') }), methodsById), null, 'anterior al 1/12');
  assert.equal(migrationPatchOf(o({ status: 'borrador' }), methodsById), null);
  assert.equal(migrationPatchOf(o({ refund: { cashBack: [{ methodId: 'efectivo', amount: 100 }] } }), methodsById), null, 'solo efectivo');
});
