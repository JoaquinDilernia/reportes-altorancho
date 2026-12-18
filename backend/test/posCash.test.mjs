// test/posCash.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeCashSummary, paymentsOf, buildPosCashMovement, appendMovementOnce, cleanBoxAmounts, carryOverOf, lateMovementError } from '../posCash.mjs';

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

const cashSale = (amount, invoiceMode) => ({ status: 'confirmado', invoiceMode, payments: [{ methodId: 'efectivo' }], totals: { total: amount, collect: amount } });

test('computeCashSummary: cada caja con su fondo, lo esperado, lo contado, la diferencia, lo que se manda y lo que queda', () => {
  const s = computeCashSummary([cashSale(1000, 'fiscal'), cashSale(500, 'internal')], {
    openingCash: 300, openingByBox: { fiscal: 200, internal: 100 },
    countedCash: 1780, countedByBox: { fiscal: 1150, internal: 630 }, sentByBox: { fiscal: 1000, internal: 600 },
    movements: [{ id: 'g', type: 'gasto', amount: 50, box: 'fiscal' }],
  });
  assert.deepEqual(s.byBox, {
    fiscal: { opening: 200, expected: 1150, counted: 1150, difference: 0, sent: 1000, remaining: 150 },
    internal: { opening: 100, expected: 600, counted: 630, difference: 30, sent: 600, remaining: 30 },
  });
  assert.equal(s.difference, 30);
});

test('computeCashSummary: caja abierta o vieja (un solo fondo y un solo conteo) → fondo en la caja con factura, sin conteo por caja', () => {
  const s = computeCashSummary([cashSale(100, 'internal')], { openingCash: 50, movements: [] });
  assert.deepEqual(s.byBox.fiscal, { opening: 50, expected: 50, counted: null, difference: null, sent: null, remaining: null });
  assert.deepEqual(s.byBox.internal, { opening: 0, expected: 100, counted: null, difference: null, sent: null, remaining: null });
});

test('cleanBoxAmounts: un monto por caja, no negativo; lo enviado no puede superar lo contado', () => {
  assert.deepEqual(cleanBoxAmounts({ fiscal: 1000, internal: '0' }, 'Contado'), { fiscal: 1000, internal: 0 });
  assert.throws(() => cleanBoxAmounts({ fiscal: 10 }, 'Contado'), /Contado.*caja sin factura/);
  assert.throws(() => cleanBoxAmounts({ fiscal: -1, internal: 0 }, 'Contado'), /Contado.*caja con factura/);
  assert.throws(() => cleanBoxAmounts({ fiscal: 20, internal: 0 }, 'Enviado', { fiscal: 10, internal: 0 }), /más de lo que contaste en la caja con factura/);
});

test('carryOverOf: el fondo de cada caja es lo que quedó en el último cierre (contado − enviado)', () => {
  assert.deepEqual(carryOverOf({ status: 'cerrada', countedByBox: { fiscal: 1150, internal: 630 }, sentByBox: { fiscal: 1000, internal: 600 } }), { fiscal: 150, internal: 30 });
  // Cierre viejo (un solo conteo) o sin cierre: no hay fondo automático.
  assert.equal(carryOverOf({ status: 'cerrada', countedCash: 500 }), null);
  assert.equal(carryOverOf(null), null);
});

test('computeCashSummary: el reintegro en efectivo sale de la caja registrada (según la compra)', () => {
  const d = { status: 'confirmado', invoiceMode: 'none', payments: [], refund: { cashBack: [{ methodId: 'efectivo', amount: 30 }] }, odooRefund: { box: 'internal' } };
  const s = computeCashSummary([d], { openingCash: 0 });
  assert.equal(s.boxes.internal, -30);
  assert.equal(s.boxes.fiscal, 0);
});

test('lateMovementError: a una caja aprobada (o aprobándose) ya no se le agregan movimientos', () => {
  assert.equal(lateMovementError({ status: 'abierta' }), null);
  assert.equal(lateMovementError({ status: 'cerrada' }), null);
  assert.match(lateMovementError({ status: 'cerrada', approval: { status: 'aprobada' } }), /ya se aprobó/);
  assert.match(lateMovementError({ status: 'cerrada', approval: { status: 'aprobando' } }), /ya se aprobó/);
  assert.equal(lateMovementError({ status: 'cerrada', approval: { status: 'error' } }), null);
});

// Decisión 18/12/2026: los dólares van a una caja aparte que no se cuenta ni
// se cierra: no se tocan y se mandan siempre completos a administración.
test('computeCashSummary: caja en dólares aparte (ventas con y sin factura + ingresos en dólares); el vuelto resta de los pesos; anuladas no suman', () => {
  const usdOrder = (usd, change, total, over = {}) => order([{ methodId: 'efectivo_usd', detailId: null, amount: total, usd, change, rate: 1665 }], total, over);
  const orders = [
    usdOrder(40, 16600, 50000, { invoiceMode: 'fiscal' }),
    usdOrder(20, 0, 33300, { invoiceMode: 'internal' }),
    usdOrder(99, 0, 1, { invoiceMode: 'internal', status: 'anulado', odooOrderId: 7 }),
  ];
  const movements = [
    { id: 'u1', type: 'ingreso_usd', usdAmount: 100, rate: 1100, amount: 110000 },
    { id: 'u2', type: 'ingreso_usd', usdAmount: 5, rate: 1100, amount: 5500, voidedAt: new Date() },
  ];
  const s = computeCashSummary(orders, { openingCash: 0, movements });
  assert.deepEqual(s.usdBox, { fromSales: { fiscal: 40, internal: 20 }, movements: 100, total: 160 });
  assert.equal(s.usdByBox, undefined);
  assert.equal(s.byBox.fiscal.expected, -16600);
  assert.equal(s.byBox.internal.expected, 0);
  assert.equal(s.expectedCash, -16600);
});

test('computeCashSummary: venta mixta Efectivo USD + crédito → los dólares aparte y la caja de pesos no cambia', () => {
  const mixed = order([
    { methodId: 'efectivo_usd', detailId: null, amount: 30000, usd: 18.02, change: 0, rate: 1665 },
    { methodId: 'credito', detailId: '3', amount: 20000 },
  ], 50000, { invoiceMode: 'fiscal' });
  const s = computeCashSummary([mixed], { openingCash: 0, movements: [] });
  assert.deepEqual(s.usdBox, { fromSales: { fiscal: 18.02, internal: 0 }, movements: 0, total: 18.02 });
  assert.equal(s.byBox.fiscal.expected, 0);
  assert.equal(s.byBox.internal.expected, 0);
  assert.equal(s.expectedCash, 0);
  assert.equal(s.byMethod.credito, 20000);
});
