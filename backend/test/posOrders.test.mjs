import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  orderKeys, validateCustomer, validatePayments, assertPaymentsMatchTotal, priceOrder, assertCartEditable, assertDraftEditable,
  orderGroups, joinOdooNames, claimPricing, assertCustomerShape, postedCreditNoteIds, priceListErrors, invoiceModeOf, noInvoicePaymentError, exchangeInvoiceError, missingOperationError,
} from '../posOrders.mjs';

const methodsById = new Map([
  ['efectivo', { id: 'efectivo', label: 'Efectivo', discountPct: 15, details: [] }],
  ['credito', { id: 'credito', label: 'Tarjeta crédito', discountPct: 0, details: [{ id: '6', label: '6 cuotas', odooName: 'MP 6' }] }],
]);
const customer = { docNumber: '30123456', name: 'Ana Pérez', phone: '11 5555 6666', email: 'ana@mail.com', afipResponsibility: null, stateId: 553 };

test('orderKeys: claves para consultar sin índices compuestos', () => {
  const keys = orderKeys({ localId: 'LL', status: 'pendiente', createdAt: new Date('2026-10-13T12:00:00-03:00') });
  assert.deepEqual(keys, { queueKey: 'LL_pendiente', monthKey: 'LL_2026-10' });
});

test('validateCustomer: obligatorios y email/teléfono válidos', () => {
  assert.deepEqual(validateCustomer(customer, { wantsInvoice: false }), []);
  const errors = validateCustomer({ ...customer, phone: '123', email: 'x' }, { wantsInvoice: false });
  assert.deepEqual(errors, ['Teléfono inválido: tiene que tener al menos 8 números', 'Email inválido']);
});

test('validateCustomer: Factura A pide CUIT válido y condición de IVA', () => {
  const ri = { ...customer, docNumber: '30-71234567-1', afipResponsibility: null };
  assert.ok(validateCustomer(ri, { wantsInvoice: true }).includes('Para facturar a un CUIT falta la condición de IVA (buscalo en ARCA)'));
});

test('validateCustomer: provincia obligatoria; con Factura A la de ARCA', () => {
  assert.ok(validateCustomer({ ...customer, stateId: null }, { wantsInvoice: false }).includes('Falta la provincia del cliente'));
  const ri = { ...customer, docNumber: '30-71234567-1', afipResponsibility: 'responsable_inscripto', fromArca: true, arcaStateId: 554 };
  assert.ok(validateCustomer(ri, { wantsInvoice: true }).includes('Para Factura A la provincia tiene que ser la de ARCA'));
  assert.ok(!validateCustomer({ ...ri, stateId: 554 }, { wantsInvoice: true }).includes('Para Factura A la provincia tiene que ser la de ARCA'));
  assert.ok(!validateCustomer(ri, { wantsInvoice: false }).includes('Para Factura A la provincia tiene que ser la de ARCA'));
  // Consumidor final: la provincia es libre aunque ARCA traiga otra.
  assert.ok(!validateCustomer({ ...ri, afipResponsibility: 'consumidor_final' }, { wantsInvoice: true }).includes('Para Factura A la provincia tiene que ser la de ARCA'));
});

test('validatePayments: medios válidos, detalle obligatorio en crédito, montos en pago dividido', () => {
  assert.deepEqual(validatePayments([{ methodId: 'efectivo' }], methodsById), [{ methodId: 'efectivo', detailId: null, amount: null }]);
  assert.throws(() => validatePayments([{ methodId: 'credito' }], methodsById), /Elegí el detalle/);
  assert.throws(() => validatePayments([{ methodId: 'efectivo', amount: 10 }, { methodId: 'credito', detailId: '6' }], methodsById), /Monto inválido/);
  assert.throws(() => validatePayments([{ methodId: 'efectivo', amount: 1 }, { methodId: 'efectivo', amount: 1 }], methodsById), /repetido/);
});

test('assertPaymentsMatchTotal: si caja cambió algo después de dividir, frena', () => {
  const payments = [{ methodId: 'efectivo', amount: 500 }, { methodId: 'credito', detailId: '6', amount: 500 }];
  assert.doesNotThrow(() => assertPaymentsMatchTotal(payments, 1000));
  assert.throws(() => assertPaymentsMatchTotal(payments, 1210), /suman \$ 1\.000 y el total es \$ 1\.210/);
  assert.doesNotThrow(() => assertPaymentsMatchTotal([{ methodId: 'efectivo', amount: null }], 1210));
});

test('priceOrder: aplica la cascada con el descuento elegido', () => {
  const order = {
    lines: [{ qty: 1, basePrice: 100000, status: 'activo' }], payments: [{ methodId: 'efectivo' }],
    discountChoice: null, shipping: null, customer: { tagIds: [] },
  };
  const { totals, extraDiscount } = priceOrder(order, { methodsById, promotions: [], now: Date.now() });
  assert.equal(extraDiscount, null);
  assert.equal(totals.total, 85000);
});

test('assertCartEditable / assertDraftEditable', () => {
  assert.throws(() => assertCartEditable({ status: 'carrito', sellerId: 'a' }, { id: 'b' }), /otro vendedor/);
  assert.throws(() => assertCartEditable({ status: 'pendiente', sellerId: 'a', number: 'LL-0001' }, { id: 'a' }), /ya se mandó/);
  assert.throws(() => assertDraftEditable({ status: 'confirmado' }), /ya se confirmó/);
  assert.throws(() => assertDraftEditable({ status: 'error', odooOrderId: 5 }), /ya existe en Odoo/);
  assert.doesNotThrow(() => assertDraftEditable({ status: 'pendiente' }));
});

test('orderGroups: separa líneas activas por origen Rolón y excluye eliminadas', () => {
  const lines = [
    { lineId: 1, origin: 'stock', status: 'activo' },
    { lineId: 2, origin: 'rolon', status: 'activo' },
    { lineId: 3, origin: 'exhibicion', status: 'activo' },
    { lineId: 4, origin: 'rolon', status: 'eliminado' },
    { lineId: 5, origin: 'stock', status: 'eliminado' },
  ];
  const { local, rolon } = orderGroups(lines);
  assert.deepEqual(local.map((l) => l.lineId), [1, 3]);
  assert.deepEqual(rolon.map((l) => l.lineId), [2]);
  assert.deepEqual(orderGroups(undefined), { local: [], rolon: [] });
});

test('joinOdooNames: une nombres con " + " y saltea nulos', () => {
  assert.equal(joinOdooNames([{ group: 'local', odooOrderName: 'S10850' }, { group: 'rolon', odooOrderName: 'S10851' }]), 'S10850 + S10851');
  assert.equal(joinOdooNames([{ group: 'local', odooOrderName: null }, { group: 'rolon', odooOrderName: 'S2' }]), 'S2');
  assert.equal(joinOdooNames([]), '');
});

test('claimPricing: con pedido ya en Odoo reusa precios guardados; sin Odoo recalcula', () => {
  const stored = { payments: [{ methodId: 'efectivo', detailId: null, amount: null }], extraDiscount: null, totals: { total: 123 } };
  const frozen = claimPricing(
    { ...stored, odooOrderId: 7, lines: [{ qty: 1, basePrice: 100000, status: 'activo' }], customer: { tagIds: [] } },
    { methodsById, promotions: [], now: Date.now() },
  );
  assert.equal(frozen.totals.total, 123);
  assert.deepEqual(frozen.payments, stored.payments);
  const fresh = claimPricing(
    { payments: [{ methodId: 'efectivo' }], odooOrderId: null, lines: [{ qty: 1, basePrice: 100000, status: 'activo' }], customer: { tagIds: [] }, totals: { total: 123 } },
    { methodsById, promotions: [], now: Date.now() },
  );
  assert.equal(fresh.totals.total, 85000);
});

test('assertCustomerShape: exige objeto con campos de texto', () => {
  assert.doesNotThrow(() => assertCustomerShape({ docNumber: '1', name: 'a', phone: '1', email: 'e' }));
  assert.throws(() => assertCustomerShape(null), /Datos del cliente inválidos/);
  assert.throws(() => assertCustomerShape({ docNumber: 5, name: 'a', phone: '1', email: 'e' }), /Datos del cliente inválidos/);
  assert.throws(() => assertCustomerShape({ name: 'a', phone: '1', email: 'e' }), /Datos del cliente inválidos/);
});

// ---- Fase 2: lo que vuelve ----
import { returnCtx, assertHolder, saldoAmount } from '../posOrders.mjs';
import { DEFAULT_LOCALES, DEFAULT_SETTINGS } from '../posConfig.mjs';

const exMethods = new Map([
  ['efectivo', { id: 'efectivo', label: 'Efectivo', discountPct: 15, details: [] }],
  ['saldo', { id: 'saldo', label: 'Saldo a favor', discountPct: 0, details: [] }],
]);
const rl = { rlId: 'R1', source: 'tpv', qty: 1, unitValue: 20000, partnerVat: '30123456', destinationId: 'stock' };

test('priceOrder: con lo que vuelve calcula el cambio (descuento sobre la diferencia)', () => {
  const order = {
    lines: [{ lineId: 'L1', status: 'activo', qty: 1, basePrice: 30000, delivery: 'ahora' }],
    returnLines: [rl], payments: [{ methodId: 'efectivo' }], customer: { tagIds: [] },
  };
  const { totals } = priceOrder(order, { methodsById: exMethods, promotions: [], now: Date.now() });
  assert.equal(totals.net, 8500);
  assert.equal(totals.collect, 8500);
});

test('claimPricing: devolución sola no pide medio de pago; cambio cobra solo el neto', () => {
  const devolucion = { lines: [], returnLines: [rl], payments: [], customer: { tagIds: [] } };
  const a = claimPricing(devolucion, { methodsById: exMethods, promotions: [], now: Date.now() });
  assert.deepEqual(a.payments, []);
  assert.equal(a.totals.net, -20000);
  const cambio = {
    lines: [{ lineId: 'L1', status: 'activo', qty: 1, basePrice: 30000, delivery: 'ahora' }], returnLines: [rl],
    payments: [{ methodId: 'efectivo', amount: 4000 }, { methodId: 'saldo', amount: 4500 }], customer: { tagIds: [] },
  };
  // con saldo en el pago dividido manda el 0 %: neto 10.000 sin descuento
  assert.throws(() => claimPricing(cambio, { methodsById: exMethods, promotions: [], now: Date.now() }), /suman \$ 8\.500 y el total es \$ 10\.000/);
});

test('returnCtx: destinos del local y motivos de ajustes', () => {
  const c = returnCtx(DEFAULT_LOCALES[0], DEFAULT_SETTINGS);
  assert.deepEqual(c.destinationIds, ['stock', 'exhibicion', 'rolon', 'fallas']);
  assert.deepEqual(c.reasons, DEFAULT_SETTINGS.returnReasons);
});

test('assertHolder: si la compra es de otro documento pide motivo', () => {
  const order = { customer: { docNumber: '30123456' }, returnLines: [rl], holderChangeReason: '' };
  assert.doesNotThrow(() => assertHolder(order));
  const other = { ...order, customer: { docNumber: '99888777' } };
  assert.throws(() => assertHolder(other), /La compra es de otro cliente/);
  assert.doesNotThrow(() => assertHolder({ ...other, holderChangeReason: 'Regalo, viene la hija' }));
  assert.doesNotThrow(() => assertHolder({ ...other, returnLines: [{ ...rl, partnerVat: null }] }));
});

test('saldoAmount: único medio usa lo que se cobra; dividido usa su monto', () => {
  assert.equal(saldoAmount([{ methodId: 'saldo', amount: null }], { collect: 7000, total: 9000 }), 7000);
  assert.equal(saldoAmount([{ methodId: 'efectivo', amount: 2000 }, { methodId: 'saldo', amount: 5000 }], { total: 7000 }), 5000);
  assert.equal(saldoAmount([{ methodId: 'efectivo', amount: null }], { total: 7000 }), 0);
});

import { assertPaymentsEditable } from '../posOrders.mjs';

test('assertPaymentsEditable: con saldo ya descontado no se cambia el pago', () => {
  const withAlloc = { creditAllocation: [{ creditId: 'c1', amount: 5000 }] };
  assert.throws(() => assertPaymentsEditable(withAlloc, { payments: [] }), /ya se descontó/);
  assert.doesNotThrow(() => assertPaymentsEditable({ creditAllocation: null }, { payments: [] }));
  assert.doesNotThrow(() => assertPaymentsEditable(withAlloc, { notes: 'x' }));
});

import { assertCreditAllocationMatches, creditsToRestore } from '../posOrders.mjs';

test('assertCreditAllocationMatches: el saldo descontado tiene que coincidir con lo que se paga con saldo', () => {
  const alloc = [{ creditId: 'c1', amount: 3000 }, { creditId: 'c2', amount: 2000.005 }];
  assert.doesNotThrow(() => assertCreditAllocationMatches(null, 7000));
  assert.doesNotThrow(() => assertCreditAllocationMatches([], 7000));
  assert.doesNotThrow(() => assertCreditAllocationMatches(alloc, 5000));
  assert.doesNotThrow(() => assertCreditAllocationMatches(alloc, 5000.01));
  assert.throws(() => assertCreditAllocationMatches(alloc, 5200), /El total cambió después de descontar el saldo a favor/);
  assert.throws(() => assertCreditAllocationMatches(alloc, 0), /anulá el pedido y armalo de nuevo/);
});

test('creditsToRestore: al anular devuelve el saldo descontado, también si ya estaba confirmado', () => {
  const alloc = [{ creditId: 'c1', amount: 5000 }];
  assert.deepEqual(creditsToRestore({ status: 'confirmado', creditAllocation: alloc }), alloc);
  assert.deepEqual(creditsToRestore({ status: 'pendiente', creditAllocation: alloc }), alloc);
  assert.equal(creditsToRestore({ status: 'confirmado', creditAllocation: null }), null);
  assert.equal(creditsToRestore({ status: 'error', creditAllocation: [] }), null);
});

import { assertReturnLinesEditable, hasReturnDocsInOdoo } from '../posOrders.mjs';

test('assertReturnLinesEditable: con el plan de devolución guardado no se cambia lo que vuelve', () => {
  assert.doesNotThrow(() => assertReturnLinesEditable({ returnSteps: {} }));
  assert.doesNotThrow(() => assertReturnLinesEditable({}));
  assert.throws(() => assertReturnLinesEditable({ returnSteps: { plan: { pickings: [], manuals: [], transfers: [] } } }), /ya empezó a cargarse en Odoo/);
});

test('hasReturnDocsInOdoo: solo cuenta remitos, traslados o NC creados; el plan solo no', () => {
  assert.equal(hasReturnDocsInOdoo(undefined), false);
  assert.equal(hasReturnDocsInOdoo({ plan: { pickings: [] }, pickings: {}, transfers: {}, creditNotes: {} }), false);
  assert.equal(hasReturnDocsInOdoo({ pickings: { 'pick:x': { id: 1 } } }), true);
  assert.equal(hasReturnDocsInOdoo({ transfers: { 'transfer:rolon': { id: 2 } } }), true);
  assert.equal(hasReturnDocsInOdoo({ creditNotes: { 'nc:1': { id: 3 } } }), true);
});

import { cleanHolderReason } from '../posOrders.mjs';

test('cleanHolderReason: solo con algo que vuelve, recortado a 200', () => {
  const rl = [{ rlId: 'R1' }];
  assert.equal(cleanHolderReason('  Es la hermana  ', rl), 'Es la hermana');
  assert.equal(cleanHolderReason('x'.repeat(250), rl).length, 200);
  assert.equal(cleanHolderReason('Motivo', []), '');
  assert.equal(cleanHolderReason(undefined, rl), '');
});

test('postedCreditNoteIds: el saldo solo guarda NC publicadas', () => {
  const steps = { creditNotes: { 'nc:1': { id: 10, state: 'posted' }, 'nc:manual': { id: 11, state: 'draft' }, 'nc:2': { id: null, state: 'posted' } } };
  assert.deepEqual(postedCreditNoteIds(steps), [10]);
  assert.deepEqual(postedCreditNoteIds(undefined), []);
});

const listLines = [{ lineId: 'L1', qty: 2, basePrice: 1000, status: 'activo', delivery: 'ahora' }];

test('priceOrder: Directorio no lleva pago ni descuentos y no se cobra', () => {
  const order = { priceList: 'directorio', lines: listLines, payments: [{ methodId: 'efectivo' }], discountChoice: { promotionId: 'p1' } };
  const promotions = [{ id: 'p1', name: 'Amigo', kind: 'motivo', type: 'pct', value: 10, active: true }];
  const { extraDiscount, totals } = priceOrder(order, { methodsById, promotions, now: Date.now() });
  assert.equal(extraDiscount, null);
  assert.equal(totals.paymentPct, 0);
  assert.equal(totals.total, 2000);
  assert.equal(totals.collect, 0);
});

test('priceOrder: Decoradora suma el medio de pago pero no promos automáticas', () => {
  const auto = { id: 'deco', name: 'Decorador', kind: 'auto', type: 'pct', value: 5, active: true, requiresCustomerTagId: 1 };
  const order = { priceList: 'decoradora', lines: listLines, payments: [{ methodId: 'efectivo' }], customer: { tagIds: [1] } };
  const { extraDiscount, totals } = priceOrder(order, { methodsById, promotions: [auto], now: Date.now() });
  assert.equal(extraDiscount, null);
  assert.equal(totals.total, 1700);
  assert.equal(priceOrder({ ...order, priceList: 'normal' }, { methodsById, promotions: [auto], now: Date.now() }).extraDiscount.name, 'Decorador');
});

test('claimPricing: Directorio confirma sin medio de pago', () => {
  const order = { priceList: 'directorio', lines: listLines, payments: [] };
  const { payments, totals } = claimPricing(order, { methodsById, promotions: [], now: Date.now() });
  assert.deepEqual(payments, []);
  assert.equal(totals.collect, 0);
});

test('priceListErrors: etiqueta del cliente y sin cambios', () => {
  const settings = { decoradorTagId: 1, directorioTagId: 33 };
  assert.deepEqual(priceListErrors({ priceList: 'normal', customer }, settings), []);
  assert.deepEqual(priceListErrors({ priceList: 'directorio', customer: { ...customer, tagIds: [33] } }, settings), []);
  assert.deepEqual(priceListErrors({ priceList: 'decoradora', customer: { ...customer, tagIds: [] }, returnLines: [{ rlId: 'R1' }] }, settings), [
    'Los cambios y devoluciones van con lista Normal',
    'La lista Decoradora es solo para clientes con la etiqueta Decorador/Arquitecto en Odoo',
  ]);
});

test('invoiceModeOf: fiscal si pide factura; interna si no (y siempre en Directorio); cambio sin factura → interna (RVENTI se aplica ahí)', () => {
  const lines = [{ status: 'activo' }];
  assert.equal(invoiceModeOf({ wantsInvoice: true, lines }), 'fiscal');
  assert.equal(invoiceModeOf({ wantsInvoice: false, lines }), 'internal');
  assert.equal(invoiceModeOf({ priceList: 'directorio', wantsInvoice: false, lines }), 'internal');
  assert.equal(invoiceModeOf({ wantsInvoice: false, lines, returnLines: [{ rlId: 'R1' }] }), 'internal');
  assert.equal(invoiceModeOf({ wantsInvoice: false, lines: [], returnLines: [{ rlId: 'R1' }] }), 'none');
});

test('exchangeInvoiceError: cambio de una compra con factura → solo con factura', () => {
  const lines = [{ status: 'activo' }];
  const cfg = { locales: DEFAULT_LOCALES, settings: DEFAULT_SETTINGS };
  const fiscal = { invoiceId: 1, invoiceJournalId: 32 };
  const internal = { invoiceId: 2, invoiceJournalId: 85 };
  assert.match(exchangeInvoiceError({ lines, returnLines: [fiscal] }, false, cfg), /tiene factura/);
  assert.equal(exchangeInvoiceError({ lines, returnLines: [fiscal] }, true, cfg), null);
  assert.equal(exchangeInvoiceError({ lines, returnLines: [internal] }, false, cfg), null);
  // Devolución sola (no se lleva nada): no hay factura nueva.
  assert.equal(exchangeInvoiceError({ lines: [], returnLines: [fiscal] }, false, cfg), null);
  // Sin ticket: no hay factura original.
  assert.equal(exchangeInvoiceError({ lines, returnLines: [{ invoiceId: null }] }, false, cfg), null);
});

test('noInvoicePaymentError: sin factura solo efectivo; con factura o sin cobro, cualquiera', () => {
  assert.equal(noInvoicePaymentError([{ methodId: 'efectivo' }], false), null);
  assert.equal(noInvoicePaymentError([], false), null);
  assert.equal(noInvoicePaymentError([{ methodId: 'transferencia' }], true), null);
  assert.match(noInvoicePaymentError([{ methodId: 'efectivo' }, { methodId: 'credito' }], false), /solo en efectivo/);
  assert.match(noInvoicePaymentError([{ methodId: 'saldo' }], false), /solo en efectivo/);
});

const opMethods = new Map([
  ...methodsById,
  ['transferencia', { id: 'transferencia', label: 'Transferencia', discountPct: 0, details: [], operation: 'required' }],
  ['debito', { id: 'debito', label: 'Tarjeta débito', discountPct: 0, details: [], operation: 'optional' }],
]);

test('validatePayments: n° de operación, solo dígitos', () => {
  assert.deepEqual(validatePayments([{ methodId: 'transferencia', operationNumber: '  1889-8516 1099 ' }], opMethods),
    [{ methodId: 'transferencia', detailId: null, amount: null, operationNumber: '188985161099' }]);
});

test('validatePayments: medio con n° obligatorio y sin número se guarda igual (se exige al confirmar)', () => {
  assert.deepEqual(validatePayments([{ methodId: 'transferencia', operationNumber: '--' }], opMethods), [{ methodId: 'transferencia', detailId: null, amount: null }]);
});

test('missingOperationError: al confirmar, medio con n° obligatorio y sin número → error con el nombre del medio', () => {
  assert.equal(missingOperationError([{ methodId: 'transferencia' }], opMethods), 'Falta el n° de operación de Transferencia');
  assert.equal(missingOperationError([{ methodId: 'transferencia', operationNumber: '188985161099' }], opMethods), null);
  assert.equal(missingOperationError([{ methodId: 'debito' }, { methodId: 'efectivo' }], opMethods), null);
});

test('validatePayments: opcional vacío o medio que no lo pide → sin número', () => {
  assert.deepEqual(validatePayments([{ methodId: 'debito', operationNumber: '' }], opMethods), [{ methodId: 'debito', detailId: null, amount: null }]);
  assert.deepEqual(validatePayments([{ methodId: 'efectivo', operationNumber: '123' }], opMethods), [{ methodId: 'efectivo', detailId: null, amount: null }]);
});

test('validatePayments: n° de operación de más de 20 dígitos → inválido', () => {
  assert.throws(() => validatePayments([{ methodId: 'debito', operationNumber: '1'.repeat(21) }], opMethods), /N° de operación inválido para Tarjeta débito/);
});

import { giftCardErrors } from '../posOrders.mjs';

const giftLines = [{ lineId: 'L1', qty: 1, basePrice: 150000, status: 'activo', delivery: 'ahora' }];
const giftOrder = (extra = {}) => ({
  lines: giftLines, payments: [{ methodId: 'efectivo' }], discountChoice: null, shipping: null, customer: { tagIds: [] },
  giftCards: [{ code: 'GF0123456789', amount: 100000 }], ...extra,
});
const gnow = () => Date.now();

test('priceOrder: con gift card cobra el resto, con el descuento solo sobre lo que no cubre la gift', () => {
  const { totals } = priceOrder(giftOrder(), { methodsById, promotions: [], now: gnow() });
  assert.equal(totals.giftValue, 100000);
  assert.equal(totals.collect, 42495);
});

test('priceOrder: gift card mayor que la compra tira error', () => {
  const order = giftOrder({ giftCards: [{ code: 'GF0123456789', amount: 200000 }] });
  assert.throws(() => priceOrder(order, { methodsById, promotions: [], now: gnow() }), /gift cards suman/);
});

test('claimPricing: gift que cubre todo no pide medio de pago', () => {
  const order = giftOrder({ payments: [], giftCards: [{ code: 'GF0123456789', amount: 150000 }] });
  const { payments, totals } = claimPricing(order, { methodsById, promotions: [], now: gnow() });
  assert.deepEqual(payments, []);
  assert.equal(totals.collect, 0);
});

test('claimPricing: gift que no cubre todo sigue pidiendo pago', () => {
  assert.throws(() => claimPricing(giftOrder({ payments: [] }), { methodsById, promotions: [], now: gnow() }));
  const { payments, totals } = claimPricing(giftOrder(), { methodsById, promotions: [], now: gnow() });
  assert.equal(payments.length, 1);
  assert.equal(totals.collect, 42495);
});

test('giftCardErrors: Directorio, venta sin factura y cambio no admiten gift card; con factura sí', () => {
  assert.deepEqual(giftCardErrors(giftOrder(), 'fiscal'), []);
  assert.deepEqual(giftCardErrors(giftOrder({ giftCards: [] }), 'internal'), []);
  assert.deepEqual(giftCardErrors(giftOrder({ priceList: 'directorio' }), 'internal'), ['Las ventas a Directorio no admiten gift card']);
  assert.deepEqual(giftCardErrors(giftOrder(), 'internal'), ['Con gift card la venta se confirma con factura']);
  assert.deepEqual(giftCardErrors(giftOrder({ returnLines: [{ rlId: 'R1' }] }), 'fiscal'), ['Un cambio no admite gift card']);
});

test('saldoAmount: saldo + gift, pago único con saldo cubre todo lo que se cobra', () => {
  const order = giftOrder({ payments: [{ methodId: 'saldo' }] });
  const { totals } = priceOrder(order, { methodsById: new Map([...methodsById, ['saldo', { id: 'saldo', label: 'Saldo', discountPct: 0, details: [] }]]), promotions: [], now: gnow() });
  assert.equal(saldoAmount(order.payments, totals), totals.collect);
  assert.equal(totals.collect, 49995); // 66,67 % en Odoo
});

test('noInvoicePaymentError: Efectivo USD también puede ir sin factura', () => {
  assert.equal(noInvoicePaymentError([{ methodId: 'efectivo_usd' }], false), null);
});

// ---- Cobro en dólares ----
import { orderFx } from '../posOrders.mjs';

const usdMethods = new Map([
  ...methodsById,
  ['efectivo_usd', { id: 'efectivo_usd', label: 'Efectivo USD', currency: 'USD', discountPct: 15, details: [] }],
]);
const fxToday = { date: '2026-12-09', rate: 1665, compra: 1655, venta: 1675, source: 'blue', fetchedAt: new Date() };
const usdOrder = (extra = {}) => ({
  lines: [{ qty: 1, basePrice: 50000, status: 'activo' }], discountChoice: null, shipping: null, customer: { tagIds: [] },
  payments: [{ methodId: 'efectivo_usd', usd: 40, rate: 1665 }], ...extra,
});
const noDiscount = new Map([...usdMethods].map(([id, m]) => [id, { ...m, discountPct: 0 }]));

test('validatePayments: Efectivo USD pide los dólares y la cotización que carga la caja; el monto en pesos lo pone el servidor', () => {
  assert.deepEqual(validatePayments([{ methodId: 'efectivo_usd', usd: '40.005', rate: '1665,50' }], usdMethods), [{ methodId: 'efectivo_usd', detailId: null, amount: null, usd: 40.01, rate: 1665.5 }]);
  assert.throws(() => validatePayments([{ methodId: 'efectivo_usd', rate: 1665 }], usdMethods), /Monto en dólares inválido/);
  assert.throws(() => validatePayments([{ methodId: 'efectivo_usd', usd: 0, rate: 1665 }], usdMethods), /Monto en dólares inválido/);
  assert.throws(() => validatePayments([{ methodId: 'efectivo_usd', usd: 40 }], usdMethods), /Cargá la cotización del dólar/);
  assert.throws(() => validatePayments([{ methodId: 'efectivo_usd', usd: 40, rate: 0 }], usdMethods), /Cargá la cotización del dólar/);
  assert.throws(() => validatePayments([{ methodId: 'efectivo_usd', usd: 40, rate: 2_000_000 }], usdMethods), /Cotización del dólar inválida/);
  const split = validatePayments([{ methodId: 'efectivo_usd', usd: 18.02, rate: 1665 }, { methodId: 'credito', detailId: '6', amount: 20000 }], usdMethods);
  assert.deepEqual(split[0], { methodId: 'efectivo_usd', detailId: null, amount: null, usd: 18.02, rate: 1665 });
  assert.equal(split[1].amount, 20000);
  // Los pagos en pesos no llevan `usd`.
  assert.deepEqual(validatePayments([{ methodId: 'efectivo', usd: 5 }], usdMethods), [{ methodId: 'efectivo', detailId: null, amount: null }]);
});

test('claimPricing: Efectivo USD único fija el monto en pesos y el vuelto', () => {
  const { payments, totals } = claimPricing(usdOrder(), { methodsById: noDiscount, promotions: [], now: Date.now(), fx: fxToday });
  assert.equal(totals.total, 50000);
  assert.deepEqual(payments, [{ methodId: 'efectivo_usd', detailId: null, amount: 50000, usd: 40, change: 16600, rate: 1665 }]);
});

test('claimPricing: Efectivo USD + crédito, el USD cubre el resto', () => {
  const order = usdOrder({ payments: [{ methodId: 'efectivo_usd', usd: 18.02, rate: 1665 }, { methodId: 'credito', detailId: '6', amount: 20000 }] });
  const { payments } = claimPricing(order, { methodsById: noDiscount, promotions: [], now: Date.now(), fx: fxToday });
  assert.equal(payments[0].amount, 30000);
  assert.equal(payments[0].change, 0);
  const short = usdOrder({ payments: [{ methodId: 'efectivo_usd', usd: 10, rate: 1665 }, { methodId: 'credito', detailId: '6', amount: 20000 }] });
  assert.throws(() => claimPricing(short, { methodsById: noDiscount, promotions: [], now: Date.now(), fx: fxToday }), /Los pagos suman/);
});

test('claimPricing: Efectivo USD sin cotización no confirma', () => {
  assert.throws(() => claimPricing(usdOrder(), { methodsById: noDiscount, promotions: [], now: Date.now() }), /No hay cotización del dólar de hoy/);
});

test('claimPricing: una venta en dólares no admite gift card ni cambio', () => {
  const gift = usdOrder({ giftCards: [{ code: 'GF0123456789', amount: 10000 }] });
  assert.throws(() => claimPricing(gift, { methodsById: noDiscount, promotions: [], now: Date.now(), fx: fxToday }), /no admite gift card ni cambio/);
  const cambio = usdOrder({ returnLines: [{ rlId: 'R1', qty: 1, unitPrice: 10000 }] });
  assert.throws(() => claimPricing(cambio, { methodsById: noDiscount, promotions: [], now: Date.now(), fx: fxToday }), /no admite gift card ni cambio/);
});

// Decisión 18/12/2026: la cotización la carga la caja en cada venta (ya no se trae sola).
const now = new Date('2026-12-18T15:00:00-03:00').getTime();

test('orderFx: con Efectivo USD usa la cotización que cargó la caja en el pago, con la fecha de hoy', async () => {
  const fx = await orderFx(usdOrder({ payments: [{ methodId: 'efectivo_usd', usd: 40, rate: '1665,5' }] }), { methodsById: usdMethods, now });
  assert.deepEqual(fx, { rate: 1665.5, source: 'manual', date: '2026-12-18' });
  await assert.rejects(orderFx(usdOrder({ payments: [{ methodId: 'efectivo_usd', usd: 40 }] }), { methodsById: usdMethods, now }), (e) => e.status === 400 && /Cargá la cotización del dólar/.test(e.message));
  await assert.rejects(
    orderFx(usdOrder({ giftCards: [{ code: 'GF0123456789', amount: 10000 }] }), { methodsById: usdMethods, now }),
    /no admite gift card ni cambio/,
  );
});

test('orderFx: un pedido solo en pesos no pide cotización', async () => {
  assert.equal(await orderFx(usdOrder({ payments: [{ methodId: 'efectivo' }] }), { methodsById: usdMethods, now }), null);
});

test('orderFx: pedido ya en Odoo (reintento) reusa la cotización guardada', async () => {
  const stored = { rate: 1600, source: 'manual', date: '2026-12-08' };
  const order = usdOrder({ odooOrderId: 7, totals: { total: 50000 }, fx: stored, payments: [{ methodId: 'efectivo_usd', usd: 40, rate: 1700 }] });
  assert.deepEqual(await orderFx(order, { methodsById: usdMethods, now }), stored);
});

test('orderFx: pedido en error (sin Odoo) reintentado con el cobro USD ya fijado → reusa la cotización guardada; si la caja la cambió, usa la nueva', async () => {
  const stored = { rate: 1665, source: 'manual', date: '2026-12-08' };
  const settled = [{ methodId: 'efectivo_usd', detailId: null, amount: 50000, usd: 40, change: 16600, rate: 1665 }];
  assert.deepEqual(await orderFx(usdOrder({ status: 'error', fx: stored, payments: settled }), { methodsById: usdMethods, now }), stored);
  const fx = await orderFx(usdOrder({ status: 'error', fx: stored, payments: [{ methodId: 'efectivo_usd', usd: 40, rate: 1700 }] }), { methodsById: usdMethods, now });
  assert.deepEqual(fx, { rate: 1700, source: 'manual', date: '2026-12-18' });
});

test('priceOrder: Efectivo USD con 25 % da el mismo total que efectivo', () => {
  const pct = new Map([...usdMethods].map(([id, m]) => [id, { ...m, discountPct: id.startsWith('efectivo') ? 25 : m.discountPct }]));
  const usd = priceOrder(usdOrder({ lines: [{ qty: 1, basePrice: 100000, status: 'activo' }] }), { methodsById: pct, promotions: [], now: Date.now() });
  const ars = priceOrder(usdOrder({ lines: [{ qty: 1, basePrice: 100000, status: 'activo' }], payments: [{ methodId: 'efectivo' }] }), { methodsById: pct, promotions: [], now: Date.now() });
  assert.equal(usd.totals.total, 75000);
  assert.equal(usd.totals.total, ars.totals.total);
});

test('validatePayments: dos transferencias con montos → válidas; dos débitos → sigue el error "está repetido"', () => {
  assert.deepEqual(validatePayments([
    { methodId: 'transferencia', amount: 600, operationNumber: '11' }, { methodId: 'transferencia', amount: 400 },
  ], opMethods), [
    { methodId: 'transferencia', detailId: null, amount: 600, operationNumber: '11' }, { methodId: 'transferencia', detailId: null, amount: 400 },
  ]);
  assert.throws(() => validatePayments([{ methodId: 'debito', amount: 1 }, { methodId: 'debito', amount: 1 }], opMethods), /Tarjeta débito está repetido/);
});

test('validatePayments: transferencia sin n° de operación → válida (operation optional)', async () => {
  const { DEFAULT_PAYMENT_METHODS, withMethodDefaults } = await import('../posConfig.mjs');
  const byId = new Map(DEFAULT_PAYMENT_METHODS.map((m) => [m.id, m]));
  assert.equal(byId.get('transferencia').operation, 'optional');
  const payments = validatePayments([{ methodId: 'transferencia' }], byId);
  assert.deepEqual(payments, [{ methodId: 'transferencia', detailId: null, amount: null }]);
  assert.equal(missingOperationError(payments, byId), null);
  // El documento guardado no tiene `operation`: toma el valor inicial; uno explícito (null = no pide) se respeta.
  assert.equal(withMethodDefaults({ id: 'transferencia', label: 'Transferencia' }).operation, 'optional');
  assert.equal(withMethodDefaults({ id: 'transferencia', operation: null }).operation, null);
  assert.equal(withMethodDefaults({ id: 'efectivo' }).operation, undefined);
});

// ---- Cobros de Mercado Pago al confirmar (transferencia pendiente) ----
import { claimOrderForConfirm } from '../posOrders.mjs';
import { createFakeFirestore } from './helpers/fakeFirestore.mjs';
import { DEFAULT_PAYMENT_METHODS, withMethodDefaults, withSettingsDefaults } from '../posConfig.mjs';

const mpMethods = new Map(DEFAULT_PAYMENT_METHODS.map((m) => [m.id, withMethodDefaults(m)]));
const mpNow = new Date('2026-12-15T15:00:00-03:00');
// 10.000 con 20 % de transferencia: se cobran 8.000.
const transferPending = { 'transferencia:#1': { status: 'pendiente', amount: 8000, checkedAt: mpNow.toISOString(), deadline: '2026-12-18T18:00:00.000Z' } };

async function claimSetup(delivery = 'retira_local') {
  const db = createFakeFirestore();
  await db.collection('pos_counters').doc('cash_BL').set({ openSessionId: 'S1' });
  await db.collection('pos_orders').doc('o1').set({
    localId: 'BL', status: 'pendiente', number: 'BL-0001', createdAt: new Date('2026-12-15T14:30:00-03:00'), wantsInvoice: true,
    customer: { ...customer, docNumber: '30123456' }, discountChoice: null, shipping: null,
    lines: [{ lineId: 'L1', productId: 1, sku: 'A1', name: 'Mesa', qty: 1, basePrice: 10000, origin: 'stock', delivery, status: 'activo' }],
    payments: [{ methodId: 'transferencia', detailId: null, amount: null }],
  });
  const locales = DEFAULT_LOCALES;
  const deps = {
    db, getPaymentMethodsById: async () => mpMethods, listActivePromotions: async () => [],
    getLocale: async (id) => locales.find((l) => l.id === id), getSettings: async () => withSettingsDefaults({}), getLocales: async () => locales,
  };
  const stored = async () => (await db.collection('pos_orders').doc('o1').get()).data();
  return { db, deps, stored };
}
const user = { id: 'u1', name: 'Caja BL', role: 'caja', localId: 'BL' };
// Variables de entorno solo durante el test (null: sin definir).
function envFor(t, vars) {
  for (const [k, v] of Object.entries(vars)) {
    const prev = process.env[k];
    if (v === null) delete process.env[k]; else process.env[k] = v;
    t.after(() => { if (prev === undefined) delete process.env[k]; else process.env[k] = prev; });
  }
}

test('claimOrderForConfirm: transferencia no verificada sin acceptPendingTransfer → error "La transferencia todavía no está acreditada en Mercado Pago"', async () => {
  const { deps, stored } = await claimSetup();
  await assert.rejects(claimOrderForConfirm('o1', user, { mp: transferPending }, deps), { message: 'La transferencia todavía no está acreditada en Mercado Pago' });
  assert.equal((await stored()).confirmingSince, undefined, 'no reclamó el pedido');
  // Sin resultado de Mercado Pago (no se pudo consultar) es lo mismo.
  await assert.rejects(claimOrderForConfirm('o1', user, {}, deps), { message: 'La transferencia todavía no está acreditada en Mercado Pago' });
});

test('claimOrderForConfirm: transferencia pendiente con una línea "Se lo lleva ahora" → error "Con la transferencia sin acreditar no se puede entregar en el acto: elegí retiro otro día o envío"', async () => {
  const { deps } = await claimSetup('ahora');
  await assert.rejects(claimOrderForConfirm('o1', user, { mp: transferPending, acceptPendingTransfer: true }, deps), {
    message: 'Con la transferencia sin acreditar no se puede entregar en el acto: elegí retiro otro día o envío',
  });
});

test('claimOrderForConfirm: con acceptPendingTransfer y sin entrega en el acto → confirma con order.mpOpen = true', async () => {
  const { deps, stored } = await claimSetup();
  const { order } = await claimOrderForConfirm('o1', user, { mp: transferPending, acceptPendingTransfer: true }, deps);
  assert.equal(order.mpOpen, true);
  assert.equal(order.mp['transferencia:#1'].status, 'pendiente');
  const saved = await stored();
  assert.equal(saved.mpOpen, true);
  assert.equal(saved.mpPendingAccepted, true);
  assert.equal(saved.mp['transferencia:#1'].deadline, '2026-12-18T18:00:00.000Z');
  assert.ok(saved.confirmingSince);
});

test('claimOrderForConfirm: transferencia verificada liga el pago; si ya es de otra orden queda pendiente', async (t) => {
  envFor(t, { MP_RECONCILE: '1' });
  const verified = { 'transferencia:#1': { status: 'verificado', paymentId: '900', amount: 8000, checkedAt: mpNow.toISOString(), deadline: '2026-12-18T18:00:00.000Z' } };
  const a = await claimSetup('ahora');
  const { order } = await claimOrderForConfirm('o1', user, { mp: verified }, a.deps);
  assert.equal(order.mp['transferencia:#1'].status, 'verificado');
  assert.equal(order.mpOpen, true, 'falta conciliar');
  assert.deepEqual((await a.db.collection('pos_mp_links').doc('900').get()).data(), { orderId: 'o1', key: 'transferencia:#1', createdAt: (await a.db.collection('pos_mp_links').doc('900').get()).data().createdAt });

  const b = await claimSetup('ahora');
  await b.db.collection('pos_mp_links').doc('900').set({ orderId: 'o2', key: 'transferencia:#1' });
  await assert.rejects(claimOrderForConfirm('o1', user, { mp: verified, acceptPendingTransfer: true }, b.deps), /no se puede entregar en el acto/);
  assert.equal((await b.db.collection('pos_mp_links').doc('900').get()).data().orderId, 'o2');
});

test('claimOrderForConfirm: venta sin cobros de Mercado Pago no lleva mp', async () => {
  const { db, deps } = await claimSetup('ahora');
  await db.collection('pos_orders').doc('o1').update({ payments: [{ methodId: 'efectivo', detailId: null, amount: null }] });
  const { order } = await claimOrderForConfirm('o1', user, {}, deps);
  assert.equal(order.mp, undefined);
  assert.equal(order.mpOpen, undefined);
});

// ---- Interruptor MP_VERIFY y pagos ligados al cambiar el cobro ----
import { checkDraftMp, updateDraft } from '../posOrders.mjs';

test('claimOrderForConfirm: sin conciliación prendida una transferencia verificada no deja la venta en el cruce', async (t) => {
  envFor(t, { MP_RECONCILE: null });
  const verified = { 'transferencia:#1': { status: 'verificado', paymentId: '900', amount: 8000, checkedAt: mpNow.toISOString(), deadline: '2026-12-18T18:00:00.000Z' } };
  const { deps, stored } = await claimSetup('ahora');
  const { order } = await claimOrderForConfirm('o1', user, { mp: verified }, deps);
  assert.equal(order.mp['transferencia:#1'].status, 'verificado');
  assert.equal(order.mpOpen, false);
  assert.equal((await stored()).mpOpen, false);
});

test('claimOrderForConfirm: con MP_VERIFY=0 no frena la transferencia ni escribe order.mp / mpOpen / links', async (t) => {
  envFor(t, { MP_VERIFY: '0' });
  const { db, deps, stored } = await claimSetup('ahora');
  const { order } = await claimOrderForConfirm('o1', user, { mp: transferPending }, deps);
  assert.ok(order.confirmingSince, 'confirma con "Se lo lleva ahora" y la transferencia sin verificar');
  const saved = await stored();
  assert.equal(saved.mp, undefined);
  assert.equal(saved.mpOpen, undefined);
  assert.equal(saved.mpPendingAccepted, undefined);
  assert.deepEqual((await db.collection('pos_mp_links').get()).docs, []);
});

test('checkDraftMp: con MP_VERIFY=0 → error "La verificación con Mercado Pago está apagada" sin consultar', async (t) => {
  envFor(t, { MP_VERIFY: '0' });
  const mp = { searchPayments: async () => { throw new Error('no debería consultar'); }, getPayment: async () => null };
  await assert.rejects(checkDraftMp('o1', { db: createFakeFirestore(), mp }), { message: 'La verificación con Mercado Pago está apagada' });
});

test('updateDraft: al cambiar el pago suelta los pagos de Mercado Pago ligados a la venta y limpia mp, mpOpen y mpPendingAccepted', async () => {
  const { db, stored } = await claimSetup();
  await db.collection('pos_orders').doc('o1').update({
    status: 'error', mp: { 'transferencia:#1': { status: 'verificado', paymentId: '900' } }, mpOpen: true, mpPendingAccepted: true,
  });
  await db.collection('pos_mp_links').doc('900').set({ orderId: 'o1', key: 'transferencia:#1' });
  await db.collection('pos_mp_links').doc('901').set({ orderId: 'o2', key: 'debito:' });
  const deps = { db, getPaymentMethodsById: async () => mpMethods };
  // Sin tocar el pago (solo notas) no suelta nada.
  await updateDraft('o1', user, { notes: 'x' }, deps);
  assert.equal((await db.collection('pos_mp_links').doc('900').get()).exists, true);
  const res = await updateDraft('o1', user, { payments: [{ methodId: 'efectivo', detailId: null, amount: null }] }, deps);
  assert.equal(res.mp, null);
  const saved = await stored();
  assert.equal(saved.mp, null);
  assert.equal(saved.mpOpen, false);
  assert.equal(saved.mpPendingAccepted, false);
  assert.equal((await db.collection('pos_mp_links').doc('900').get()).exists, false, 'el pago queda libre para otra venta');
  assert.equal((await db.collection('pos_mp_links').doc('901').get()).data().orderId, 'o2', 'los de otras ventas no se tocan');
});

test('updateDraft: si no se pueden soltar los pagos ligados, guarda igual y no tira', async () => {
  const { db, stored } = await claimSetup();
  const broken = {
    ...db,
    collection: (name) => (name === 'pos_mp_links'
      ? { where: () => ({ get: async () => { throw new Error('Firestore caído'); } }), doc: () => ({}) }
      : db.collection(name)),
    runTransaction: db.runTransaction,
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    await updateDraft('o1', user, { payments: [{ methodId: 'efectivo', detailId: null, amount: null }] }, { db: broken, getPaymentMethodsById: async () => mpMethods });
  } finally {
    console.warn = warn;
  }
  assert.equal((await stored()).payments[0].methodId, 'efectivo');
});

// ---- Reintegro por el mismo medio al confirmar la devolución ----
import { refundOptions } from '../posOrders.mjs';
import { SALDO_METHOD } from '../posCredits.mjs';

const refundMethods = new Map([...mpMethods, [SALDO_METHOD.id, SALDO_METHOD]]);
const appLine = (purchaseId, unitValue, extra = {}) => ({
  rlId: 'R1', source: 'app', purchaseId, purchaseLineId: 'L1', productId: 1, sku: 'A1', name: 'Mesa', qty: 1, qtyBought: 1, qtyReturnedBefore: 0,
  unitValue, partnerVat: '30123456', destinationId: 'stock', reason: 'Falla', ...extra,
});

// Compra del POS p1 (30.000) y una devolución d1 de esa compra con el reintegro dado.
async function refundSetup({ purchasePayments, purchaseMp = {}, refund, returnValue = 30000, refunded = null }) {
  const db = createFakeFirestore();
  await db.collection('pos_counters').doc('cash_BL').set({ openSessionId: 'S1' });
  await db.collection('pos_orders').doc('p1').set({
    localId: 'BL', status: 'confirmado', number: 'BL-0001', payments: purchasePayments, totals: { collect: 30000, total: 30000, net: 30000 }, mp: purchaseMp,
  });
  if (refunded) await db.collection('pos_purchase_refunds').doc('p1').set({ byKey: refunded, updatedAt: new Date() });
  await db.collection('pos_orders').doc('d1').set({
    localId: 'BL', status: 'pendiente', number: 'BL-0002', createdAt: new Date('2026-12-15T14:30:00-03:00'), wantsInvoice: false,
    customer: { ...customer }, discountChoice: null, shipping: null, lines: [], payments: [], returnLines: [appLine('p1', returnValue)],
    refund, holderChangeReason: '',
  });
  const locales = DEFAULT_LOCALES;
  const deps = {
    db, getPaymentMethodsById: async () => refundMethods, listActivePromotions: async () => [],
    getLocale: async (id) => locales.find((l) => l.id === id), getSettings: async () => withSettingsDefaults({}), getLocales: async () => locales,
  };
  const stored = async () => (await db.collection('pos_orders').doc('d1').get()).data();
  const index = async () => (await db.collection('pos_purchase_refunds').doc('p1').get()).data();
  return { db, deps, stored, index };
}
const creditPaid = { purchasePayments: [{ methodId: 'credito', detailId: '1', amount: null }], purchaseMp: { 'credito:1': { status: 'verificado', paymentId: '900', amount: 30000 } } };

test('claimOrderForConfirm: reintegro por un medio que no se usó en la compra → error "no se usó en la compra"', async () => {
  const { deps, stored, index } = await refundSetup({
    purchasePayments: [{ methodId: 'efectivo', detailId: null, amount: null }], refund: { cashBack: [{ methodId: 'credito', amount: 30000 }], credit: 0 },
  });
  await assert.rejects(claimOrderForConfirm('d1', user, {}, deps), /no se usó en la compra/);
  assert.equal((await stored()).confirmingSince, undefined);
  assert.equal(await index(), undefined);
});

test('claimOrderForConfirm: reintegro por crédito de una compra pagada con su pago 900 → mpRefunds["900"] por_aprobar, mpRefundOpen true y pos_purchase_refunds/<compra>.byKey["credito:1"] = monto', async () => {
  const { deps, stored, index } = await refundSetup({ ...creditPaid, refund: { cashBack: [{ methodId: 'credito', amount: 30000 }], credit: 0 } });
  const { order } = await claimOrderForConfirm('d1', user, {}, deps);
  const expected = { 900: { purchaseOrderId: 'p1', purchaseNumber: 'BL-0001', key: 'credito:1', amount: 30000, status: 'por_aprobar' } };
  assert.deepEqual(order.mpRefunds, expected);
  assert.equal(order.mpRefundOpen, true);
  const saved = await stored();
  assert.deepEqual(saved.mpRefunds, expected);
  assert.equal(saved.mpRefundOpen, true);
  assert.deepEqual((await index()).byKey, { 'credito:1': 30000 });
});

test('claimOrderForConfirm: segunda devolución de la misma compra no puede pasarse de lo que queda', async () => {
  const { deps, stored, index } = await refundSetup({
    ...creditPaid, refunded: { 'credito:1': 20000 }, returnValue: 15000, refund: { cashBack: [{ methodId: 'credito', amount: 15000 }], credit: 0 },
  });
  await assert.rejects(claimOrderForConfirm('d1', user, {}, deps), { message: 'El reintegro por Tarjeta crédito puede ser hasta $ 10.000' });
  assert.equal((await stored()).confirmingSince, undefined);
  assert.deepEqual((await index()).byKey, { 'credito:1': 20000 }, 'no reservó nada');
});

test('claimOrderForConfirm: dos devoluciones seguidas de la misma compra: la segunda ve lo que reservó la primera', async () => {
  const { db, deps, index } = await refundSetup({ ...creditPaid, returnValue: 20000, refund: { cashBack: [{ methodId: 'credito', amount: 20000 }], credit: 0 } });
  await claimOrderForConfirm('d1', user, {}, deps);
  await db.collection('pos_orders').doc('d2').set({
    ...(await db.collection('pos_orders').doc('d1').get()).data(), status: 'pendiente', number: 'BL-0003', confirmingSince: null,
    mpRefunds: null, mpRefundOpen: null, refundReserved: null,
    returnLines: [appLine('p1', 15000)], refund: { cashBack: [{ methodId: 'credito', amount: 15000 }], credit: 0 },
  });
  await assert.rejects(claimOrderForConfirm('d2', user, {}, deps), { message: 'El reintegro por Tarjeta crédito puede ser hasta $ 10.000' });
  assert.deepEqual((await index()).byKey, { 'credito:1': 20000 });
});

test('claimOrderForConfirm: reintentar el reclamo (pedido en error) no reserva dos veces', async () => {
  const { db, deps, stored, index } = await refundSetup({ ...creditPaid, refund: { cashBack: [{ methodId: 'credito', amount: 30000 }], credit: 0 } });
  await claimOrderForConfirm('d1', user, {}, deps);
  await db.collection('pos_orders').doc('d1').update({ status: 'error', confirmingSince: null });
  const { order } = await claimOrderForConfirm('d1', user, {}, deps);
  assert.equal(order.mpRefunds['900'].amount, 30000);
  assert.deepEqual((await index()).byKey, { 'credito:1': 30000 });
  assert.deepEqual((await stored()).refundReserved, { p1: { 'credito:1': 30000 } });
});

test('claimOrderForConfirm: reintegro solo en efectivo → sin mpRefunds; el índice suma el efectivo', async () => {
  const { deps, stored, index } = await refundSetup({
    purchasePayments: [{ methodId: 'efectivo', detailId: null, amount: null }], refunded: { 'efectivo:': 1000 },
    returnValue: 20000, refund: { cashBack: [{ methodId: 'efectivo', amount: 12000 }], credit: 8000 },
  });
  const { order } = await claimOrderForConfirm('d1', user, {}, deps);
  assert.equal(order.mpRefunds, undefined);
  assert.equal(order.mpRefundOpen, undefined);
  const saved = await stored();
  assert.equal(saved.mpRefunds, undefined);
  assert.deepEqual((await index()).byKey, { 'efectivo:': 13000 });
});

test('claimOrderForConfirm: todo a saldo a favor → no lee ni escribe el índice', async () => {
  const { deps, index } = await refundSetup({ ...creditPaid, refund: { cashBack: [], credit: 30000 } });
  const { order } = await claimOrderForConfirm('d1', user, {}, deps);
  assert.ok(order.confirmingSince);
  assert.equal(order.mpRefunds, undefined);
  assert.equal(await index(), undefined);
});

test('claimOrderForConfirm: compra del POS que no existe → error "No se encontró la compra p9"', async () => {
  const { db, deps } = await refundSetup({ ...creditPaid, refund: { cashBack: [{ methodId: 'credito', amount: 30000 }], credit: 0 } });
  await db.collection('pos_orders').doc('d1').update({ returnLines: [appLine('p9', 30000)] });
  await assert.rejects(claimOrderForConfirm('d1', user, {}, deps), { message: 'No se encontró la compra p9' });
});

test('claimOrderForConfirm: venta común (sin devolución) no lee pos_purchase_refunds', async () => {
  const { db, deps } = await claimSetup('ahora');
  await db.collection('pos_orders').doc('o1').update({ payments: [{ methodId: 'efectivo', detailId: null, amount: null }] });
  const read = [];
  const spyDb = {
    ...db,
    collection: (name) => { read.push(name); return db.collection(name); },
    runTransaction: (fn) => db.runTransaction(fn),
  };
  const { order } = await claimOrderForConfirm('o1', user, {}, { ...deps, db: spyDb });
  assert.ok(order.confirmingSince);
  assert.ok(!read.includes('pos_purchase_refunds'));
  assert.equal(order.mpRefunds, undefined);
});

test('refundOptions: topes por medio de la compra menos lo ya reintegrado; venta sin devolución → sin restricción', async () => {
  const { deps } = await refundSetup({ ...creditPaid, refunded: { 'credito:1': 20000 }, refund: null });
  assert.deepEqual(await refundOptions('d1', deps), { restricted: true, caps: { credito: 10000 } });
  const plain = await claimSetup();
  assert.deepEqual(await refundOptions('o1', plain.deps), { restricted: false, caps: {} });
});

// ---- Anular un pedido con reintegro reservado ----
import { markOrderAnnulled } from '../posOrders.mjs';
const annulCtx = async () => ({ locate: () => 1 });

test('markOrderAnnulled: pedido en error con reintegro por aprobar → suelta la reserva del índice y saca mpRefunds', async () => {
  const { db, deps, stored, index } = await refundSetup({
    ...creditPaid, refunded: { 'credito:1': 5000 }, returnValue: 20000, refund: { cashBack: [{ methodId: 'credito', amount: 20000 }], credit: 0 },
  });
  await claimOrderForConfirm('d1', user, {}, deps);
  assert.deepEqual((await index()).byKey, { 'credito:1': 25000 });
  await db.collection('pos_orders').doc('d1').update({ status: 'error', confirmingSince: null });
  const annulled = await markOrderAnnulled('d1', 'Caja BL', 'x', { db, lineCtx: annulCtx });
  assert.equal(annulled.status, 'anulado');
  assert.deepEqual((await index()).byKey, { 'credito:1': 5000 }, 'queda solo lo de otras devoluciones');
  const saved = await stored();
  assert.equal(saved.mpRefunds, null);
  assert.equal(saved.mpRefundOpen, false);
  assert.equal(saved.refundReserved, null);
});

test('markOrderAnnulled: con un reintegro que ya salió hacia Mercado Pago → error y no toca nada', async () => {
  const { db, deps, stored, index } = await refundSetup({ ...creditPaid, refund: { cashBack: [{ methodId: 'credito', amount: 30000 }], credit: 0 } });
  await claimOrderForConfirm('d1', user, {}, deps);
  const saved = await stored();
  await db.collection('pos_orders').doc('d1').update({ status: 'error', mpRefunds: { 900: { ...saved.mpRefunds['900'], status: 'devolviendo' } } });
  await assert.rejects(markOrderAnnulled('d1', 'Caja BL', 'x', { db, lineCtx: annulCtx }), {
    message: 'El reintegro ya se está devolviendo por Mercado Pago: no se puede anular',
  });
  assert.equal((await stored()).status, 'error');
  assert.deepEqual((await index()).byKey, { 'credito:1': 30000 });
});

test('markOrderAnnulled: venta sin reintegro no lee pos_purchase_refunds', async () => {
  const { db } = await claimSetup();
  const read = [];
  const spyDb = { ...db, collection: (name) => { read.push(name); return db.collection(name); }, runTransaction: (fn) => db.runTransaction(fn) };
  const annulled = await markOrderAnnulled('o1', 'Caja BL', 'x', { db: spyDb, lineCtx: annulCtx });
  assert.equal(annulled.status, 'anulado');
  assert.equal(annulled.mpRefunds, undefined);
  assert.ok(!read.includes('pos_purchase_refunds'));
});

// ---- Revisión final: reintento después de cambiar lo que vuelve ----
test('claimOrderForConfirm: pedido en error al que le sacan la devolución → al reconfirmar suelta la reserva y no deja mpRefunds', async () => {
  const { db, deps, stored, index } = await refundSetup({
    ...creditPaid, refunded: { 'credito:1': 5000 }, returnValue: 20000, refund: { cashBack: [{ methodId: 'credito', amount: 20000 }], credit: 0 },
  });
  await claimOrderForConfirm('d1', user, {}, deps);
  assert.deepEqual((await index()).byKey, { 'credito:1': 25000 });
  await db.collection('pos_orders').doc('d1').update({
    status: 'error', confirmingSince: null, returnLines: [], refund: null,
    lines: [{ lineId: 'L1', productId: 1, sku: 'A1', name: 'Mesa', qty: 1, basePrice: 10000, origin: 'stock', delivery: 'retira_local', status: 'activo' }],
    payments: [{ methodId: 'efectivo', detailId: null, amount: null }],
  });
  const { order } = await claimOrderForConfirm('d1', user, {}, deps);
  assert.equal(order.mpRefunds, null);
  assert.equal(order.mpRefundOpen, false);
  assert.equal(order.refundReserved, null);
  const saved = await stored();
  assert.equal(saved.mpRefunds, null);
  assert.equal(saved.refundReserved, null);
  assert.deepEqual((await index()).byKey, { 'credito:1': 5000 });
});

test('claimOrderForConfirm: la devolución pasa de la compra P a la Q → P conserva la reserva de otro pedido y suelta la de este', async () => {
  const { db, deps, index } = await refundSetup({
    ...creditPaid, refunded: { 'credito:1': 5000 }, returnValue: 20000, refund: { cashBack: [{ methodId: 'credito', amount: 20000 }], credit: 0 },
  });
  await claimOrderForConfirm('d1', user, {}, deps);
  assert.deepEqual((await index()).byKey, { 'credito:1': 25000 });
  await db.collection('pos_orders').doc('q1').set({
    localId: 'BL', status: 'confirmado', number: 'BL-0009', payments: [{ methodId: 'efectivo', detailId: null, amount: null }], totals: { collect: 20000, total: 20000, net: 20000 }, mp: {},
  });
  await db.collection('pos_orders').doc('d1').update({
    status: 'error', confirmingSince: null, returnLines: [appLine('q1', 20000)], refund: { cashBack: [{ methodId: 'efectivo', amount: 20000 }], credit: 0 },
  });
  const { order } = await claimOrderForConfirm('d1', user, {}, deps);
  assert.deepEqual(order.refundReserved, { q1: { 'efectivo:': 20000 } });
  assert.deepEqual((await index()).byKey, { 'credito:1': 5000 }, 'P conserva lo del otro pedido');
  assert.deepEqual((await db.collection('pos_purchase_refunds').doc('q1').get()).data().byKey, { 'efectivo:': 20000 });
});
