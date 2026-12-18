import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPartnerVals, partnerUpdate, buildOdooOrderLines, splitByOrigin, pickupLabelFor, deliveryNoteFor, orderNoteFor,
  planOdooOrders, shippingPartnerKindFor, firstLegMoves, alignFirstLegMoves, findSaleOrdersByRef, readOrderStates, pickDirectMethodLine, findDirectPaymentMethodLineId,
  USD_CURRENCY_ID, readOdooUsdRate, writeOdooUsdRate, matchArStateId,
} from '../posOdoo.mjs';
import { DEFAULT_LOCALES, DEFAULT_SETTINGS } from '../posConfig.mjs';

const ids = {
  dni: 5, cuit: 4, state: null, country: null,
  responsibility: { responsable_inscripto: 1, consumidor_final: 5, monotributo: 6, exento: 4 },
};
const customer = {
  docNumber: '30712345671', name: 'Muebles SA', phone: '1155556666', email: 'compras@muebles.com',
  street: 'Av. Siempreviva 742', city: 'CABA', zip: '1428', afipResponsibility: 'responsable_inscripto', fromArca: true,
};
const arStates = [
  { id: 553, name: 'Ciudad Autónoma de Buenos Aires', code: 'C', countryId: 10 },
  { id: 554, name: 'Buenos Aires', code: 'B', countryId: 10 },
  { id: 560, name: 'Entre Ríos', code: 'E', countryId: 10 },
  { id: 570, name: 'Santiago Del Estero', code: 'G', countryId: 10 },
  { id: 571, name: 'Tierra del Fuego', code: 'V', countryId: 10 },
];
const idsWithStates = { ...ids, arStates };
const withState = { ...customer, stateId: 553 };

test('matchArStateId: la provincia de ARCA a la provincia de Odoo', () => {
  assert.equal(matchArStateId('CIUDAD AUTONOMA BUENOS AIRES', arStates), 553);
  assert.equal(matchArStateId('CAPITAL FEDERAL', arStates), 553);
  assert.equal(matchArStateId('BUENOS AIRES', arStates), 554);
  assert.equal(matchArStateId('ENTRE RIOS', arStates), 560);
  assert.equal(matchArStateId('SANTIAGO DEL ESTERO', arStates), 570);
  assert.equal(matchArStateId('TIERRA DEL FUEGO, ANTARTIDA E ISLAS DEL ATLANTICO SUR', arStates), 571);
  assert.equal(matchArStateId('', arStates), null);
  assert.equal(matchArStateId('NARNIA', arStates), null);
});

test('buildPartnerVals: provincia y país', () => {
  const vals = buildPartnerVals(withState, idsWithStates);
  assert.equal(vals.state_id, 553);
  assert.equal(vals.country_id, 10);
  assert.equal(buildPartnerVals(customer, idsWithStates).state_id, undefined);
});

test('partnerUpdate: la provincia elegida se guarda si cambia', () => {
  const existing = { name: 'Muebles SA', email: 'compras@muebles.com', phone: '1', street: 'Av. Siempreviva 742', city: 'CABA', zip: '1428', l10n_ar_afip_responsibility_type_id: [1, 'RI'] };
  assert.deepEqual(partnerUpdate({ ...existing, state_id: false, country_id: false }, withState, idsWithStates), { state_id: 553, country_id: 10 });
  assert.deepEqual(partnerUpdate({ ...existing, state_id: [554, 'Buenos Aires'], country_id: [10, 'Argentina'] }, withState, idsWithStates), { state_id: 553 });
  assert.equal(partnerUpdate({ ...existing, state_id: [553, 'CABA'], country_id: [10, 'Argentina'] }, withState, idsWithStates), null);
});

test('buildPartnerVals: CUIT con datos de ARCA queda listo para Factura A', () => {
  const vals = buildPartnerVals(customer, ids);
  assert.equal(vals.vat, '30712345671');
  assert.equal(vals.l10n_latam_identification_type_id, 4);
  assert.equal(vals.l10n_ar_afip_responsibility_type_id, 1);
  assert.equal(vals.street, 'Av. Siempreviva 742');
});

test('buildPartnerVals: DNI → consumidor final', () => {
  const vals = buildPartnerVals({ ...customer, docNumber: '30123456', afipResponsibility: null, fromArca: false }, ids);
  assert.equal(vals.l10n_latam_identification_type_id, 5);
  assert.equal(vals.l10n_ar_afip_responsibility_type_id, 5);
});

test('partnerUpdate: ARCA pisa razón social, domicilio y condición; email cambia si es distinto; teléfono solo si faltaba', () => {
  const existing = { name: 'MUEBLES', email: 'viejo@x.com', phone: '111', street: '', l10n_ar_afip_responsibility_type_id: [5, 'CF'] };
  const update = partnerUpdate(existing, customer, ids);
  assert.equal(update.name, 'Muebles SA');
  assert.equal(update.email, 'compras@muebles.com');
  assert.equal(update.l10n_ar_afip_responsibility_type_id, 1);
  assert.equal(update.phone, undefined);
  assert.equal(partnerUpdate({ ...existing, name: 'Muebles SA', email: 'compras@muebles.com', street: 'Av. Siempreviva 742', city: 'CABA', zip: '1428', l10n_ar_afip_responsibility_type_id: [1, 'RI'] }, customer, ids), null);
});

test('buildOdooOrderLines: redondea descuento y precio a 2 decimales (ruido de coma flotante)', () => {
  const lines = [{ productId: 1, qty: 1, basePrice: 1210, status: 'activo' }];
  const [l] = buildOdooOrderLines(lines, { lineDiscountPct: 15.000000000000004, shipping: 0 }, null);
  assert.equal(l.discountPct, 15);
  assert.equal(l.unitPrice, 1000);
});

test('buildOdooOrderLines: precio sin IVA + % de la cascada; envío sin descuento', () => {
  const lines = [
    { productId: 10, qty: 2, basePrice: 12100, status: 'activo' },
    { productId: 11, qty: 1, basePrice: 999, status: 'eliminado' },
  ];
  const result = buildOdooOrderLines(lines, { lineDiscountPct: 23.5, shipping: 6050 }, 45870);
  assert.deepEqual(result, [
    { productId: 10, qty: 2, unitPrice: 10000, discountPct: 23.5 },
    { productId: 45870, qty: 1, unitPrice: 5000, discountPct: 0 },
  ]);
});

test('splitByOrigin y pickupLabelFor', () => {
  const lines = [
    { lineId: 'L1', origin: 'stock', delivery: 'ahora', status: 'activo' },
    { lineId: 'L2', origin: 'rolon', delivery: 'retira_otro_local', pickupLocalId: 'AL', status: 'activo' },
    { lineId: 'L3', origin: 'rolon', delivery: 'envio', status: 'eliminado' },
  ];
  const { local, rolon } = splitByOrigin(lines);
  assert.deepEqual(local.map((l) => l.lineId), ['L1']);
  assert.deepEqual(rolon.map((l) => l.lineId), ['L2']);
  const lomas = DEFAULT_LOCALES[0];
  assert.equal(pickupLabelFor(lines[1], lomas, DEFAULT_LOCALES), 'Retira en Local Alcorta');
  assert.equal(pickupLabelFor({ delivery: 'retira_local' }, lomas, DEFAULT_LOCALES), 'Retira en Local Las Lomas');
  assert.equal(pickupLabelFor({ delivery: 'retira_rolon' }, lomas, DEFAULT_LOCALES), 'Retira en Rolón');
  assert.equal(pickupLabelFor({ delivery: 'ahora' }, lomas, DEFAULT_LOCALES), null);
});

// ---- planOdooOrders: un pedido de Odoo por depósito de origen ----

const lomas = DEFAULT_LOCALES[0];
const line = (lineId, origin, delivery, extra = {}) => ({
  lineId, productId: Number(lineId.slice(1)) + 100, qty: 1, basePrice: 1210, origin, delivery, status: 'activo', ...extra,
});
const totals = (shipping = 0) => ({ lineDiscountPct: 15, shipping });

test('planOdooOrders: solo local → un grupo con el depósito del local', () => {
  const plan = planOdooOrders({
    lines: [line('L1', 'stock', 'ahora'), line('L2', 'exhibicion', 'retira_local')],
    totals: totals(), locale: lomas, settings: DEFAULT_SETTINGS, shippingProductId: null,
  });
  assert.equal(plan.length, 1);
  assert.equal(plan[0].group, 'local');
  assert.equal(plan[0].warehouseId, 1);
  assert.deepEqual(plan[0].lines.map((l) => l.lineId), ['L1', 'L2']);
  assert.deepEqual(plan[0].odooLines, [
    { productId: 101, qty: 1, unitPrice: 1000, discountPct: 15 },
    { productId: 102, qty: 1, unitPrice: 1000, discountPct: 15 },
  ]);
});

test('planOdooOrders: solo Rolón → un grupo con el depósito de Rolón', () => {
  const plan = planOdooOrders({
    lines: [line('L1', 'rolon', 'retira_rolon')], totals: totals(), locale: lomas, settings: DEFAULT_SETTINGS, shippingProductId: null,
  });
  assert.deepEqual(plan.map((g) => [g.group, g.warehouseId]), [['rolon', 28]]);
});

test('planOdooOrders: mixto con envío en una línea de Rolón → local primero, el envío va al grupo de Rolón', () => {
  const plan = planOdooOrders({
    lines: [line('L1', 'stock', 'ahora'), line('L2', 'rolon', 'envio'), line('L3', 'stock', 'retira_local', { status: 'eliminado' })],
    totals: totals(6050), locale: lomas, settings: DEFAULT_SETTINGS, shippingProductId: 45870,
  });
  assert.deepEqual(plan.map((g) => [g.group, g.warehouseId]), [['local', 1], ['rolon', 28]]);
  assert.deepEqual(plan[0].lines.map((l) => l.lineId), ['L1']);
  assert.equal(plan[0].odooLines.length, 1);
  assert.deepEqual(plan[1].odooLines, [
    { productId: 102, qty: 1, unitPrice: 1000, discountPct: 15 },
    { productId: 45870, qty: 1, unitPrice: 5000, discountPct: 0 },
  ]);
});

test('planOdooOrders: envío en una línea del local → el costo va al grupo local', () => {
  const plan = planOdooOrders({
    lines: [line('L1', 'stock', 'envio'), line('L2', 'rolon', 'retira_rolon')],
    totals: totals(1210), locale: lomas, settings: DEFAULT_SETTINGS, shippingProductId: 45870,
  });
  assert.equal(plan[0].odooLines.at(-1).productId, 45870);
  assert.equal(plan[1].odooLines.some((l) => l.productId === 45870), false);
});

test('planOdooOrders: sin línea de envío pero con costo → al primer grupo; sin producto de envío no se agrega', () => {
  const lines = [line('L1', 'rolon', 'retira_rolon')];
  const withId = planOdooOrders({ lines, totals: totals(1210), locale: lomas, settings: DEFAULT_SETTINGS, shippingProductId: 45870 });
  assert.equal(withId[0].odooLines.at(-1).productId, 45870);
  const without = planOdooOrders({ lines, totals: totals(1210), locale: lomas, settings: DEFAULT_SETTINGS, shippingProductId: null });
  assert.equal(without[0].odooLines.length, 1);
});

test('shippingPartnerKindFor: envío > retiro > nada', () => {
  assert.equal(shippingPartnerKindFor([line('L1', 'stock', 'ahora'), line('L2', 'rolon', 'envio')]), 'envio');
  assert.equal(shippingPartnerKindFor([line('L1', 'stock', 'ahora'), line('L2', 'stock', 'retira_local')]), 'pickup');
  assert.equal(shippingPartnerKindFor([line('L1', 'rolon', 'retira_otro_local', { pickupLocalId: 'AL' })]), 'pickup');
  assert.equal(shippingPartnerKindFor([line('L1', 'stock', 'ahora')]), null);
});

// ---- Primer tramo (PICK) en 2 pasos ----
// En este Odoo 16 el move del PICK NO tiene sale_line_id: solo el del OUT lo
// tiene, y apunta al PICK por move_orig_ids (verificado en solo lectura).

const outMove = (id, saleLineId, origIds, extra = {}) => ({
  id, sale_line_id: [saleLineId, 'x'], move_orig_ids: origIds, picking_id: [900, 'LL/OUT'], state: 'waiting', ...extra,
});
const pickMove = (id, extra = {}) => ({
  id, sale_line_id: false, move_orig_ids: [], picking_id: [800, 'LL/PICK'], location_id: [8, 'LL/Stock'], state: 'assigned', ...extra,
});

test('firstLegMoves: los moves del PICK heredan el sale_line_id del OUT; en 1 paso el move de la línea es el primer tramo', () => {
  const lineMoves = [outMove(11, 71, [21]), outMove(12, 72, [22, 23]), { ...outMove(13, 73, []), location_id: [8, 'LL/Stock'] }, outMove(14, 74, [24], { state: 'cancel' })];
  const origMoves = [pickMove(21), pickMove(22, { state: 'done' }), pickMove(23), pickMove(24)];
  const result = firstLegMoves(lineMoves, origMoves);
  assert.deepEqual(result.map((m) => [m.id, m.sale_line_id[0]]), [[21, 71], [22, 72], [23, 72], [13, 73]]);
});

function fakeOdoo(responses) {
  const calls = [];
  const odoo = {
    read: async (model, method, args, kwargs) => {
      calls.push(['read', model, method, args, kwargs]);
      return responses(model, method, args) ?? [];
    },
    write: async (model, method, args, kwargs) => {
      calls.push(['write', model, method, args, kwargs]);
      return true;
    },
  };
  return { odoo, calls };
}

test('alignFirstLegMoves: re-apunta solo el move del PICK de la línea de Exhibición', async () => {
  const { odoo, calls } = fakeOdoo((model, method, args) => {
    if (model === 'stock.move' && method === 'search_read' && args[0][0][0] === 'sale_line_id') {
      return [outMove(11, 71, [21]), outMove(12, 72, [22])];
    }
    if (model === 'stock.move' && method === 'read') return [pickMove(21), pickMove(22, { location_id: [324, 'LL/Exhibicion'] })];
    return [];
  });
  const plan = await alignFirstLegMoves([{ odooLineId: 71, locationId: 324 }, { odooLineId: 72, locationId: 324 }], odoo);
  assert.deepEqual(plan, [{ moveId: 21, pickingId: 800, locationId: 324 }]);
  const writes = calls.filter((c) => c[0] === 'write').map((c) => [c[1], c[2], c[3]]);
  assert.deepEqual(writes, [
    ['stock.picking', 'do_unreserve', [[800]]],
    ['stock.move', 'write', [[21], { location_id: 324 }]],
    ['stock.picking', 'action_assign', [[800]]],
  ]);
});

test('alignFirstLegMoves: sin ítems no llama a Odoo', async () => {
  const { odoo, calls } = fakeOdoo(() => []);
  assert.deepEqual(await alignFirstLegMoves([], odoo), []);
  assert.equal(calls.length, 0);
});

test('findSaleOrdersByRef: busca por referencia, depósito y equipo, sin los cancelados', async () => {
  const { odoo, calls } = fakeOdoo(() => [{ id: 9000, name: 'S1', state: 'draft' }]);
  const found = await findSaleOrdersByRef({ clientOrderRef: 'LL-0001', warehouseId: 28, teamId: 6 }, odoo);
  assert.deepEqual(found, [{ id: 9000, name: 'S1', state: 'draft' }]);
  assert.deepEqual(calls[0].slice(1, 4), ['sale.order', 'search_read', [[
    ['client_order_ref', '=', 'LL-0001'], ['warehouse_id', '=', 28], ['team_id', '=', 6], ['state', '!=', 'cancel'],
  ]]]);
});

test('readOrderStates: lee nombre y estado de los pedidos', async () => {
  const { odoo, calls } = fakeOdoo(() => [{ id: 9000, name: 'S1', state: 'sale' }]);
  assert.deepEqual(await readOrderStates([9000], odoo), [{ id: 9000, name: 'S1', state: 'sale' }]);
  assert.deepEqual(calls[0].slice(1, 4), ['sale.order', 'read', [[9000]]]);
});

test('planOdooOrders: la subida al domicilio va justo después del envío, mismo grupo, sin IVA y sin descuento', () => {
  const plan = planOdooOrders({
    lines: [line('L1', 'stock', 'ahora'), line('L2', 'rolon', 'envio')],
    totals: { ...totals(6050), homeService: 6050 }, locale: lomas, settings: DEFAULT_SETTINGS,
    shippingProductId: 45870, homeServiceProductId: 57070,
  });
  assert.deepEqual(plan[1].odooLines.slice(-2), [
    { productId: 45870, qty: 1, unitPrice: 5000, discountPct: 0 },
    { productId: 57070, qty: 1, unitPrice: 5000, discountPct: 0 },
  ]);
  assert.equal(plan[0].odooLines.length, 1);
  const none = planOdooOrders({
    lines: [line('L2', 'rolon', 'envio')], totals: totals(6050), locale: lomas, settings: DEFAULT_SETTINGS,
    shippingProductId: 45870, homeServiceProductId: 57070,
  });
  assert.equal(none[0].odooLines.some((l) => l.productId === 57070), false);
});

test('buildOdooOrderLines: venta interna → precio con IVA y sin impuestos (también el envío)', () => {
  const lines = [{ lineId: 'L1', productId: 1, qty: 2, basePrice: 1210, status: 'activo' }];
  assert.deepEqual(buildOdooOrderLines(lines, { lineDiscountPct: 15, shipping: 2420 }, 9, { internal: true }), [
    { productId: 1, qty: 2, unitPrice: 1210, discountPct: 15, taxIds: [] },
    { productId: 9, qty: 1, unitPrice: 2420, discountPct: 0, taxIds: [] },
  ]);
  const [fiscal] = buildOdooOrderLines(lines, { lineDiscountPct: 15, shipping: 0 }, null);
  assert.equal(fiscal.unitPrice, 1000);
  assert.ok(!('taxIds' in fiscal));
});

test('deliveryNoteFor: envío, retiro o nada (se lo lleva ahora); sin repetir', () => {
  const lomas = DEFAULT_LOCALES[0];
  const l = (delivery, extra = {}) => ({ delivery, status: 'activo', ...extra });
  assert.equal(deliveryNoteFor([l('ahora')], lomas, DEFAULT_LOCALES), null);
  assert.equal(deliveryNoteFor([l('envio'), l('envio')], lomas, DEFAULT_LOCALES), 'Envío a domicilio');
  assert.equal(deliveryNoteFor([l('ahora'), l('retira_local')], lomas, DEFAULT_LOCALES), 'Retira en Local Las Lomas');
  assert.equal(deliveryNoteFor([l('retira_otro_local', { pickupLocalId: 'AL' }), l('envio')], lomas, DEFAULT_LOCALES), 'Envío a domicilio · Retira en Local Alcorta');
  assert.equal(deliveryNoteFor([l('envio', { status: 'eliminado' })], lomas, DEFAULT_LOCALES), null);
});

test('orderNoteFor: entrega, vendedor y lo que se fabrica (30 días)', () => {
  const lomas = DEFAULT_LOCALES[0];
  const l = (delivery, extra = {}) => ({ delivery, status: 'activo', sku: 'A', ...extra });
  assert.equal(orderNoteFor([l('ahora')], { sellerName: 'Juan' }, lomas, DEFAULT_LOCALES), 'Vendedor: Juan');
  assert.equal(
    orderNoteFor([l('envio', { sku: 'MESA1', toManufacture: true }), l('envio', { sku: 'SILLA2', toManufacture: true }), l('retira_local')], { sellerName: 'Ana' }, lomas, DEFAULT_LOCALES),
    'Envío a domicilio · Retira en Local Las Lomas · Vendedor: Ana · A fabricar (30 días): MESA1, SILLA2',
  );
  assert.equal(orderNoteFor([l('ahora')], {}, lomas, DEFAULT_LOCALES), null);
});

const cajaInternaBelgrano = { id: 66, type: 'cash', default_account_id: [365, 'Caja Interna Belgrano'] };
const recibosLine = { id: 118, payment_type: 'inbound', payment_account_id: [301, 'Recibos pendientes'] };
const directLine = (id) => ({ id, payment_type: 'inbound', payment_account_id: [365, 'Caja Interna Belgrano'] });

test('pickDirectMethodLine: en caja, la línea entrante con la cuenta de la caja', () => {
  const outbound = { id: 119, payment_type: 'outbound', payment_account_id: [365, 'x'] };
  assert.equal(pickDirectMethodLine(cajaInternaBelgrano, [recibosLine, directLine(140), outbound]), 140);
});

test('pickDirectMethodLine: banco nunca es directo', () => {
  assert.equal(pickDirectMethodLine({ ...cajaInternaBelgrano, type: 'bank' }, [recibosLine, directLine(140)]), null);
});

test('pickDirectMethodLine: sin línea directa → null', () => {
  assert.equal(pickDirectMethodLine(cajaInternaBelgrano, [recibosLine]), null);
});

test('pickDirectMethodLine: dos directas → la de id menor', () => {
  assert.equal(pickDirectMethodLine(cajaInternaBelgrano, [directLine(150), directLine(140)]), 140);
});

test('findDirectPaymentMethodLineId: una caja sin línea directa no queda cacheada (administración la configura y se usa enseguida)', async () => {
  let lines = [recibosLine];
  const read = async (model) => (model === 'account.journal' ? [{ id: 9066, ...cajaInternaBelgrano, id: 9066 }] : lines);
  assert.equal(await findDirectPaymentMethodLineId(9066, read), null);
  lines = [recibosLine, directLine(140)];
  assert.equal(await findDirectPaymentMethodLineId(9066, read), 140);
});

import { findAccountIdsByCode, journalDefaultAccountIds, findEntryByRef, createPostedEntry } from '../posOdoo.mjs';

test('cierre de caja en Odoo: cuentas por código (no deprecadas), cuenta de cada diario y asiento por ref exacta', async () => {
  const calls = [];
  const read = async (model, method, args, kwargs) => {
    calls.push([model, method, args[0]]);
    if (model === 'account.account') return [{ id: 185, code: '5.3.1.01.120' }];
    if (model === 'account.journal') return [{ id: 66, default_account_id: [900, 'Caja Interna Belgrano'] }, { id: 7, default_account_id: false }];
    return [{ id: 5, name: 'CIB/2026/01200', state: 'posted' }];
  };
  assert.deepEqual(await findAccountIdsByCode(['5.3.1.01.120'], read), { '5.3.1.01.120': 185 });
  assert.deepEqual(calls[0][2], [['code', 'in', ['5.3.1.01.120']], ['deprecated', '=', false]]);
  assert.deepEqual(await journalDefaultAccountIds([66, 7], read), { 66: 900 });
  assert.deepEqual(await findEntryByRef('POS caja S1 · gasto:g1', read), { id: 5, name: 'CIB/2026/01200', state: 'posted' });
  assert.deepEqual(calls[2][2], [['ref', '=', 'POS caja S1 · gasto:g1'], ['move_type', '=', 'entry'], ['state', '!=', 'cancel']]);
});

test('createPostedEntry: asiento manual en el diario, publicado', async () => {
  const writes = [];
  const write = async (model, method, args) => { writes.push([model, method, args]); return method === 'create' ? 77 : true; };
  const read = async () => [{ id: 77, name: 'CIB/2026/01201', state: 'posted' }];
  const res = await createPostedEntry({ journalId: 66, date: '2026-12-02', ref: 'POS caja S1 · gasto:g1', lines: [
    { accountId: 185, name: 'Gasto Librería', debit: 5, credit: 0 }, { accountId: 900, name: 'Gasto Librería', debit: 0, credit: 5 },
  ] }, { write, read, auth: async () => {} });
  assert.deepEqual(writes, [
    ['account.move', 'create', [{ move_type: 'entry', journal_id: 66, date: '2026-12-02', ref: 'POS caja S1 · gasto:g1', line_ids: [
      [0, 0, { account_id: 185, name: 'Gasto Librería', debit: 5, credit: 0 }], [0, 0, { account_id: 900, name: 'Gasto Librería', debit: 0, credit: 5 }],
    ] }]],
    ['account.move', 'action_post', [[77]]],
  ]);
  assert.deepEqual(res, { id: 77, name: 'CIB/2026/01201', state: 'posted' });
});

test('pickDirectMethodLine: saliente → la línea saliente con la cuenta de la caja', () => {
  const outbound = { id: 154, payment_type: 'outbound', payment_account_id: [365, 'x'] };
  const outboundPending = { id: 119, payment_type: 'outbound', payment_account_id: [999, 'Pagos pendientes'] };
  assert.equal(pickDirectMethodLine(cajaInternaBelgrano, [directLine(140), outboundPending, outbound], 'outbound'), 154);
});


// ---- Cotización USD en Odoo ----
const noAuth = async () => {};
const fakeRates = (rows) => {
  const calls = { read: [], write: [] };
  return {
    calls,
    read: async (model, method, args, kw) => { calls.read.push({ model, method, args, kw }); return rows; },
    write: async (model, method, args) => { calls.write.push({ model, method, args }); return 77; },
    auth: noAuth,
  };
};

test('readOdooUsdRate: sin resultados devuelve null', async () => {
  const io = fakeRates([]);
  assert.equal(await readOdooUsdRate('2026-12-09', io.read), null);
  assert.equal(USD_CURRENCY_ID, 2);
  assert.deepEqual(io.calls.read[0].args[0], [['currency_id', '=', 2], ['name', '=', '2026-12-09'], ['company_id', '=', 1]]);
});

test('readOdooUsdRate: devuelve inverse_company_rate', async () => {
  const io = fakeRates([{ id: 5, inverse_company_rate: 1665 }]);
  assert.equal(await readOdooUsdRate('2026-12-09', io.read), 1665);
});

test('writeOdooUsdRate: sin cotización del día crea con los valores exactos y devuelve el id', async () => {
  const io = fakeRates([]);
  assert.equal(await writeOdooUsdRate('2026-12-09', 1665, io), 77);
  assert.deepEqual(io.calls.write, [{
    model: 'res.currency.rate', method: 'create',
    args: [{ currency_id: 2, name: '2026-12-09', company_id: 1, inverse_company_rate: 1665 }],
  }]);
});

test('writeOdooUsdRate: si ya hay una igual no crea y devuelve su id', async () => {
  const io = fakeRates([{ id: 5, inverse_company_rate: 1665 }]);
  assert.equal(await writeOdooUsdRate('2026-12-09', 1665, io), 5);
  assert.equal(io.calls.write.length, 0);
});

test('writeOdooUsdRate: si hay una distinta tira y nunca la pisa', async () => {
  const io = fakeRates([{ id: 5, inverse_company_rate: 1600 }]);
  await assert.rejects(() => writeOdooUsdRate('2026-12-09', 1665, io), /ya tiene otra cotización USD/);
  assert.equal(io.calls.write.length, 0);
});

import { registerInvoicePayment, registerChangePayment } from '../posOdoo.mjs';

const fakeWizard = () => {
  const writes = [];
  const write = async (model, method, args, kwargs) => { writes.push([model, method, args, kwargs]); return method === 'create' ? [33] : true; };
  return { writes, odoo: { write, read: async () => [] } };
};

test('registerInvoicePayment: en pesos sin diferencia → open, sin moneda', async () => {
  const { writes, odoo } = fakeWizard();
  await registerInvoicePayment(400, { journalId: 54, amount: 1000, date: '2026-12-09', memo: 'LL-1 · Efectivo', paymentMethodLineId: 140 }, odoo);
  const context = { active_model: 'account.move', active_ids: [400], active_id: 400 };
  assert.deepEqual(writes, [
    ['account.payment.register', 'create', [[{
      journal_id: 54, amount: 1000, payment_date: '2026-12-09', communication: 'LL-1 · Efectivo', payment_method_line_id: 140, payment_difference_handling: 'open',
    }]], { context }],
    ['account.payment.register', 'action_create_payments', [[33]], { context }],
  ]);
});

test('registerInvoicePayment: en USD con diferencia de cambio → currency_id y reconcile con la cuenta', async () => {
  const { writes, odoo } = fakeWizard();
  await registerInvoicePayment(400, {
    journalId: 71, amount: 30.03, date: '2026-12-09', memo: 'LL-1 · Efectivo USD', currencyId: 2, writeoff: { accountId: 140, label: 'Diferencia de cambio USD' },
  }, odoo);
  assert.deepEqual(writes[0][2][0][0], {
    journal_id: 71, amount: 30.03, payment_date: '2026-12-09', communication: 'LL-1 · Efectivo USD', currency_id: 2,
    payment_difference_handling: 'reconcile', writeoff_account_id: 140, writeoff_label: 'Diferencia de cambio USD',
  });
});

const changeOdoo = ({ existing = null, changeLine = { id: 702 }, usdLine = { id: 601, partner_id: [88, 'Ana'] } } = {}) => {
  const calls = [];
  const read = async (model, method, args) => {
    calls.push(['read', model, args[0]]);
    if (model === 'account.payment') return existing ? [existing] : [];
    const domain = args[0];
    if (domain.some((d) => d[0] === 'payment_id')) return changeLine ? [changeLine] : [];
    return usdLine ? [usdLine] : [];
  };
  const write = async (model, method, args) => { calls.push(['write', model, method, args]); return method === 'create' ? 950 : true; };
  return { calls, odoo: { read, write } };
};
const CHANGE = { partnerId: null, journalId: 54, amount: 16600, date: '2026-12-09', memo: 'LL-0030 · Vuelto en pesos', paymentMethodLineId: 554, invoiceId: 400 };

test('registerChangePayment: pago saliente al cliente en pesos, publicado y conciliado con el cobro USD', async () => {
  const { calls, odoo } = changeOdoo();
  assert.equal(await registerChangePayment(CHANGE, odoo), 950);
  const writes = calls.filter((c) => c[0] === 'write');
  assert.deepEqual(writes, [
    ['write', 'account.payment', 'create', [{
      payment_type: 'outbound', partner_type: 'customer', partner_id: 88, amount: 16600, journal_id: 54, date: '2026-12-09',
      ref: 'LL-0030 · Vuelto en pesos', payment_method_line_id: 554,
    }]],
    ['write', 'account.payment', 'action_post', [[950]]],
    ['write', 'account.move.line', 'reconcile', [[601, 702]]],
  ]);
  const usdRead = calls.find((c) => c[0] === 'read' && c[1] === 'account.move.line' && !c[2].some((d) => d[0] === 'payment_id'));
  assert.deepEqual(usdRead[2], [
    ['matched_debit_ids.debit_move_id.move_id', '=', 400], ['account_id.account_type', '=', 'asset_receivable'],
    ['reconciled', '=', false], ['parent_state', '=', 'posted'], ['currency_id', '=', 20],
  ]);
  const paymentRead = calls.find((c) => c[0] === 'read' && c[1] === 'account.payment');
  assert.deepEqual(paymentRead[2], [
    ['ref', '=', 'LL-0030 · Vuelto en pesos'], ['journal_id', '=', 54], ['payment_type', '=', 'outbound'], ['partner_type', '=', 'customer'], ['state', '!=', 'cancel'],
  ]);
});

test('registerChangePayment: con partnerId no lo saca del cobro USD', async () => {
  const { calls, odoo } = changeOdoo();
  await registerChangePayment({ ...CHANGE, partnerId: 12 }, odoo);
  assert.equal(calls.find((c) => c[2] === 'create')[3][0].partner_id, 12);
});

test('registerChangePayment: reintento con el vuelto ya publicado y conciliado → no crea otro', async () => {
  const { calls, odoo } = changeOdoo({ existing: { id: 950, state: 'posted' }, changeLine: null });
  assert.equal(await registerChangePayment(CHANGE, odoo), 950);
  assert.deepEqual(calls.filter((c) => c[0] === 'write'), []);
});

test('registerChangePayment: sin cobro USD abierto en la factura → tira sin crear nada', async () => {
  const { calls, odoo } = changeOdoo({ usdLine: null });
  await assert.rejects(() => registerChangePayment(CHANGE, odoo), /cobro en dólares/);
  assert.deepEqual(calls.filter((c) => c[0] === 'write'), []);
});

test('registerInvoicePayment: devuelve el id del pago encontrado por memo', async () => {
  const reads = [];
  const odoo = {
    write: async (model, method) => (method === 'create' ? [33] : true),
    read: async (model, method, args, kwargs) => { reads.push([model, method, args, kwargs]); return [{ id: 777 }]; },
  };
  assert.equal(await registerInvoicePayment(400, { journalId: 35, amount: 600, date: '2026-12-15', memo: 'BL-0019 · Transferencia 2' }, odoo), 777);
  assert.equal(reads.length, 1);
  assert.equal(reads[0][0], 'account.payment');
  assert.deepEqual(reads[0][2][0].filter((d) => d[0] === 'ref' || d[0] === 'journal_id'), [['ref', '=', 'BL-0019 · Transferencia 2'], ['journal_id', '=', 35]]);
  const none = { write: odoo.write, read: async () => [] };
  assert.equal(await registerInvoicePayment(400, { journalId: 35, amount: 600, date: '2026-12-15', memo: 'X' }, none), null);
});

// ---- Aviso de transferencia pendiente en los remitos ----
import { setPickingWarning, PICKING_WARNING } from '../posOdoo.mjs';

test('setPickingWarning: agrega la línea una sola vez y la saca dejando el resto de la nota', async () => {
  assert.equal(PICKING_WARNING, 'TRANSFERENCIA PENDIENTE – NO ENTREGAR');
  const notes = new Map([[1, '<p>Retira en Local Belgrano · Vendedor: Ana</p>'], [2, false]]);
  const { odoo, calls } = fakeOdoo((model, method, args) => {
    if (model === 'stock.picking' && method === 'search_read') {
      assert.deepEqual(args[0], [['origin', 'in', ['S9000', 'S9001']], ['state', 'not in', ['done', 'cancel']]]);
      return [...notes].map(([id, note]) => ({ id, note }));
    }
    return [];
  });
  const write = odoo.write;
  odoo.write = async (model, method, args, kwargs) => {
    if (model === 'stock.picking' && method === 'write') for (const id of args[0]) notes.set(id, args[1].note);
    return write(model, method, args, kwargs);
  };
  await setPickingWarning(['S9000', 'S9001'], true, odoo);
  assert.equal(notes.get(1), `<p>${PICKING_WARNING}</p><p>Retira en Local Belgrano · Vendedor: Ana</p>`);
  assert.equal(notes.get(2), `<p>${PICKING_WARNING}</p>`);
  const writes = () => calls.filter((c) => c[0] === 'write').length;
  const before = writes();
  await setPickingWarning(['S9000', 'S9001'], true, odoo);
  assert.equal(writes(), before, 'ya está: no escribe de nuevo');
  // Odoo puede devolver la raya escapada.
  notes.set(2, '<p>TRANSFERENCIA PENDIENTE &ndash; NO ENTREGAR</p><p>Envío a domicilio</p>');
  await setPickingWarning(['S9000', 'S9001'], false, odoo);
  assert.equal(notes.get(1), '<p>Retira en Local Belgrano · Vendedor: Ana</p>');
  assert.equal(notes.get(2), '<p>Envío a domicilio</p>');
  const after = writes();
  await setPickingWarning(['S9000', 'S9001'], false, odoo);
  assert.equal(writes(), after, 'sin la línea: no escribe');
  await setPickingWarning([], true, odoo);
  assert.equal(calls.filter((c) => c[0] === 'read').length, 4, 'sin pedidos no consulta Odoo');
});

test('setPickingWarning: reconoce la línea aunque Odoo le agregue atributos al párrafo (<p style="...">)', async () => {
  const styled = `<p style="margin:0px 0 16px 0;">${PICKING_WARNING}</p><p>Envío a domicilio</p>`;
  const notes = new Map([[1, styled], [2, '<pre>nada</pre>']]);
  const { odoo, calls } = fakeOdoo((model, method) => (model === 'stock.picking' && method === 'search_read' ? [...notes].map(([id, note]) => ({ id, note })) : []));
  const write = odoo.write;
  odoo.write = async (model, method, args, kwargs) => {
    if (model === 'stock.picking' && method === 'write') for (const id of args[0]) notes.set(id, args[1].note);
    return write(model, method, args, kwargs);
  };
  await setPickingWarning(['S9000'], true, odoo);
  assert.equal(notes.get(1), styled, 'ya la tiene: no la agrega de nuevo');
  assert.deepEqual(calls.filter((c) => c[0] === 'write').map((c) => c[3][0]), [[2]]);
  await setPickingWarning(['S9000'], false, odoo);
  assert.equal(notes.get(1), '<p>Envío a domicilio</p>');
  assert.equal(notes.get(2), '<pre>nada</pre>');
});
