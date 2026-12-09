// test/posPricing.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  basePriceOf, paymentDiscountPct, principalPayment, computeTotals, netOfIva, withIva, extraDiscountAmount, round2,
  computeExchangeTotals, collectOf, listPriceOf, priceListTagError,
} from '../posPricing.mjs';

const methodsById = new Map([
  ['efectivo', { id: 'efectivo', discountPct: 15 }],
  ['transferencia', { id: 'transferencia', discountPct: 20 }],
  ['credito', { id: 'credito', discountPct: 0 }],
]);

test('basePriceOf: promo si tiene y es menor; si no, full', () => {
  assert.equal(basePriceOf({ fullPrice: 1000, promoPrice: 800 }), 800);
  assert.equal(basePriceOf({ fullPrice: 1000, promoPrice: null }), 1000);
  assert.equal(basePriceOf({ fullPrice: 1000, promoPrice: 0 }), 1000);
  assert.equal(basePriceOf({ fullPrice: 1000, promoPrice: 1200 }), 1000);
});

test('IVA: ida y vuelta con 2 decimales', () => {
  assert.equal(withIva(1000), 1210);
  assert.equal(netOfIva(1210), 1000);
});

test('paymentDiscountPct: un medio → su %, varios → el menor, ninguno → 0', () => {
  assert.equal(paymentDiscountPct([{ methodId: 'transferencia' }], methodsById), 20);
  assert.equal(paymentDiscountPct([{ methodId: 'transferencia' }, { methodId: 'credito' }], methodsById), 0);
  assert.equal(paymentDiscountPct([{ methodId: 'transferencia' }, { methodId: 'efectivo' }], methodsById), 15);
  assert.equal(paymentDiscountPct([], methodsById), 0);
  assert.throws(() => paymentDiscountPct([{ methodId: 'bitcoin' }], methodsById), /Medio de pago inválido/);
});

test('principalPayment: el de menor descuento va a Odoo', () => {
  const p = principalPayment([{ methodId: 'transferencia' }, { methodId: 'credito', detailId: '6' }], methodsById);
  assert.deepEqual(p, { methodId: 'credito', detailId: '6' });
});

test('principalPayment: a igual descuento va el de mayor costo de financiación', () => {
  const m = new Map([...methodsById, ['debito', { id: 'debito', discountPct: 0 }], ['gocuotas', { id: 'gocuotas', discountPct: 0 }]]);
  // BL-0018: efectivo + débito + crédito 3 cuotas → crédito 3 cuotas.
  assert.deepEqual(principalPayment([{ methodId: 'efectivo' }, { methodId: 'debito' }, { methodId: 'credito', detailId: '3' }], m), { methodId: 'credito', detailId: '3' });
  assert.deepEqual(principalPayment([{ methodId: 'credito', detailId: '3' }, { methodId: 'credito', detailId: '12' }], m), { methodId: 'credito', detailId: '12' });
  assert.deepEqual(principalPayment([{ methodId: 'debito' }, { methodId: 'gocuotas' }], m), { methodId: 'gocuotas', detailId: null });
  assert.deepEqual(principalPayment([{ methodId: 'gocuotas' }, { methodId: 'credito', detailId: '1' }], m), { methodId: 'credito', detailId: '1' });
});

test('computeTotals: ejemplo del spec (100.000, efectivo 15 %, extra 10 %)', () => {
  const t = computeTotals({
    lines: [{ qty: 1, basePrice: 60000 }, { qty: 2, basePrice: 20000 }, { qty: 5, basePrice: 999, status: 'eliminado' }],
    payments: [{ methodId: 'efectivo' }], methodsById,
    extraDiscount: { type: 'pct', value: 10 }, shippingAmount: 0,
  });
  assert.equal(t.products, 100000);
  assert.equal(t.paymentDiscount, 15000);
  assert.equal(t.subtotal, 85000);
  assert.equal(t.extraDiscount, 8500);
  assert.equal(t.total, 76500);
  assert.equal(t.lineDiscountPct, 23.5);
});

test('computeTotals: el envío se suma al final sin descuentos', () => {
  const t = computeTotals({
    lines: [{ qty: 1, basePrice: 10000 }], payments: [{ methodId: 'transferencia' }], methodsById,
    extraDiscount: null, shippingAmount: 5000,
  });
  assert.equal(t.subtotal, 8000);
  assert.equal(t.shipping, 5000);
  assert.equal(t.total, 13000);
  assert.equal(t.lineDiscountPct, 20);
});

test('extraDiscountAmount: monto fijo nunca supera el subtotal', () => {
  assert.equal(extraDiscountAmount({ type: 'amount', value: 5000 }, 3000), 3000);
  assert.equal(extraDiscountAmount({ type: 'amount', value: 500 }, 3000), 500);
  assert.equal(extraDiscountAmount(null, 3000), 0);
});

test('computeTotals: pedido vacío no divide por cero', () => {
  const t = computeTotals({ lines: [], payments: [], methodsById, extraDiscount: { type: 'pct', value: 10 }, shippingAmount: 0 });
  assert.equal(t.total, 0);
  assert.equal(t.lineDiscountPct, 0);
});

test('round2: redondeo half-up real (1.005 → 1.01)', () => {
  assert.equal(round2(1.005), 1.01);
});

test('computeTotals: caso desparejo — el total de la app es el que calcula Odoo (2 decimales)', () => {
  const t = computeTotals({
    lines: [{ qty: 1, basePrice: 1234567 }], payments: [{ methodId: 'efectivo' }], methodsById,
    extraDiscount: { type: 'pct', value: 33 }, shippingAmount: 0,
  });
  assert.equal(t.lineDiscountPct, 43.05);
  assert.equal(t.total, round2(1234567 * (1 - 0.4305)));
  assert.equal(round2(t.products - t.paymentDiscount - t.extraDiscount + t.shipping), t.total);
});

test('extraDiscountAmount: valida tipo y valor', () => {
  assert.throws(() => extraDiscountAmount({ type: 'pct', value: 150 }, 1000), /Descuento extra inválido/);
  assert.throws(() => extraDiscountAmount({ type: 'pct', value: -1 }, 1000), /Descuento extra inválido/);
  assert.throws(() => extraDiscountAmount({ type: 'pct', value: 0 }, 1000), /Descuento extra inválido/);
  assert.throws(() => extraDiscountAmount({ type: 'amount', value: -5 }, 1000), /Descuento extra inválido/);
  assert.throws(() => extraDiscountAmount({ type: 'amount', value: NaN }, 1000), /Descuento extra inválido/);
  assert.throws(() => extraDiscountAmount({ type: 'pct', value: NaN }, 1000), /Descuento extra inválido/);
  assert.throws(() => extraDiscountAmount({ type: 'otro', value: 5 }, 1000), /Tipo de descuento inválido/);
});

test('paymentDiscountPct: medio mal configurado lanza error', () => {
  const bad = new Map([['x', { id: 'x' }]]);
  assert.throws(() => paymentDiscountPct([{ methodId: 'x' }], bad), /Medio de pago mal configurado: x/);
});

test('computeTotals: valida el envío', () => {
  const base = { lines: [{ qty: 1, basePrice: 1000 }], payments: [], methodsById, extraDiscount: null };
  assert.throws(() => computeTotals({ ...base, shippingAmount: -1 }), /Costo de envío inválido/);
  assert.throws(() => computeTotals({ ...base, shippingAmount: NaN }), /Costo de envío inválido/);
  assert.equal(computeTotals({ ...base, shippingAmount: null }).total, 1000);
});

test('computeTotals: 2370 con 15 % + 33 % — total redondea como Odoo (1349.72, no 1349.71)', () => {
  const t = computeTotals({
    lines: [{ qty: 1, basePrice: 2370 }], payments: [{ methodId: 'efectivo' }], methodsById,
    extraDiscount: { type: 'pct', value: 33 }, shippingAmount: 0,
  });
  assert.equal(t.lineDiscountPct, 43.05);
  assert.equal(t.total, 1349.72);
  assert.equal(round2(t.products - t.paymentDiscount - t.extraDiscount + t.shipping), t.total);
});

test('computeTotals: la subida al domicilio se suma al final, sin descuentos', () => {
  const t = computeTotals({
    lines: [{ qty: 1, basePrice: 10000 }], payments: [{ methodId: 'transferencia' }], methodsById,
    extraDiscount: { type: 'pct', value: 10 }, shippingAmount: 5000, homeServiceAmount: 3000,
  });
  assert.equal(t.homeService, 3000);
  assert.equal(t.lineDiscountPct, 28);
  assert.equal(t.total, round2(10000 * 0.72 + 5000 + 3000));
  assert.equal(computeTotals({ lines: [{ qty: 1, basePrice: 1000 }], payments: [{ methodId: 'efectivo' }], methodsById }).homeService, 0);
  assert.throws(() => computeTotals({ lines: [], payments: [], methodsById, homeServiceAmount: -1 }), /Subida al domicilio inválida/);
});

const mById = new Map([
  ['efectivo', { id: 'efectivo', discountPct: 15 }],
  ['credito', { id: 'credito', discountPct: 0 }],
  ['saldo', { id: 'saldo', discountPct: 0 }],
]);
const newLine = (basePrice, qty = 1) => ({ status: 'activo', basePrice, qty });

test('computeExchangeTotals: el descuento de efectivo va solo sobre la diferencia', () => {
  const t = computeExchangeTotals({ lines: [newLine(30000)], payments: [{ methodId: 'efectivo' }], methodsById: mById, returnValue: 20000 });
  assert.equal(t.paymentDiscount, 1500); // 15 % de 10.000
  assert.equal(t.lineDiscountPct, 5); // 1.500 / 30.000
  assert.equal(t.total, 28500);
  assert.equal(t.net, 8500);
  assert.equal(t.collect, 8500);
});

test('computeExchangeTotals: lo que vuelve vale más que lo nuevo → neto negativo, sin descuento', () => {
  const t = computeExchangeTotals({ lines: [newLine(10000)], payments: [], methodsById: mById, returnValue: 25000 });
  assert.equal(t.lineDiscountPct, 0);
  assert.equal(t.total, 10000);
  assert.equal(t.net, -15000);
  assert.equal(t.collect, 0);
});

test('computeExchangeTotals: devolución sola', () => {
  const t = computeExchangeTotals({ lines: [], payments: [], methodsById: mById, returnValue: 5990 });
  assert.equal(t.products, 0);
  assert.equal(t.total, 0);
  assert.equal(t.net, -5990);
});

test('computeExchangeTotals: el envío se suma sin descuento', () => {
  const t = computeExchangeTotals({ lines: [newLine(30000)], payments: [{ methodId: 'efectivo' }], methodsById: mById, returnValue: 20000, shippingAmount: 5000 });
  assert.equal(t.total, 33500);
  assert.equal(t.net, 13500);
});

test('computeExchangeTotals: descuento extra sobre la diferencia ya descontada', () => {
  const t = computeExchangeTotals({
    lines: [newLine(30000)], payments: [{ methodId: 'efectivo' }], methodsById: mById, returnValue: 20000,
    extraDiscount: { type: 'pct', value: 10 },
  });
  // 10 % de 8.500 = 850 → % de línea 2.350 / 30.000 = 7,83 (Odoo guarda 2
  // decimales) → el total sale de ese % para coincidir con la factura.
  assert.equal(t.lineDiscountPct, 7.83);
  assert.equal(t.total, 27651);
  assert.equal(t.extraDiscount, 849);
  assert.equal(t.net, 7651);
});

test('collectOf: venta usa total; cambio usa collect', () => {
  assert.equal(collectOf({ total: 100 }), 100);
  assert.equal(collectOf({ total: 100, collect: 0 }), 0);
  assert.equal(collectOf(null), 0);
});

test('listPriceOf: normal = base, decoradora = base − %, directorio = costo', () => {
  const p = { sku: 'TPI002GR', fullPrice: 90990, promoPrice: 62990, costPrice: 39917.9 };
  assert.equal(listPriceOf(p, 'normal'), 62990);
  assert.equal(listPriceOf(p, undefined), 62990);
  assert.equal(listPriceOf(p, 'decoradora', { decoradoraDiscountPct: 5 }), 59840.5);
  assert.equal(listPriceOf(p, 'directorio'), 39917.9);
  assert.throws(() => listPriceOf({ ...p, costPrice: null }, 'directorio'), /TPI002GR no tiene costo cargado/);
  assert.throws(() => listPriceOf(p, 'mayorista'), /Lista de precios inválida/);
});

test('priceListTagError: cada lista pide su etiqueta de Odoo', () => {
  const settings = { decoradorTagId: 1, directorioTagId: 33 };
  assert.equal(priceListTagError('normal', { tagIds: [] }, settings), null);
  assert.equal(priceListTagError('decoradora', { tagIds: [1] }, settings), null);
  assert.match(priceListTagError('decoradora', { tagIds: [33] }, settings), /Decorador\/Arquitecto/);
  assert.equal(priceListTagError('directorio', { tagIds: ['33'] }, settings), null);
  assert.match(priceListTagError('directorio', null, settings), /etiqueta Directorio/);
});

test('gift: 15 % solo sobre la diferencia', () => {
  const t = computeTotals({ lines: [{ qty: 1, basePrice: 150000 }], payments: [{ methodId: 'efectivo' }], methodsById, giftValue: 100000 });
  assert.equal(t.paymentDiscount, 7500);
  // (100.000 + 7.500) / 150.000 = 71,666…% → 71,67 en Odoo (para arriba): paga 42.495.
  assert.equal(t.lineDiscountPct, 71.67);
  assert.equal(t.giftValue, 100000);
  assert.equal(t.collect, 42495);
  assert.equal(t.extraDiscount, 0);
  assert.equal(t.giftRounding, 5);
  assert.equal(t.total, 142495);
});
test('gift que cubre todo: collect 0 sin descuento', () => {
  const t = computeTotals({ lines: [{ qty: 1, basePrice: 100000 }], payments: [], methodsById, giftValue: 100000 });
  assert.equal(t.paymentDiscount, 0);
  assert.equal(t.lineDiscountPct, 100);
  assert.equal(t.collect, 0);
  assert.equal(t.giftRounding, 0);
});
test('gift mayor que la compra: error', () => {
  assert.throws(() => computeTotals({ lines: [{ qty: 1, basePrice: 70000 }], payments: [], methodsById, giftValue: 100000 }), /agregá productos o quitá una gift card/);
});
test('gift: no paga el envío (va como descuento de los productos)', () => {
  assert.throws(() => computeTotals({ lines: [{ qty: 1, basePrice: 90000 }], payments: [], methodsById, giftValue: 100000, shippingAmount: 15000 }), /el envío no se paga con gift card/);
  const t = computeTotals({ lines: [{ qty: 1, basePrice: 90000 }], payments: [], methodsById, giftValue: 90000, shippingAmount: 15000 });
  assert.equal(t.lineDiscountPct, 100);
  assert.equal(t.collect, 15000);
});
test('gift exacta en %: sin redondeo', () => {
  const t = computeTotals({ lines: [{ qty: 2, basePrice: 100000 }], payments: [], methodsById, giftValue: 50000 });
  assert.equal(t.lineDiscountPct, 25);
  assert.equal(t.collect, 150000);
  assert.equal(t.giftRounding, 0);
});
test('sin gift: computeTotals no agrega campos', () => {
  const t = computeTotals({ lines: [{ qty: 1, basePrice: 1000 }], payments: [], methodsById });
  assert.equal('giftValue' in t, false);
  assert.equal('collect' in t, false);
});
