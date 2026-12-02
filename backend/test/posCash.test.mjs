// test/posCash.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeCashSummary, paymentsOf, buildPosCashMovement, appendMovementOnce } from '../posCash.mjs';

const order = (payments, total, over = {}) => ({ status: 'confirmado', payments, totals: { total }, ...over });

test('paymentsOf: con un solo medio, todo el total va a ese medio', () => {
  assert.deepEqual(paymentsOf(order([{ methodId: 'efectivo', detailId: null, amount: null }], 8500)), [{ methodId: 'efectivo', detailId: null, amount: 8500 }]);
});

test('computeCashSummary: por medio y por detalle, pago dividido, anuladas aparte', () => {
  const orders = [
    order([{ methodId: 'efectivo', amount: null }], 8500),
    order([{ methodId: 'transferencia', amount: 3000 }, { methodId: 'credito', detailId: '6', amount: 7000 }], 10000),
    order([{ methodId: 'efectivo', amount: null }], 999, { status: 'anulado', odooOrderId: 1 }),
    order([{ methodId: 'efectivo', amount: null }], 5, { status: 'pendiente' }),
  ];
  const s = computeCashSummary(orders, { openingCash: 20000, movements: [] });
  assert.equal(s.sales, 2);
  assert.equal(s.annulled, 1);
  assert.deepEqual(s.byMethod, { efectivo: 8500, transferencia: 3000, credito: 7000 });
  assert.deepEqual(s.byDetail, { 'credito:6': 7000 });
  assert.equal(s.total, 18500);
  assert.equal(s.expectedCash, 28500);
});

test('computeCashSummary: gastos y retiros restan del efectivo; USD aparte; anulados no cuentan', () => {
  const movements = [
    { type: 'gasto', amount: 1500 }, { type: 'retiro', amount: 10000 },
    { type: 'gasto', amount: 999, voidedAt: new Date() },
    { type: 'ingreso_usd', usdAmount: 100, rate: 1200, amount: 120000 },
  ];
  const s = computeCashSummary([], { openingCash: 20000, countedCash: 8000, movements });
  assert.equal(s.expenses, 1500);
  assert.equal(s.withdrawals, 10000);
  assert.deepEqual(s.usd, { amount: 100, pesos: 120000 });
  assert.equal(s.expectedCash, 8500);
  assert.equal(s.difference, -500);
});

test('buildPosCashMovement: gasto pide concepto; USD pide monto y cotización', () => {
  const meta = { user: 'Caja', now: new Date(0), id: 'm1' };
  assert.throws(() => buildPosCashMovement({ type: 'gasto', amount: 100 }, meta), /concepto/);
  const usd = buildPosCashMovement({ type: 'ingreso_usd', usdAmount: 50, rate: 1100, concept: 'Pago LL-0003' }, meta);
  assert.equal(usd.amount, 55000);
  assert.throws(() => buildPosCashMovement({ type: 'ingreso_usd', usdAmount: 50 }, meta), /cotización/);
});

test('computeCashSummary: cambio cobra solo el neto; reintegro en efectivo resta; saldos aparte', () => {
  const orders = [
    order([{ methodId: 'efectivo', amount: null }], 30000, { kind: 'cambio', totals: { total: 30000, net: 8500, collect: 8500 } }),
    order([], 0, { kind: 'devolucion', totals: { total: 0, net: -5000, collect: 0 }, refund: { cashBack: [{ methodId: 'efectivo', amount: 2000 }, { methodId: 'transferencia', amount: 1000 }], credit: 2000 } }),
    order([{ methodId: 'saldo', amount: 3000 }, { methodId: 'credito', detailId: '6', amount: 7000 }], 10000),
  ];
  const s = computeCashSummary(orders, { openingCash: 10000, movements: [] });
  assert.deepEqual(s.byMethod, { efectivo: 8500, credito: 7000 });
  assert.deepEqual(s.refundsByMethod, { efectivo: 2000, transferencia: 1000 });
  assert.equal(s.refundsTotal, 3000);
  assert.equal(s.creditsIssued, 2000);
  assert.equal(s.creditsUsed, 3000);
  assert.equal(s.returns, 2);
  assert.equal(s.total, 15500);
  assert.equal(s.expectedCash, 16500); // 10.000 + 8.500 − 2.000
});

test('paymentsOf: devolución sin pagos no suma nada', () => {
  assert.deepEqual(paymentsOf({ payments: [], totals: { total: 0, collect: 0 } }), []);
});

test('buildPosCashMovement: movimiento entre cajas pide sentido y monto', () => {
  const ctx = { user: 'Caja', now: new Date(0), id: 'm1' };
  const m = buildPosCashMovement({ type: 'traspaso', direction: 'a_interna', amount: '1000' }, ctx);
  assert.equal(m.direction, 'a_interna');
  assert.equal(m.amount, 1000);
  assert.equal(m.concept, 'De caja con factura a caja sin factura');
  assert.equal(buildPosCashMovement({ type: 'traspaso', direction: 'a_fiscal', amount: 5 }, ctx).concept, 'De caja sin factura a caja con factura');
  assert.throws(() => buildPosCashMovement({ type: 'traspaso', amount: 5 }, ctx), /Elegí entre qué cajas/);
});

test('computeCashSummary: efectivo por caja (con / sin factura) y movimientos entre cajas; el total no cambia', () => {
  const orders = [
    order([{ methodId: 'efectivo' }], 1000, { invoiceMode: 'fiscal' }),
    order([{ methodId: 'efectivo' }], 400, { invoiceMode: 'internal' }),
    order([{ methodId: 'debito' }], 700, { invoiceMode: 'fiscal' }),
  ];
  const movements = [
    { type: 'traspaso', direction: 'a_interna', amount: 300 },
    { type: 'traspaso', direction: 'a_fiscal', amount: 50 },
    { type: 'traspaso', direction: 'a_interna', amount: 999, voidedAt: new Date() },
  ];
  const s = computeCashSummary(orders, { openingCash: 0, movements });
  assert.deepEqual(s.boxes, { fiscal: 750, internal: 650, toInternal: 300, toFiscal: 50, unassigned: 0 });
  assert.equal(s.expectedCash, 1400);
});

test('buildPosCashMovement: gasto y retiro piden de qué caja sale', () => {
  const meta = { user: 'Caja', now: new Date(0), id: 'm1' };
  assert.throws(() => buildPosCashMovement({ type: 'gasto', concept: 'Librería', amount: 100 }, meta), /Elegí de qué caja sale la plata/);
  assert.throws(() => buildPosCashMovement({ type: 'retiro', amount: 100, box: 'otra' }, meta), /Elegí de qué caja sale la plata/);
  assert.equal(buildPosCashMovement({ type: 'retiro', amount: 100, box: 'internal' }, meta).box, 'internal');
  assert.equal(buildPosCashMovement({ type: 'gasto', concept: 'Librería', amount: 100, box: 'fiscal' }, meta).box, 'fiscal');
  assert.equal(buildPosCashMovement({ type: 'traspaso', direction: 'a_interna', amount: 100 }, meta).box, undefined);
  assert.equal(buildPosCashMovement({ type: 'ingreso_usd', usdAmount: 1, rate: 1000 }, meta).box, undefined);
});

test('computeCashSummary: gastos y retiros restan de su caja', () => {
  const orders = [
    order([{ methodId: 'efectivo' }], 1000, { invoiceMode: 'fiscal' }),
    order([{ methodId: 'efectivo' }], 500, { invoiceMode: 'internal' }),
  ];
  const movements = [{ type: 'gasto', amount: 100, box: 'fiscal' }, { type: 'retiro', amount: 300, box: 'internal' }];
  const s = computeCashSummary(orders, { openingCash: 200, movements });
  assert.equal(s.boxes.fiscal, 900);
  assert.equal(s.boxes.internal, 200);
  assert.equal(s.boxes.unassigned, 0);
  assert.equal(s.expectedCash, 1300);
});

test('computeCashSummary: movimientos viejos sin caja van a unassigned', () => {
  const orders = [order([{ methodId: 'efectivo' }], 1000, { invoiceMode: 'fiscal' })];
  const s = computeCashSummary(orders, { openingCash: 0, movements: [{ type: 'gasto', amount: 50 }] });
  assert.equal(s.boxes.unassigned, 50);
  assert.equal(s.boxes.fiscal, 1000);
  assert.equal(s.boxes.internal, 0);
  assert.equal(s.expectedCash, 950);
});

test('appendMovementOnce: agrega el movimiento automático una sola vez (un reintento no lo duplica)', () => {
  const m = { id: 'cambio-o9', type: 'traspaso', direction: 'a_fiscal', amount: 80 };
  const once = appendMovementOnce([{ id: 'x', type: 'gasto', amount: 5 }], m);
  assert.deepEqual(once.map((x) => x.id), ['x', 'cambio-o9']);
  assert.equal(appendMovementOnce(once, m), null);
});

const CATS = [{ id: 'libreria', label: 'Librería', accountCode: '5.3.1.01.120' }, { id: 'otro', label: 'Otro', accountCode: null }];

test('buildPosCashMovement: con lista de gastos, el tipo es obligatorio y el detalle opcional', () => {
  const meta = { user: 'Caja', now: new Date(0), id: 'm1', expenseCategories: CATS };
  assert.throws(() => buildPosCashMovement({ type: 'gasto', amount: 100, box: 'internal' }, meta), /tipo de gasto/);
  assert.throws(() => buildPosCashMovement({ type: 'gasto', amount: 100, box: 'internal', category: 'comida' }, meta), /tipo de gasto/);
  const m = buildPosCashMovement({ type: 'gasto', amount: 100, box: 'internal', category: 'libreria' }, meta);
  assert.equal(m.category, 'libreria');
  assert.equal(m.concept, 'Librería');
  assert.equal(buildPosCashMovement({ type: 'gasto', amount: 100, box: 'internal', category: 'otro', concept: 'Comida' }, meta).concept, 'Comida');
  // Retiro: no lleva tipo.
  assert.equal(buildPosCashMovement({ type: 'retiro', amount: 100, box: 'fiscal' }, meta).category, undefined);
});
