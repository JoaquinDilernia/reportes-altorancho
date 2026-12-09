// Artículo varios (ARTVARIOS) en el POS: descripción y precio con IVA a mano,
// siempre "se lo lleva ahora" desde el stock del local, sin reservar stock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  VARIOS_SKU, isCustomLine, isVariosInput, buildVariosLine, buildLine, editLine, reservationDeltas, validateLine, repriceLines,
} from '../posLines.mjs';
import { computeTotals, netOfIva, round2 } from '../posPricing.mjs';
import { buildOdooOrderLines, planOdooOrders, findVariosProductId } from '../posOdoo.mjs';
import { DEFAULT_LOCALES, DEFAULT_SETTINGS } from '../posConfig.mjs';

const ctx = { localId: 'LL', localeIds: ['LL', 'BL', 'AL'] };
const input = { kind: 'varios', description: '  Estrellas vacías ', price: 12100, qty: 2 };
const PRODUCT_ID = 56863;
const product = { productId: 10, sku: 'QUE001', name: 'Cajonera Queens', fullPrice: 1210, promoPrice: null, costPrice: 500 };

test('isVariosInput: solo con kind "varios"', () => {
  assert.equal(isVariosInput(input), true);
  assert.equal(isVariosInput({ productId: 10 }), false);
  assert.equal(isVariosInput(null), false);
});

test('buildVariosLine: descripción y precio a mano, stock del local, se lo lleva ahora', () => {
  const line = buildVariosLine(input, PRODUCT_ID, [{ lineId: 'L1' }], ctx);
  assert.equal(line.lineId, 'L2');
  assert.equal(line.productId, PRODUCT_ID);
  assert.equal(line.sku, VARIOS_SKU);
  assert.equal(line.name, 'Estrellas vacías');
  assert.equal(line.custom, true);
  assert.equal(line.qty, 2);
  assert.equal(line.basePrice, 12100);
  assert.equal(line.fullPrice, 12100);
  assert.equal(line.promoPrice, null);
  assert.equal(line.origin, 'stock');
  assert.equal(line.delivery, 'ahora');
  assert.equal(line.pickupLocalId, null);
  assert.equal(line.toManufacture, false);
  assert.equal(line.status, 'activo');
  assert.ok(isCustomLine(line));
});

test('buildVariosLine: ignora origen, entrega y fabricación que mande el cliente', () => {
  const line = buildVariosLine({ ...input, origin: 'rolon', delivery: 'envio', toManufacture: true, pickupLocalId: 'AL' }, PRODUCT_ID, [], ctx);
  assert.equal(line.origin, 'stock');
  assert.equal(line.delivery, 'ahora');
  assert.equal(line.toManufacture, false);
  assert.equal(line.pickupLocalId, null);
});

test('buildVariosLine: precio redondeado a 2 decimales y cantidad por defecto 1', () => {
  const line = buildVariosLine({ kind: 'varios', description: 'Algo', price: 1000.456 }, PRODUCT_ID, [], ctx);
  assert.equal(line.basePrice, 1000.46);
  assert.equal(line.qty, 1);
});

test('buildVariosLine: valida descripción, precio y cantidad', () => {
  assert.throws(() => buildVariosLine({ ...input, description: '   ' }, PRODUCT_ID, [], ctx), /Escribí qué es/);
  assert.throws(() => buildVariosLine({ ...input, description: undefined }, PRODUCT_ID, [], ctx), /Escribí qué es/);
  assert.throws(() => buildVariosLine({ ...input, description: 'x'.repeat(121) }, PRODUCT_ID, [], ctx), /muy larga/);
  assert.throws(() => buildVariosLine({ ...input, price: 0 }, PRODUCT_ID, [], ctx), /precio/);
  assert.throws(() => buildVariosLine({ ...input, price: -5 }, PRODUCT_ID, [], ctx), /precio/);
  assert.throws(() => buildVariosLine({ ...input, price: '100' }, PRODUCT_ID, [], ctx), /precio/);
  assert.throws(() => buildVariosLine({ ...input, price: Number.NaN }, PRODUCT_ID, [], ctx), /precio/);
  assert.throws(() => buildVariosLine({ ...input, price: Infinity }, PRODUCT_ID, [], ctx), /precio/);
  assert.throws(() => buildVariosLine({ ...input, price: 0.001 }, PRODUCT_ID, [], ctx), /precio/);
  assert.throws(() => buildVariosLine({ ...input, qty: 0 }, PRODUCT_ID, [], ctx), /cantidad/);
  assert.throws(() => buildVariosLine({ ...input, qty: 1.5 }, PRODUCT_ID, [], ctx), /cantidad/);
  assert.throws(() => buildVariosLine({ ...input, qty: '2' }, PRODUCT_ID, [], ctx), /cantidad/);
  assert.throws(() => buildVariosLine(input, null, [], ctx), /ARTVARIOS/);
});

test('buildLine: un producto común no acepta precio del cliente', () => {
  const line = buildLine(product, { qty: 1, basePrice: 1, fullPrice: 1, custom: true, name: 'X' }, [], ctx);
  assert.equal(line.basePrice, 1210);
  assert.equal(line.fullPrice, 1210);
  assert.equal(line.name, 'Cajonera Queens');
  assert.equal(line.custom, undefined);
});

test('buildLine: el producto ARTVARIOS no entra como producto común', () => {
  assert.throws(() => buildLine({ ...product, sku: 'ARTVARIOS' }, { qty: 1 }, [], ctx), /Artículo varios/);
});

test('validateLine: una línea de Artículo varios solo sale del stock y se lleva ahora', () => {
  const line = buildVariosLine(input, PRODUCT_ID, [], ctx);
  assert.deepEqual(validateLine(line, ctx), []);
  assert.match(validateLine({ ...line, origin: 'exhibicion' }, ctx).join(), /se lo lleva ahora/i);
  assert.match(validateLine({ ...line, delivery: 'envio' }, ctx).join(), /se lo lleva ahora/i);
  assert.match(validateLine({ ...line, toManufacture: true }, ctx).join(), /fabricar/i);
});

test('editLine: Artículo varios cambia cantidad, descripción y precio; no origen ni entrega', () => {
  const line = buildVariosLine(input, PRODUCT_ID, [], ctx);
  const edited = editLine(line, { qty: 3, description: ' Estrellas grandes ', price: 15000.555 }, ctx);
  assert.equal(edited.qty, 3);
  assert.equal(edited.name, 'Estrellas grandes');
  assert.equal(edited.basePrice, 15000.56);
  assert.equal(edited.fullPrice, 15000.56);
  assert.equal(edited.custom, true);
  assert.throws(() => editLine(line, { origin: 'exhibicion' }, ctx), /se lo lleva ahora/i);
  assert.throws(() => editLine(line, { delivery: 'envio' }, ctx), /se lo lleva ahora/i);
  assert.throws(() => editLine(line, { toManufacture: true }, ctx), /fabricar/i);
  assert.throws(() => editLine(line, { price: 0 }, ctx), /precio/);
  assert.throws(() => editLine(line, { description: ' ' }, ctx), /Escribí qué es/);
  // Mandar los mismos valores de siempre no es un cambio.
  assert.equal(editLine(line, { origin: 'stock', delivery: 'ahora', toManufacture: false, pickupLocalId: null, qty: 1 }, ctx).qty, 1);
});

test('editLine: un producto común ignora precio y descripción del cliente', () => {
  const line = buildLine(product, { qty: 1 }, [], ctx);
  const edited = editLine(line, { qty: 2, price: 1, basePrice: 1, description: 'X', name: 'X' }, ctx);
  assert.equal(edited.qty, 2);
  assert.equal(edited.basePrice, 1210);
  assert.equal(edited.name, 'Cajonera Queens');
});

test('reservationDeltas: Artículo varios no reserva stock', () => {
  const locate = () => 397;
  const line = buildVariosLine(input, PRODUCT_ID, [], ctx);
  const common = buildLine(product, { qty: 1 }, [line], ctx);
  const deltas = reservationDeltas(null, { status: 'carrito', lines: [line, common] }, locate);
  assert.deepEqual([...deltas], [['10__397', 1]]);
  assert.equal(reservationDeltas({ status: 'carrito', lines: [line] }, { status: 'descartado', lines: [line] }, locate).size, 0);
});

test('repriceLines: cambiar la lista no pisa el precio escrito a mano', () => {
  const varios = buildVariosLine(input, PRODUCT_ID, [], ctx);
  const common = buildLine(product, { qty: 1 }, [varios], ctx);
  const removed = { ...common, lineId: 'L9', productId: 99, status: 'eliminado' };
  const products = new Map([[10, product]]);
  for (const priceList of ['normal', 'decoradora', 'directorio']) {
    const [v, c, r] = repriceLines([varios, common, removed], products, { priceList, decoradoraDiscountPct: 5 });
    assert.equal(v.basePrice, 12100, priceList);
    assert.equal(v, varios);
    assert.equal(r, removed);
    assert.equal(c.basePrice, { normal: 1210, decoradora: 1149.5, directorio: 500 }[priceList]);
  }
  assert.throws(() => repriceLines([common], new Map(), { priceList: 'normal' }), /QUE001: no se encontró el precio/);
});

test('computeTotals: el descuento del medio de pago se aplica igual a Artículo varios', () => {
  const methodsById = new Map([['efectivo', { id: 'efectivo', discountPct: 15 }]]);
  const line = buildVariosLine({ kind: 'varios', description: 'Algo', price: 10000, qty: 1 }, PRODUCT_ID, [], ctx);
  const t = computeTotals({ lines: [line], payments: [{ methodId: 'efectivo' }], methodsById, extraDiscount: null, shippingAmount: 0 });
  assert.equal(t.products, 10000);
  assert.equal(t.lineDiscountPct, 15);
  assert.equal(t.total, 8500);
});

test('buildOdooOrderLines: ARTVARIOS con la descripción como nombre, precio neto y descuento común', () => {
  const varios = buildVariosLine(input, PRODUCT_ID, [], ctx);
  const common = buildLine(product, { qty: 1 }, [varios], ctx);
  const [v, c] = buildOdooOrderLines([varios, common], { lineDiscountPct: 15 }, null);
  assert.deepEqual(v, {
    productId: PRODUCT_ID, qty: 2, unitPrice: round2(netOfIva(12100)), discountPct: 15, name: '[ARTVARIOS] Estrellas vacías',
  });
  assert.equal(v.unitPrice, 10000);
  assert.equal(c.name, undefined);
  // Venta interna: precio con IVA y sin impuestos, también con nombre.
  const [vi] = buildOdooOrderLines([varios], { lineDiscountPct: 0 }, null, { internal: true });
  assert.equal(vi.unitPrice, 12100);
  assert.deepEqual(vi.taxIds, []);
  assert.equal(vi.name, '[ARTVARIOS] Estrellas vacías');
});

test('planOdooOrders: Artículo varios va en el pedido del local', () => {
  const varios = buildVariosLine(input, PRODUCT_ID, [], ctx);
  const groups = planOdooOrders({ lines: [varios], totals: { lineDiscountPct: 0, shipping: 0 }, locale: DEFAULT_LOCALES[0], settings: DEFAULT_SETTINGS });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].group, 'local');
  assert.equal(groups[0].odooLines[0].name, '[ARTVARIOS] Estrellas vacías');
});

test('findVariosProductId: busca ARTVARIOS por SKU y lo guarda en caché', async () => {
  const calls = [];
  const find = async (sku) => { calls.push(sku); return PRODUCT_ID; };
  const cache = new Map();
  assert.equal(await findVariosProductId(find, cache), PRODUCT_ID);
  assert.equal(await findVariosProductId(find, cache), PRODUCT_ID);
  assert.deepEqual(calls, ['ARTVARIOS']);
});

test('findVariosProductId: si no está en Odoo, avisa y no guarda', async () => {
  const cache = new Map();
  await assert.rejects(findVariosProductId(async () => null, cache), /ARTVARIOS/);
  assert.equal(cache.size, 0);
});
