import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  confirmPosOrder, pairOdooLineIds, invoicingEnabledFor, invoicePosOrder, annulPosOrder, annulDeps as defaultAnnulDeps, claimAndConfirmPos, runPostConfirmSteps, odooPricelistId, planInvoicePayments, payInvoiceStep, cambioTransferAmount, refundBoxOf, refundCashStep,
} from '../posConfirm.mjs';
import { DEFAULT_LOCALES, DEFAULT_SETTINGS, DEFAULT_PAYMENT_METHODS, DEFAULT_PAYMENT_JOURNALS } from '../posConfig.mjs';
import { annulOrderReleasingGifts } from '../posGiftCardsService.mjs';

const ctx = {
  locale: DEFAULT_LOCALES[0], locales: DEFAULT_LOCALES, settings: DEFAULT_SETTINGS,
  methodsById: new Map(DEFAULT_PAYMENT_METHODS.map((m) => [m.id, m])),
};

const baseOrder = () => ({
  id: 'o1', number: 'LL-0001', localId: 'LL', status: 'pendiente', wantsInvoice: false, odooOrders: [], odooOrderId: null,
  customer: { docNumber: '30123456', name: 'Ana', phone: '1155556666', email: 'a@b.com' },
  payments: [{ methodId: 'efectivo', detailId: null, amount: null }],
  totals: { lineDiscountPct: 15, shipping: 0, total: 2057 },
  shipping: null,
  lines: [
    { lineId: 'L1', productId: 10, sku: 'A', qty: 1, basePrice: 1210, origin: 'stock', delivery: 'ahora', status: 'activo' },
    { lineId: 'L2', productId: 11, sku: 'B', qty: 1, basePrice: 1210, origin: 'rolon', delivery: 'retira_local', status: 'activo' },
  ],
});

function fakeDeps(overrides = {}) {
  const calls = [];
  const rec = (name, result) => async (...args) => {
    calls.push([name, ...structuredClone(args)]);
    return typeof result === 'function' ? result(...args) : result;
  };
  let nextOrderId = 9000;
  const lineIdsByOrder = { 9000: [71], 9001: [72, 73] };
  const deps = {
    findOrCreatePosPartner: rec('partner', 500),
    findPaymentMethodId: rec('paymentMethod', 5),
    findProductIdBySku: rec('productBySku', 45870),
    createChildPartner: rec('childPartner', 600),
    findChildPartner: rec('findChild', null),
    createSaleOrder: rec('createSaleOrder', () => nextOrderId++),
    saveOdooOrders: rec('saveOdooOrders'),
    readOrderLineIds: rec('readOrderLineIds', (id) => lineIdsByOrder[id]),
    saveOdooLineIds: rec('saveOdooLineIds'),
    confirmSaleOrder: rec('confirmSaleOrder'),
    findSaleOrdersByRef: rec('findByRef', []),
    readOrderStates: rec('orderStates', (ids) => ids.map((id) => ({ id, name: `S${id}`, state: 'draft' }))),
    clearPostConfirmPending: rec('clearPending'),
    markOrderConfirmed: rec('markOrderConfirmed'),
    getOrder: rec('getOrder', () => ({ id: 'o1', status: 'confirmado' })),
    alignFirstLegMoves: rec('alignFirstLegMoves', []),
    validateTwoStep: rec('validateTwoStep', { delivered: [71] }),
    markLinesDelivered: rec('markLinesDelivered'),
    setOrderWarning: rec('setOrderWarning'),
    invoice: rec('invoice', { status: 'skipped' }),
    ...overrides,
  };
  return { deps, calls };
}

const named = (calls, name) => calls.filter((c) => c[0] === name);
const indexOf = (calls, name, n = 0) => calls.findIndex((c) => c === named(calls, name)[n]);

test('pairOdooLineIds: asigna en orden y avisa si Odoo devolvió menos', () => {
  const lines = baseOrder().lines;
  assert.deepEqual(pairOdooLineIds(lines, [71, 72]).map((l) => l.odooLineId), [71, 72]);
  assert.throws(() => pairOdooLineIds(lines, [71]), /devolvió 1 líneas/);
});

test('confirmPosOrder: venta mixta → 2 pedidos (local 1, después Rolón 28), mismo equipo y referencia', async () => {
  const { deps, calls } = fakeDeps();
  await confirmPosOrder(baseOrder(), 'Caja Lomas', ctx, deps);
  const payloads = named(calls, 'createSaleOrder').map((c) => c[1]);
  assert.deepEqual(payloads.map((p) => p.warehouse_id), [1, 28]);
  assert.deepEqual(payloads.map((p) => p.team_id), [6, 6]);
  assert.deepEqual(payloads.map((p) => p.client_order_ref), ['LL-0001', 'LL-0001']);
  assert.deepEqual(payloads.map((p) => p.payment_method_ids), [5, 5]);
  assert.deepEqual(payloads.map((p) => p.pricelist_id), [314, 314]);
  assert.equal(payloads[0].order_line.length, 1);
  assert.equal(payloads[0].order_line[0][2].price_unit, 1000);
  assert.equal(payloads[0].order_line[0][2].discount, 15);
  assert.equal(payloads[0].order_line[0][2].product_id, 10);
  assert.equal(payloads[1].order_line[0][2].product_id, 11);
  // Local todo "ahora": entrega al propio cliente. Rolón retira en el local.
  assert.equal(payloads[0].partner_shipping_id, 500);
  assert.equal(payloads[1].partner_shipping_id, 600);
  assert.equal(named(calls, 'childPartner')[0][1].name, 'Ana — Retira en Local Las Lomas');
  // Cada pedido se guarda ANTES de crear el siguiente.
  assert.deepEqual(named(calls, 'saveOdooOrders').map((c) => c[2]), [
    [{ group: 'local', odooOrderId: 9000, odooOrderName: null }],
    [{ group: 'local', odooOrderId: 9000, odooOrderName: null }, { group: 'rolon', odooOrderId: 9001, odooOrderName: null }],
  ]);
  assert.ok(indexOf(calls, 'saveOdooOrders', 0) < indexOf(calls, 'createSaleOrder', 1));
  // Líneas emparejadas por grupo y guardadas una vez.
  assert.equal(named(calls, 'saveOdooLineIds').length, 1);
  assert.deepEqual(named(calls, 'saveOdooLineIds')[0][2].map((l) => [l.lineId, l.odooLineId]), [['L1', 71], ['L2', 72]]);
  assert.deepEqual(named(calls, 'confirmSaleOrder').map((c) => c[1]), [9000, 9001]);
  assert.deepEqual(named(calls, 'markOrderConfirmed')[0][2], {
    odooOrders: [{ group: 'local', odooOrderId: 9000, odooOrderName: 'S9000' }, { group: 'rolon', odooOrderId: 9001, odooOrderName: 'S9001' }],
    user: 'Caja Lomas',
  });
  assert.equal(named(calls, 'setOrderWarning').length, 0);
});

test('confirmPosOrder: reintento con el pedido local ya creado crea SOLO el de Rolón (Review Focus #5)', async () => {
  const { deps, calls } = fakeDeps({ createSaleOrder: async (vals) => { calls.push(['createSaleOrder', vals]); return 9001; } });
  const order = { ...baseOrder(), status: 'error', odooOrders: [{ group: 'local', odooOrderId: 9000, odooOrderName: null }], odooOrderId: 9000 };
  await confirmPosOrder(order, 'Reintento', ctx, deps);
  const created = named(calls, 'createSaleOrder');
  assert.equal(created.length, 1);
  assert.equal(created[0][1].warehouse_id, 28);
  assert.deepEqual(named(calls, 'saveOdooOrders').map((c) => c[2]), [
    [{ group: 'local', odooOrderId: 9000, odooOrderName: null }, { group: 'rolon', odooOrderId: 9001, odooOrderName: null }],
  ]);
  assert.deepEqual(named(calls, 'confirmSaleOrder').map((c) => c[1]), [9000, 9001]);
});

test('confirmPosOrder: reintento con todo creado y emparejado no crea ni vuelve a leer líneas', async () => {
  const { deps, calls } = fakeDeps();
  const order = {
    ...baseOrder(), status: 'error', odooOrderId: 9000,
    odooOrders: [{ group: 'local', odooOrderId: 9000, odooOrderName: null }, { group: 'rolon', odooOrderId: 9001, odooOrderName: null }],
    lines: baseOrder().lines.map((l, i) => ({ ...l, odooLineId: 71 + i })),
  };
  await confirmPosOrder(order, 'Reintento', ctx, deps);
  assert.equal(named(calls, 'createSaleOrder').length, 0);
  assert.equal(named(calls, 'paymentMethod').length, 0);
  assert.equal(named(calls, 'readOrderLineIds').length, 0);
  assert.equal(named(calls, 'saveOdooLineIds').length, 0);
  assert.deepEqual(named(calls, 'confirmSaleOrder').map((c) => c[1]), [9000, 9001]);
});

test('confirmPosOrder: pedido en Odoo sin detalle de grupos → error, nunca un pedido duplicado', async () => {
  const { deps, calls } = fakeDeps();
  await assert.rejects(confirmPosOrder({ ...baseOrder(), odooOrderId: 9000, odooOrders: [] }, 'Caja', ctx, deps), /ya existe en Odoo/);
  assert.equal(named(calls, 'createSaleOrder').length, 0);
});

test('confirmPosOrder: "ahora" valida PICK y OUT del pedido local desde la ubicación exacta', async () => {
  const { deps, calls } = fakeDeps();
  await confirmPosOrder(baseOrder(), 'Caja', ctx, deps);
  assert.deepEqual(named(calls, 'validateTwoStep')[0].slice(1), [9000, [{ odooLineId: 71, qty: 1, locationId: 8 }]]);
  assert.deepEqual(named(calls, 'markLinesDelivered')[0].slice(1), ['o1', ['L1'], 'Caja']);
  assert.ok(indexOf(calls, 'markOrderConfirmed') < indexOf(calls, 'validateTwoStep'));
});

test('confirmPosOrder: línea de Exhibición → alignFirstLegMoves con la ubicación 324', async () => {
  const { deps, calls } = fakeDeps();
  const order = baseOrder();
  order.lines[0] = { ...order.lines[0], origin: 'exhibicion', delivery: 'retira_local' };
  await confirmPosOrder(order, 'Caja', ctx, deps);
  assert.deepEqual(named(calls, 'alignFirstLegMoves')[0].slice(1), [[{ odooLineId: 71, locationId: 324 }]]);
  assert.equal(named(calls, 'validateTwoStep').length, 0);
});

test('confirmPosOrder: si falla validateTwoStep la venta queda confirmada con aviso', async () => {
  const { deps, calls } = fakeDeps({ validateTwoStep: async () => { throw new Error('sin stock'); } });
  await confirmPosOrder(baseOrder(), 'Caja', ctx, deps);
  assert.ok(named(calls, 'markOrderConfirmed').length);
  assert.equal(named(calls, 'markLinesDelivered').length, 0);
  assert.match(named(calls, 'setOrderWarning')[0][2], /no se pudo validar la entrega en el acto \(sin stock\).*validá PICK y OUT en Odoo/);
});

test('confirmPosOrder: el costo de envío va en el pedido que tiene la línea con envío', async () => {
  const { deps, calls } = fakeDeps();
  const order = baseOrder();
  order.lines[1] = { ...order.lines[1], delivery: 'envio' };
  order.totals = { ...order.totals, shipping: 6050 };
  order.shipping = { street: 'Calle', number: '1', floor: '', city: 'CABA', zip: '1000', phone: '11', notes: '' };
  await confirmPosOrder(order, 'Caja', ctx, deps);
  const [local, rolon] = named(calls, 'createSaleOrder').map((c) => c[1]);
  assert.equal(local.order_line.length, 1);
  assert.deepEqual(rolon.order_line.map((l) => [l[2].product_id, l[2].price_unit, l[2].discount]), [[11, 1000, 15], [45870, 5000, 0]]);
  assert.equal(named(calls, 'childPartner')[0][1].street, 'Calle 1');
  // La línea de envío (73) queda última y no se empareja con ninguna línea de la app.
  assert.deepEqual(named(calls, 'saveOdooLineIds')[0][2].map((l) => l.odooLineId), [71, 72]);
});

test('confirmPosOrder: el tipo de entrega va en la nota de cada pedido y de sus remitos', async () => {
  const { deps, calls } = fakeDeps({ writePickingNotes: async (...args) => { calls.push(['writePickingNotes', ...args]); } });
  const order = baseOrder();
  order.lines.push({ lineId: 'L3', productId: 12, sku: 'C', qty: 1, basePrice: 1210, origin: 'rolon', delivery: 'envio', status: 'activo' });
  order.shipping = { street: 'Calle', number: '1', floor: '', city: 'CABA', zip: '1000', phone: '11', notes: '' };
  await confirmPosOrder(order, 'Caja', ctx, deps);
  const [local, rolon] = named(calls, 'createSaleOrder').map((c) => c[1]);
  // Local: todo "se lo lleva ahora" → sin nota.
  assert.equal(local.note, undefined);
  assert.equal(rolon.note, 'Envío a domicilio · Retira en Local Las Lomas');
  assert.deepEqual(named(calls, 'writePickingNotes').map((c) => c.slice(1)), [[9001, 'Envío a domicilio · Retira en Local Las Lomas']]);
});

test('runPostConfirmSteps: si no se puede escribir la nota del remito → aviso, no tira', async () => {
  const { deps, calls } = fakeDeps({ writePickingNotes: async () => { throw new Error('timeout'); } });
  const order = {
    ...baseOrder(), status: 'confirmado',
    odooOrders: [{ group: 'local', odooOrderId: 9000, odooOrderName: 'S9000' }, { group: 'rolon', odooOrderId: 9001, odooOrderName: 'S9001' }],
  };
  await runPostConfirmSteps(order, 'Caja', ctx, deps);
  assert.match(named(calls, 'setOrderWarning')[0][2], /No se pudo escribir la nota de entrega en los remitos de S9001 \(timeout\)/);
});

test('confirmPosOrder: factura solo si la pidieron y está habilitada', async () => {
  process.env.POS_INVOICING_ENABLED = 'true';
  try {
    const { deps, calls } = fakeDeps();
    await confirmPosOrder({ ...baseOrder(), wantsInvoice: true }, 'Caja', ctx, deps);
    const [, invoiced, locale] = named(calls, 'invoice')[0];
    assert.deepEqual(invoiced.odooOrders.map((o) => o.odooOrderId), [9000, 9001]);
    assert.equal(locale.invoiceJournalId, 32);
    const second = fakeDeps();
    await confirmPosOrder(baseOrder(), 'Caja', ctx, second.deps);
    assert.equal(named(second.calls, 'invoice').length, 0);
  } finally {
    delete process.env.POS_INVOICING_ENABLED;
  }
});

test('invoicingEnabledFor: necesita la variable y el diario del local', () => {
  delete process.env.POS_INVOICING_ENABLED;
  assert.equal(invoicingEnabledFor({ invoiceJournalId: 32 }), false);
  process.env.POS_INVOICING_ENABLED = 'true';
  assert.equal(invoicingEnabledFor({ invoiceJournalId: 32 }), true);
  assert.equal(invoicingEnabledFor({ invoiceJournalId: null }), false);
  delete process.env.POS_INVOICING_ENABLED;
});

// ---- Factura única ----

const invoicedOrder = { id: 'o1', odooOrders: [{ group: 'local', odooOrderId: 9000 }, { group: 'rolon', odooOrderId: 9001 }] };

function invoiceDeps(overrides = {}) {
  const calls = [];
  let invoices = [];
  const deps = {
    findOrderInvoices: async (id) => { calls.push(['find', id]); return invoices; },
    createInvoiceForOrders: async (ids) => { calls.push(['create', ids]); invoices = [{ id: 366, state: 'draft' }]; },
    postInvoice: async (id, journalId) => { calls.push(['post', id, journalId]); return { id, name: 'FA-B 00032-00000001' }; },
    markOrderInvoiced: async (id, saved) => { calls.push(['marked', id, saved]); },
    setInvoiceError: async (id, error) => { calls.push(['error', id, error]); },
    ...overrides,
  };
  return { deps, calls };
}

test('invoicePosOrder: una factura para todos los pedidos, en el diario del local vendedor', async () => {
  const { deps, calls } = invoiceDeps();
  const result = await invoicePosOrder(invoicedOrder, DEFAULT_LOCALES[0], deps);
  assert.deepEqual(result, { status: 'invoiced', invoiceId: 366, invoiceName: 'FA-B 00032-00000001' });
  assert.deepEqual(calls.find((c) => c[0] === 'create'), ['create', [9000, 9001]]);
  assert.deepEqual(calls.find((c) => c[0] === 'post'), ['post', 366, 32]);
  assert.deepEqual(calls.find((c) => c[0] === 'marked'), ['marked', 'o1', { invoiceId: 366, invoiceName: 'FA-B 00032-00000001' }]);
});

test('invoicePosOrder: si ya hay una factura validada en cualquiera de los pedidos, no crea otra', async () => {
  const { deps, calls } = invoiceDeps({
    findOrderInvoices: async (id) => { calls.push(['find', id]); return id === 9001 ? [{ id: 300, state: 'posted', name: 'FA-B 1' }] : []; },
  });
  const result = await invoicePosOrder(invoicedOrder, DEFAULT_LOCALES[0], deps);
  assert.equal(result.status, 'invoiced');
  assert.equal(calls.some((c) => c[0] === 'create' || c[0] === 'post'), false);
});

test('invoicePosOrder: un error se guarda en el pedido y no tira', async () => {
  const { deps, calls } = invoiceDeps({ postInvoice: async () => { throw new Error('AFIP caído'); } });
  const result = await invoicePosOrder(invoicedOrder, DEFAULT_LOCALES[0], deps);
  assert.equal(result.status, 'error');
  assert.match(calls.find((c) => c[0] === 'error')[2], /no se pudo facturar: AFIP caído/);
});

test('confirmPosOrder: grupo todo "ahora" manda partner_shipping_id = partnerId', async () => {
  const { deps, calls } = fakeDeps();
  const order = { ...baseOrder(), lines: [baseOrder().lines[0]] };
  await confirmPosOrder(order, 'Caja', ctx, deps);
  assert.equal(named(calls, 'createSaleOrder')[0][1].partner_shipping_id, 500);
  assert.equal(named(calls, 'childPartner').length, 0);
});

test('confirmPosOrder: contacto de retiro existente se reusa, no se crea otro', async () => {
  const looked = [];
  const { deps, calls } = fakeDeps({ findChildPartner: async (vals) => { looked.push(vals); return 777; } });
  await confirmPosOrder(baseOrder(), 'Caja', ctx, deps);
  assert.equal(named(calls, 'childPartner').length, 0);
  assert.equal(named(calls, 'createSaleOrder')[1][1].partner_shipping_id, 777);
  assert.equal(looked[0].type, 'delivery');
});

test('confirmPosOrder: contacto de retiro inexistente se crea', async () => {
  const { deps, calls } = fakeDeps();
  await confirmPosOrder(baseOrder(), 'Caja', ctx, deps);
  assert.equal(named(calls, 'findChild').length, 1);
  assert.equal(named(calls, 'childPartner').length, 1);
  assert.equal(named(calls, 'createSaleOrder')[1][1].partner_shipping_id, 600);
});

// ---- Anulación ----

function annulDeps(order, overrides = {}) {
  const calls = [];
  const deps = {
    getOrder: async () => order,
    hasDeliveredMoves: async (id) => { calls.push(['delivered?', id]); return false; },
    hasDoneTransfers: async (id) => { calls.push(['done?', id]); return false; },
    findOrderInvoices: async () => [],
    readOrderStates: async (ids) => ids.map((id) => ({ id, name: id === 9000 ? 'S1' : 'S2', state: 'sale' })),
    cancelSaleOrder: async (id) => { calls.push(['cancel', id]); },
    markOrderAnnulled: async (id, user, reason) => { calls.push(['annulled', id, user, reason]); return { ...order, status: 'anulado' }; },
    ...overrides,
  };
  return { deps, calls };
}

const confirmedOrder = () => ({
  ...baseOrder(), status: 'confirmado', odooOrderId: 9000,
  odooOrders: [{ group: 'local', odooOrderId: 9000, odooOrderName: 'S1' }, { group: 'rolon', odooOrderId: 9001, odooOrderName: 'S2' }],
});
const cajero = { name: 'Caja', localId: 'LL' };

test('annulPosOrder: revisa y cancela TODOS los pedidos de Odoo antes de anular', async () => {
  const { deps, calls } = annulDeps(confirmedOrder());
  await annulPosOrder('o1', cajero, 'se arrepintió', deps);
  assert.deepEqual(calls.filter((c) => c[0] === 'cancel').map((c) => c[1]), [9000, 9001]);
  assert.deepEqual(calls.at(-1), ['annulled', 'o1', 'Caja', 'se arrepintió']);
});

test('annulPosOrder: si algo de cualquier pedido ya se movió, no cancela nada', async () => {
  const { deps, calls } = annulDeps(confirmedOrder(), { hasDoneTransfers: async (id) => id === 9001 });
  await assert.rejects(annulPosOrder('o1', cajero, '', deps), /ya se entregó/);
  assert.equal(calls.some((c) => c[0] === 'cancel'), false);
});

test('annulPosOrder: con factura o de otro local no se anula', async () => {
  await assert.rejects(annulPosOrder('o1', cajero, '', annulDeps({ ...confirmedOrder(), invoiceName: 'FA-B 1' }).deps), /factura FA-B 1/);
  await assert.rejects(annulPosOrder('o1', { ...cajero, localId: 'BL' }, '', annulDeps(confirmedOrder()).deps), /acceso/);
});

test('annulPosOrder: con una factura validada en Odoo en cualquiera de los pedidos no se anula', async () => {
  const { deps, calls } = annulDeps(confirmedOrder(), {
    findOrderInvoices: async (id) => (id === 9001 ? [{ id: 300, state: 'posted', name: 'FA-B 00032-1' }] : []),
  });
  await assert.rejects(annulPosOrder('o1', cajero, '', deps), /factura FA-B 00032-1 en Odoo/);
  assert.equal(calls.some((c) => c[0] === 'cancel'), false);
});

test('annulPosOrder: si falla a mitad, avisa qué pedidos ya se cancelaron; el reintento salta los cancelados', async () => {
  const { deps } = annulDeps(confirmedOrder(), {
    cancelSaleOrder: async (id) => { if (id === 9001) throw new Error('timeout'); },
  });
  await assert.rejects(annulPosOrder('o1', cajero, '', deps), /ya se cancelaron en Odoo: S1.*timeout.*[Rr]eintentá/);
  const retry = annulDeps(confirmedOrder(), {
    readOrderStates: async (ids) => ids.map((id) => ({ id, name: id === 9000 ? 'S1' : 'S2', state: id === 9000 ? 'cancel' : 'sale' })),
  });
  await annulPosOrder('o1', cajero, '', retry.deps);
  assert.deepEqual(retry.calls.filter((c) => c[0] === 'cancel').map((c) => c[1]), [9001]);
});

test('annulPosOrder: pedido en error con presupuesto en Odoo → cancela (también draft) y anula', async () => {
  const order = { ...confirmedOrder(), status: 'error', odooOrders: [{ group: 'local', odooOrderId: 9000, odooOrderName: null }] };
  const { deps, calls } = annulDeps(order, {
    readOrderStates: async (ids) => ids.map((id) => ({ id, name: 'S1', state: 'draft' })),
  });
  await annulPosOrder('o1', cajero, 'x', deps);
  assert.deepEqual(calls.filter((c) => c[0] === 'cancel').map((c) => c[1]), [9000]);
  assert.deepEqual(calls.at(-1), ['annulled', 'o1', 'Caja', 'x']);
});

test('annulPosOrder: pedido en error con remitos hechos → rechaza sin cancelar', async () => {
  const order = { ...confirmedOrder(), status: 'error' };
  const { deps, calls } = annulDeps(order, { hasDoneTransfers: async (id) => id === 9000 });
  await assert.rejects(annulPosOrder('o1', cajero, '', deps), /ya se entregó/);
  assert.equal(calls.some((c) => c[0] === 'cancel'), false);
});

test('annulPosOrder: otros estados (pendiente) siguen rechazados', async () => {
  await assert.rejects(annulPosOrder('o1', cajero, '', annulDeps({ ...confirmedOrder(), status: 'pendiente' }).deps), /Solo se anulan/);
});

// ---- Fix round 1: pedidos perdidos, estados, pasos posteriores ----

test('confirmPosOrder: si Odoo ya tiene el pedido del grupo (respuesta perdida), lo adopta en vez de crear otro', async () => {
  const { deps, calls } = fakeDeps({
    findSaleOrdersByRef: async (q) => { calls.push(['findByRef', q]); return q.warehouseId === 28 ? [{ id: 9005, name: 'S9005', state: 'draft' }] : []; },
    readOrderLineIds: async (id) => ({ 9000: [71], 9005: [72] })[id],
  });
  await confirmPosOrder(baseOrder(), 'Caja', ctx, deps);
  assert.deepEqual(named(calls, 'createSaleOrder').map((c) => c[1].warehouse_id), [1]);
  assert.deepEqual(named(calls, 'findByRef').map((c) => c[1]), [
    { clientOrderRef: 'LL-0001', warehouseId: 1, teamId: 6 }, { clientOrderRef: 'LL-0001', warehouseId: 28, teamId: 6 },
  ]);
  assert.deepEqual(named(calls, 'saveOdooOrders').at(-1)[2].map((o) => [o.group, o.odooOrderId]), [['local', 9000], ['rolon', 9005]]);
  // El contacto de entrega solo se crea si de verdad se va a crear el pedido.
  assert.equal(named(calls, 'childPartner').length, 0);
});

test('confirmPosOrder: más de un pedido en Odoo para el mismo grupo → error, no crea nada', async () => {
  const { deps, calls } = fakeDeps({
    findSaleOrdersByRef: async () => [{ id: 9005, name: 'S9005' }, { id: 9006, name: 'S9006' }],
  });
  await assert.rejects(confirmPosOrder(baseOrder(), 'Caja', ctx, deps), /S9005, S9006/);
  assert.equal(named(calls, 'createSaleOrder').length, 0);
});

test('confirmPosOrder: solo confirma los pedidos en borrador; uno cancelado en Odoo frena con error', async () => {
  const { deps, calls } = fakeDeps({
    readOrderStates: async (ids) => ids.map((id) => ({ id, name: `S${id}`, state: id === 9000 ? 'sale' : 'draft' })),
  });
  await confirmPosOrder(baseOrder(), 'Caja', ctx, deps);
  assert.deepEqual(named(calls, 'confirmSaleOrder').map((c) => c[1]), [9001]);
  const cancelled = fakeDeps({
    readOrderStates: async (ids) => ids.map((id) => ({ id, name: `S${id}`, state: id === 9001 ? 'cancel' : 'draft' })),
  });
  await assert.rejects(confirmPosOrder(baseOrder(), 'Caja', ctx, cancelled.deps), /El pedido S9001 está cancelado en Odoo/);
  assert.equal(named(cancelled.calls, 'confirmSaleOrder').length, 0);
  assert.equal(named(cancelled.calls, 'markOrderConfirmed').length, 0);
});

test('confirmPosOrder: los pasos posteriores terminan bajando postConfirmPending (aun con avisos)', async () => {
  const { deps, calls } = fakeDeps({ validateTwoStep: async () => { throw new Error('sin stock'); } });
  await confirmPosOrder(baseOrder(), 'Caja', ctx, deps);
  assert.deepEqual(named(calls, 'clearPending').map((c) => c[1]), ['o1']);
  assert.ok(indexOf(calls, 'setOrderWarning') < indexOf(calls, 'clearPending'));
  assert.ok(indexOf(calls, 'markOrderConfirmed') < indexOf(calls, 'clearPending'));
});

test('runPostConfirmSteps: Exhibición sin re-apuntar → no se valida en el acto esa línea, con aviso', async () => {
  const { deps, calls } = fakeDeps({ alignFirstLegMoves: async () => { throw new Error('picking bloqueado'); } });
  const order = {
    ...baseOrder(), status: 'confirmado',
    odooOrders: [{ group: 'local', odooOrderId: 9000, odooOrderName: 'S9000' }],
    lines: [
      { lineId: 'L1', productId: 10, sku: 'A', qty: 1, basePrice: 1210, origin: 'exhibicion', delivery: 'ahora', status: 'activo', odooLineId: 71 },
      { lineId: 'L3', productId: 12, sku: 'C', qty: 2, basePrice: 1210, origin: 'stock', delivery: 'ahora', status: 'activo', odooLineId: 73 },
    ],
  };
  await runPostConfirmSteps(order, 'Caja', ctx, deps);
  assert.deepEqual(named(calls, 'validateTwoStep')[0].slice(1), [9000, [{ odooLineId: 73, qty: 2, locationId: 8 }]]);
  assert.deepEqual(named(calls, 'markLinesDelivered')[0][2], ['L3']);
  const warning = named(calls, 'setOrderWarning')[0][2];
  assert.match(warning, /picking bloqueado/);
  assert.match(warning, /A no se validó en el acto/);
});

const confirmedForClaim = (extra) => ({
  ...baseOrder(), status: 'confirmado', odooOrderId: 9000,
  odooOrders: [{ group: 'local', odooOrderId: 9000, odooOrderName: 'S9000' }, { group: 'rolon', odooOrderId: 9001, odooOrderName: 'S9001' }],
  lines: baseOrder().lines.map((l, i) => ({ ...l, odooLineId: 71 + i })), ...extra,
});

test('claimAndConfirmPos: ya confirmado con pasos pendientes → los vuelve a correr', async () => {
  const { deps, calls } = fakeDeps({
    claimOrderForConfirm: async () => ({ order: confirmedForClaim({ postConfirmPending: true }), alreadyConfirmed: true }),
    loadCtx: async () => ctx,
  });
  await claimAndConfirmPos('o1', { name: 'Caja', localId: 'LL' }, deps);
  assert.deepEqual(named(calls, 'validateTwoStep')[0].slice(1), [9000, [{ odooLineId: 71, qty: 1, locationId: 8 }]]);
  assert.equal(named(calls, 'clearPending').length, 1);
  assert.equal(named(calls, 'createSaleOrder').length, 0);
  assert.equal(named(calls, 'markOrderConfirmed').length, 0);
});

test('claimAndConfirmPos: ya confirmado sin pendientes → no hace nada más', async () => {
  const order = confirmedForClaim({ postConfirmPending: false });
  const { deps, calls } = fakeDeps({
    claimOrderForConfirm: async () => ({ order, alreadyConfirmed: true }),
    loadCtx: async () => ctx,
  });
  assert.equal(await claimAndConfirmPos('o1', { name: 'Caja', localId: 'LL' }, deps), order);
  assert.equal(calls.length, 0);
});

test('annulPosOrder: error + en Odoo pero confirmándose en este momento → rechaza sin cancelar', async () => {
  const order = { ...confirmedOrder(), status: 'error', confirmingSince: new Date() };
  const { deps, calls } = annulDeps(order);
  await assert.rejects(annulPosOrder('o1', cajero, '', deps), /confirmando/);
  assert.equal(calls.some((c) => c[0] === 'cancel'), false);
});

test('confirmPosOrder: la subida al domicilio viaja como línea SERVIDOM después del envío y no rompe el emparejado', async () => {
  const { deps, calls } = fakeDeps({
    findProductIdBySku: async (sku) => ({ ENV002EX: 45870, SERVIDOM: 57070 }[sku]),
    readOrderLineIds: async (id) => ({ 9000: [71], 9001: [72, 73, 74] }[id]),
  });
  const order = baseOrder();
  order.lines[1] = { ...order.lines[1], delivery: 'envio' };
  order.totals = { ...order.totals, shipping: 6050, homeService: 6050 };
  order.shipping = { street: 'Calle', number: '1', floor: '', city: 'CABA', zip: '1000', phone: '11', notes: '' };
  await confirmPosOrder(order, 'Caja', ctx, deps);
  const rolon = named(calls, 'createSaleOrder')[1][1];
  assert.deepEqual(rolon.order_line.map((l) => [l[2].product_id, l[2].price_unit, l[2].discount]), [[11, 1000, 15], [45870, 5000, 0], [57070, 5000, 0]]);
  assert.deepEqual(named(calls, 'saveOdooLineIds')[0][2].map((l) => l.odooLineId), [71, 72]);
});

test('confirmPosOrder: sin subida al domicilio no se busca el producto SERVIDOM', async () => {
  const { deps, calls } = fakeDeps();
  await confirmPosOrder(baseOrder(), 'Caja', ctx, deps);
  assert.equal(named(calls, 'productBySku').length, 0);
});

test('confirmPosOrder: Directorio → lista 255 y sin medio de pago', async () => {
  const { deps, calls } = fakeDeps();
  await confirmPosOrder({ ...baseOrder(), priceList: 'directorio', payments: [], totals: { lineDiscountPct: 0, shipping: 0, total: 2420 } }, 'Caja Lomas', ctx, deps);
  const payloads = named(calls, 'createSaleOrder').map((c) => c[1]);
  assert.deepEqual(payloads.map((p) => p.pricelist_id), [255, 255]);
  assert.deepEqual(payloads.map((p) => p.payment_method_ids), [undefined, undefined]);
  assert.equal(named(calls, 'paymentMethod').length, 0);
  assert.equal(payloads[0].order_line[0][2].discount, 0);
});

test('odooPricelistId: Decoradora y Directorio usan su lista; normal, la de pedidos', () => {
  assert.equal(odooPricelistId({ priceList: 'decoradora' }, DEFAULT_SETTINGS), 333);
  assert.equal(odooPricelistId({ priceList: 'directorio' }, DEFAULT_SETTINGS), 255);
  assert.equal(odooPricelistId({}, DEFAULT_SETTINGS), 314);
  assert.equal(odooPricelistId({ priceList: 'decoradora' }, { ...DEFAULT_SETTINGS, decoradoraPricelistId: null }), 314);
});

const payCtx = () => ({
  locale: DEFAULT_LOCALES[0],
  methodsById: new Map([...DEFAULT_PAYMENT_METHODS.map((m) => [m.id, { ...m, odooJournal: DEFAULT_PAYMENT_JOURNALS[m.id] }]), ['saldo', { id: 'saldo', label: 'Saldo a favor' }]]),
});

test('planInvoicePayments: un cobro por medio real, con su diario; el saldo a favor no', () => {
  const order = { totals: { total: 10000 }, payments: [
    { methodId: 'efectivo', amount: 4000 }, { methodId: 'transferencia', amount: 3000 }, { methodId: 'saldo', amount: 3000 },
  ] };
  assert.deepEqual(planInvoicePayments(order, payCtx().methodsById, DEFAULT_LOCALES[0]).map((p) => [p.key, p.journalId, p.amount]), [
    ['efectivo:', 54, 4000], ['transferencia:#1', 35, 3000],
  ]);
  const single = planInvoicePayments({ totals: { total: 1598.08 }, payments: [{ methodId: 'credito', detailId: '3', amount: null }] }, payCtx().methodsById, DEFAULT_LOCALES[1]);
  assert.deepEqual(single, [{ key: 'credito:3', label: 'Tarjeta crédito', journalId: 35, amount: 1598.08 }]);
});

test('payInvoiceStep: registra lo cobrado hasta lo abierto, cubre centavos y no repite en un reintento', async () => {
  const calls = [];
  const deps = {
    readInvoiceResidual: async () => 5595.75,
    registerInvoicePayment: async (id, vals) => { calls.push(['pay', id, vals.journalId, vals.amount]); },
    saveOdooPayments: async (id, done) => { calls.push(['save', Object.keys(done)]); },
  };
  const order = { id: 'o1', number: 'LL-0016', totals: { collect: 5595.76, total: 5595.76 }, payments: [{ methodId: 'transferencia', amount: null }] };
  assert.deepEqual(await payInvoiceStep(order, 400, payCtx(), deps), []);
  assert.deepEqual(calls.filter((c) => c[0] === 'pay'), [['pay', 400, 35, 5595.75]]);
  calls.length = 0;
  await payInvoiceStep({ ...order, odooPayments: { 'transferencia:': { amount: 5595.75 } } }, 400, payCtx(), deps);
  assert.equal(calls.length, 0);
});

test('payInvoiceStep: sin diario o con error de Odoo → aviso, nunca tira', async () => {
  const order = { id: 'o1', number: 'LL-1', totals: { total: 100 }, payments: [{ methodId: 'efectivo', amount: null }] };
  const ctxNoJournal = { ...payCtx(), locale: { ...DEFAULT_LOCALES[0], cashJournalId: null } };
  const deps = { readInvoiceResidual: async () => 100, registerInvoicePayment: async () => { throw new Error('AFIP'); }, saveOdooPayments: async () => {} };
  assert.match((await payInvoiceStep(order, 1, ctxNoJournal, deps))[0], /no tiene diario de cobro/);
  assert.match((await payInvoiceStep(order, 1, payCtx(), deps))[0], /No se pudo registrar el cobro en Odoo \(AFIP\)/);
});

test('runPostConfirmSteps: venta interna → factura en el diario interno del local (sin depender de ARCA) y cobro en la Caja Interna', async () => {
  const prev = process.env.POS_INVOICING_ENABLED;
  delete process.env.POS_INVOICING_ENABLED;
  try {
    const calls = [];
    const { deps } = fakeDeps({
      invoice: async (order, locale, options) => { calls.push(['invoice', options]); return { status: 'invoiced', invoiceId: 500 }; },
      creditNoteIdsOf: async () => [],
      readInvoiceResidual: async () => 2420,
      registerInvoicePayment: async (id, vals) => { calls.push(['pay', id, vals.journalId, vals.amount]); },
      saveOdooPayments: async () => {},
    });
    const order = {
      ...baseOrder(), status: 'confirmado', wantsInvoice: false, invoiceMode: 'internal', totals: { total: 2420, lineDiscountPct: 0 },
      odooOrders: [{ group: 'local', odooOrderId: 9000, odooOrderName: 'S9000' }],
      lines: [{ lineId: 'L1', productId: 10, sku: 'A', qty: 2, basePrice: 1210, origin: 'stock', delivery: 'retira_local', status: 'activo', odooLineId: 71 }],
    };
    await runPostConfirmSteps(order, 'Caja', { ...ctx, methodsById: payCtx().methodsById }, deps);
    assert.deepEqual(calls, [['invoice', { journalId: 85 }], ['pay', 500, 33, 2420]]);
    // Local sin diario propio → el general de Ajustes (VINTE).
    calls.length = 0;
    await runPostConfirmSteps(order, 'Caja', { ...ctx, locale: { ...ctx.locale, internalInvoiceJournalId: null }, methodsById: payCtx().methodsById }, deps);
    assert.deepEqual(calls[0], ['invoice', { journalId: 28 }]);
    // Directorio: interna y sin pagos → factura a cobrar, sin cobro registrado.
    calls.length = 0;
    await runPostConfirmSteps({ ...order, priceList: 'directorio', payments: [] }, 'Caja', { ...ctx, methodsById: payCtx().methodsById }, deps);
    assert.deepEqual(calls, [['invoice', { journalId: 85 }]]);
    // Sin factura y sin modo interno (cambio): no factura.
    calls.length = 0;
    await runPostConfirmSteps({ ...order, invoiceMode: 'none' }, 'Caja', { ...ctx, methodsById: payCtx().methodsById }, deps);
    assert.equal(calls.length, 0);
  } finally {
    if (prev !== undefined) process.env.POS_INVOICING_ENABLED = prev;
  }
});

const cashOrder = () => ({ id: 'o1', number: 'LL-0020', totals: { total: 1000 }, payments: [{ methodId: 'efectivo', amount: null }] });
const directDeps = (findDirectPaymentMethodLineId) => {
  const calls = [];
  return {
    calls,
    deps: {
      readInvoiceResidual: async () => 1000,
      registerInvoicePayment: async (id, vals) => { calls.push(vals); },
      saveOdooPayments: async () => {},
      findDirectPaymentMethodLineId,
    },
  };
};
const NO_DIRECT = 'Efectivo: la caja con factura del local en Odoo (diario 54) no tiene cobro directo; el cobro quedó en Recibos pendientes';

test('payInvoiceStep: con línea directa, el efectivo va con paymentMethodLineId', async () => {
  const { calls, deps } = directDeps(async (j) => (j === 54 ? 140 : null));
  assert.deepEqual(await payInvoiceStep(cashOrder(), 400, payCtx(), deps), []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].journalId, 54);
  assert.equal(calls[0].paymentMethodLineId, 140);
});

test('payInvoiceStep: caja sin línea directa → registra igual y avisa', async () => {
  const { calls, deps } = directDeps(async () => null);
  assert.deepEqual(await payInvoiceStep(cashOrder(), 400, payCtx(), deps), [NO_DIRECT]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].paymentMethodLineId ?? null, null);
});

test('payInvoiceStep: si buscar la línea falla, registra igual sin línea', async () => {
  const { calls, deps } = directDeps(async () => { throw new Error('timeout'); });
  assert.deepEqual(await payInvoiceStep(cashOrder(), 400, payCtx(), deps), [NO_DIRECT]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].paymentMethodLineId ?? null, null);
});

test('payInvoiceStep: Mercado Pago no es caja: sin línea directa no avisa', async () => {
  const { calls, deps } = directDeps(async () => null);
  const order = { ...cashOrder(), payments: [{ methodId: 'debito', amount: null }] };
  assert.deepEqual(await payInvoiceStep(order, 400, payCtx(), deps), []);
  assert.equal(calls[0].journalId, 35);
});

test('planInvoicePayments: lleva el n° de operación de cada pago', () => {
  const order = { totals: { total: 1000 }, payments: [{ methodId: 'credito', detailId: '3', amount: null, operationNumber: '188985161099' }] };
  assert.equal(planInvoicePayments(order, payCtx().methodsById, DEFAULT_LOCALES[1])[0].operationNumber, '188985161099');
});

test('payInvoiceStep: pago dividido → efectivo directo a la caja sin op; crédito a MP con su n° en el memo', async () => {
  const { calls, deps } = directDeps(async (j) => (j === 54 ? 140 : null));
  const order = { ...cashOrder(), number: 'LL-0021', payments: [
    { methodId: 'efectivo', amount: 400 }, { methodId: 'credito', detailId: '3', amount: 600, operationNumber: '188985161099' },
  ] };
  assert.deepEqual(await payInvoiceStep(order, 400, payCtx(), deps), []);
  assert.deepEqual(calls.map((c) => [c.journalId, c.paymentMethodLineId ?? null, c.amount, c.memo]), [
    [54, 140, 400, 'LL-0021 · Efectivo'],
    [35, null, 600, 'LL-0021 · Tarjeta crédito · op 188985161099'],
  ]);
});

test('payInvoiceStep: reintento con un pago con n° ya registrado → no repite', async () => {
  const { calls, deps } = directDeps(async () => null);
  const order = { ...cashOrder(), payments: [{ methodId: 'debito', amount: null, operationNumber: '77' }], odooPayments: { 'debito:': { amount: 1000 } } };
  assert.deepEqual(await payInvoiceStep(order, 400, payCtx(), deps), []);
  assert.equal(calls.length, 0);
});

test('payInvoiceStep: venta interna sin cobro directo → el aviso nombra la caja sin factura', async () => {
  const { deps } = directDeps(async () => null);
  const order = { ...cashOrder(), invoiceMode: 'internal' };
  const warnings = await payInvoiceStep(order, 400, payCtx(), deps);
  assert.deepEqual(warnings, ['Efectivo: la caja sin factura del local en Odoo (diario 33) no tiene cobro directo; el cobro quedó en Recibos pendientes']);
});

// ---- Cobro en dólares (Efectivo USD) ----
const FX = { rate: 1665, compra: 1650, venta: 1680, source: 'dolarapi', date: '2026-12-09' };
const usdCtx = () => ({ ...payCtx(), settings: DEFAULT_SETTINGS });
// USD 40 a 1665 = $ 66.600 por una factura de $ 50.000: vuelto $ 16.600.
const usdOrder = (over = {}) => ({
  id: 'o1', number: 'LL-0030', totals: { total: 50000, collect: 50000 }, fx: FX,
  payments: [{ methodId: 'efectivo_usd', detailId: null, amount: 50000, usd: 40, change: 16600, rate: 1665 }], ...over,
});
function usdDeps({ residual = 50000, odooRate = 1665, ...over } = {}) {
  const calls = [];
  const deps = {
    readInvoiceResidual: async () => residual,
    registerInvoicePayment: async (id, vals) => { calls.push(['pay', id, vals]); },
    registerChangePayment: async (vals) => { calls.push(['vuelto', vals]); return 900; },
    findDirectPaymentMethodLineId: async (journalId, type = 'inbound') => { calls.push(['line', journalId, type]); return 500 + journalId; },
    readOdooUsdRate: async (date) => { calls.push(['readRate', date]); return odooRate; },
    writeOdooUsdRate: async (date, rate) => { calls.push(['writeRate', date, rate]); return 77; },
    findAccountIdsByCode: async (codes) => { calls.push(['accounts', codes]); return { '4.2.1.01.020': 140 }; },
    saveOdooPayments: async (id, done) => { calls.push(['save', structuredClone(done)]); },
    ...over,
  };
  return { calls, deps };
}
const only = (calls, name) => calls.filter((c) => c[0] === name);

test('planInvoicePayments: Efectivo USD → diario de dólares, en USD, con los pesos y el vuelto', () => {
  const plan = planInvoicePayments(usdOrder(), usdCtx().methodsById, DEFAULT_LOCALES[0], DEFAULT_SETTINGS);
  assert.deepEqual(plan, [{ key: 'efectivo_usd:', label: 'Efectivo USD', journalId: 71, currencyId: 2, amount: 40, pesos: 50000, change: 16600 }]);
  assert.equal(planInvoicePayments(usdOrder({ invoiceMode: 'internal' }), usdCtx().methodsById, DEFAULT_LOCALES[0], DEFAULT_SETTINGS)[0].journalId, 45);
});

test('payInvoiceStep: USD con factura → cobro en USD en la caja 71 y vuelto en pesos desde la caja con factura', async () => {
  const { calls, deps } = usdDeps();
  assert.deepEqual(await payInvoiceStep(usdOrder(), 400, usdCtx(), deps), []);
  const [[, invoiceId, pay]] = only(calls, 'pay');
  assert.equal(invoiceId, 400);
  assert.deepEqual(pay, { journalId: 71, currencyId: 2, amount: 40, date: '2026-12-09', memo: 'LL-0030 · Efectivo USD', paymentMethodLineId: 571, writeoff: null });
  assert.deepEqual(only(calls, 'vuelto'), [['vuelto', {
    partnerId: null, journalId: 54, amount: 16600, date: '2026-12-09', memo: 'LL-0030 · Vuelto en pesos', paymentMethodLineId: 554, invoiceId: 400,
  }]]);
  assert.deepEqual(only(calls, 'line'), [['line', 71, 'inbound'], ['line', 54, 'outbound']]);
  assert.deepEqual(only(calls, 'writeRate'), []);
  assert.deepEqual(only(calls, 'save').at(-1)[1], {
    'efectivo_usd:': { journalId: 71, currencyId: 2, amount: 40, pesos: 50000, paymentId: null },
    vuelto: { journalId: 54, amount: 16600, paymentId: 900 },
  });
});

test('payInvoiceStep: USD en venta interna → caja 45 y vuelto desde la caja sin factura', async () => {
  const { calls, deps } = usdDeps();
  assert.deepEqual(await payInvoiceStep(usdOrder({ invoiceMode: 'internal' }), 400, usdCtx(), deps), []);
  assert.equal(only(calls, 'pay')[0][2].journalId, 45);
  assert.equal(only(calls, 'vuelto')[0][1].journalId, 33);
});

test('payInvoiceStep: Odoo con otra cotización → no registra el cobro USD ni el vuelto y avisa', async () => {
  const { calls, deps } = usdDeps({ odooRate: 1600 });
  const warnings = await payInvoiceStep(usdOrder(), 400, usdCtx(), deps);
  assert.deepEqual(warnings, ['Efectivo USD: la cotización de Odoo del 09/12/2026 no es la de la venta (1665): registrá el cobro en dólares a mano y el vuelto de $ 16.600']);
  assert.deepEqual(only(calls, 'pay'), []);
  assert.deepEqual(only(calls, 'vuelto'), []);
  assert.deepEqual(only(calls, 'save'), []);
});

test('payInvoiceStep: Odoo sin cotización del día → la escribe y cobra; si no puede, avisa', async () => {
  const ok = usdDeps({ odooRate: null });
  assert.deepEqual(await payInvoiceStep(usdOrder(), 400, usdCtx(), ok.deps), []);
  assert.deepEqual(only(ok.calls, 'writeRate'), [['writeRate', '2026-12-09', 1665]]);
  assert.equal(only(ok.calls, 'pay').length, 1);
  const fail = usdDeps({ odooRate: null, writeOdooUsdRate: async () => { throw new Error('Odoo ya tiene otra'); } });
  const warnings = await payInvoiceStep(usdOrder(), 400, usdCtx(), fail.deps);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /registrá el cobro en dólares a mano/);
  assert.deepEqual(only(fail.calls, 'pay'), []);
});

test('payInvoiceStep: reintento con el cobro USD y el vuelto ya registrados → no llama a nada', async () => {
  const { calls, deps } = usdDeps();
  const odooPayments = { 'efectivo_usd:': { journalId: 71, amount: 40 }, vuelto: { journalId: 54, amount: 16600, paymentId: 900 } };
  assert.deepEqual(await payInvoiceStep(usdOrder({ odooPayments }), 400, usdCtx(), deps), []);
  assert.deepEqual(calls, []);
});

test('payInvoiceStep: reintento con el cobro USD hecho y el vuelto pendiente → solo el vuelto', async () => {
  const { calls, deps } = usdDeps({ residual: 0 });
  const odooPayments = { 'efectivo_usd:': { journalId: 71, amount: 40 } };
  assert.deepEqual(await payInvoiceStep(usdOrder({ odooPayments }), 400, usdCtx(), deps), []);
  assert.deepEqual(only(calls, 'pay'), []);
  assert.deepEqual(only(calls, 'readRate'), []);
  assert.equal(only(calls, 'vuelto').length, 1);
});

test('payInvoiceStep: USD único sin vuelto con residuo de centavos → diferencia de cambio', async () => {
  // USD 30,03 × 1665 = $ 49.999,95: quedan $ 0,05 (tolerancia $ 16,65).
  const { calls, deps } = usdDeps();
  const order = usdOrder({ payments: [{ methodId: 'efectivo_usd', detailId: null, amount: 50000, usd: 30.03, change: 0, rate: 1665 }] });
  assert.deepEqual(await payInvoiceStep(order, 400, usdCtx(), deps), []);
  const pay = only(calls, 'pay')[0][2];
  assert.equal(pay.amount, 30.03);
  assert.deepEqual(pay.writeoff, { accountId: 140, label: 'Diferencia de cambio USD' });
  assert.deepEqual(only(calls, 'accounts'), [['accounts', ['4.2.1.01.020']]]);
  assert.deepEqual(only(calls, 'vuelto'), []);
});

test('payInvoiceStep: USD justo sin vuelto → sin diferencia de cambio', async () => {
  // USD 30 × 1665 = $ 49.950 exactos.
  const { calls, deps } = usdDeps({ residual: 49950 });
  const order = usdOrder({ totals: { total: 49950, collect: 49950 }, payments: [{ methodId: 'efectivo_usd', detailId: null, amount: 49950, usd: 30, change: 0, rate: 1665 }] });
  assert.deepEqual(await payInvoiceStep(order, 400, usdCtx(), deps), []);
  assert.equal(only(calls, 'pay')[0][2].writeoff, null);
});

test('payInvoiceStep: USD + crédito → el crédito sigue como hoy (diario 35, en pesos)', async () => {
  // USD 20 × 1665 = $ 33.300 + crédito $ 16.700 = $ 50.000.
  const { calls, deps } = usdDeps();
  const order = usdOrder({ payments: [
    { methodId: 'efectivo_usd', detailId: null, amount: 33300, usd: 20, change: 0, rate: 1665 },
    { methodId: 'credito', detailId: '3', amount: 16700, operationNumber: '55' },
  ] });
  assert.deepEqual(await payInvoiceStep(order, 400, usdCtx(), deps), []);
  const pays = only(calls, 'pay').map((c) => c[2]);
  // El cobro USD va siempre último (absorbe los centavos de diferencia).
  assert.deepEqual(pays.map((p) => [p.journalId, p.currencyId ?? null, p.amount, p.writeoff]), [[35, null, 16700, undefined], [71, 2, 20, null]]);
  assert.equal(pays[0].memo, 'LL-0030 · Tarjeta crédito · op 55');
  assert.deepEqual(only(calls, 'vuelto'), []);
});

test('payInvoiceStep: USD primero y después un pago chico en pesos → sin diferencia de cambio y el efectivo se registra', async () => {
  // USD 20 × 1665 = $ 33.300 + efectivo $ 5 = $ 33.305: los $ 5 no son diferencia de cambio.
  const { calls, deps } = usdDeps({ residual: 33305 });
  const order = usdOrder({ totals: { total: 33305, collect: 33305 }, payments: [
    { methodId: 'efectivo_usd', detailId: null, amount: 33300, usd: 20, change: 0, rate: 1665 },
    { methodId: 'efectivo', detailId: null, amount: 5 },
  ] });
  assert.deepEqual(await payInvoiceStep(order, 400, usdCtx(), deps), []);
  const pays = only(calls, 'pay').map((c) => c[2]);
  assert.deepEqual(pays.map((p) => [p.journalId, p.amount, p.writeoff ?? null]), [[54, 5, null], [71, 20, null]]);
  assert.deepEqual(only(calls, 'accounts'), []);
});

// Factura de $ 50.000: crédito $ 20.000 y el resto en dólares, con el USD cargado primero.
const usdFirstSplit = (usd) => usdOrder({ payments: [
  { methodId: 'efectivo_usd', detailId: null, amount: 30000, usd, change: 0, rate: 1665 },
  { methodId: 'credito', detailId: '3', amount: 20000 },
] });
const FX_WRITEOFF = { accountId: 140, label: 'Diferencia de cambio USD' };

test('payInvoiceStep: USD primero y sobran centavos (USD 18,02 = $ 30.003,30) → el crédito entero y el USD último con diferencia de cambio', async () => {
  const { calls, deps } = usdDeps();
  assert.deepEqual(await payInvoiceStep(usdFirstSplit(18.02), 400, usdCtx(), deps), []);
  const pays = only(calls, 'pay').map((c) => c[2]);
  assert.deepEqual(pays.map((p) => [p.journalId, p.amount, p.writeoff ?? null]), [[35, 20000, null], [71, 18.02, FX_WRITEOFF]]);
});

test('payInvoiceStep: USD primero y faltan centavos (USD 18,01 = $ 29.986,65) → el crédito entero y el USD último cierra la factura', async () => {
  const { calls, deps } = usdDeps();
  assert.deepEqual(await payInvoiceStep(usdFirstSplit(18.01), 400, usdCtx(), deps), []);
  const pays = only(calls, 'pay').map((c) => c[2]);
  assert.deepEqual(pays.map((p) => [p.journalId, p.amount, p.writeoff ?? null]), [[35, 20000, null], [71, 18.01, FX_WRITEOFF]]);
});

test('payInvoiceStep: reintento con el cobro USD en Odoo pero sin guardar (factura cerrada) → no lo repite y registra el vuelto', async () => {
  const { calls, deps } = usdDeps({ residual: 0 });
  assert.deepEqual(await payInvoiceStep(usdOrder({ odooPayments: {} }), 400, usdCtx(), deps), []);
  assert.deepEqual(only(calls, 'pay'), []);
  assert.deepEqual(only(calls, 'readRate'), []);
  assert.deepEqual(only(calls, 'vuelto').map((c) => c[1].amount), [16600]);
});

test('payInvoiceStep: Odoo con otra cotización y sin vuelto → el aviso no habla de vuelto', async () => {
  const { deps } = usdDeps({ odooRate: 1600 });
  const order = usdOrder({ payments: [{ methodId: 'efectivo_usd', detailId: null, amount: 50000, usd: 30.03, change: 0, rate: 1665 }] });
  assert.deepEqual(await payInvoiceStep(order, 400, usdCtx(), deps), ['Efectivo USD: la cotización de Odoo del 09/12/2026 no es la de la venta (1665): registrá el cobro en dólares a mano']);
});

test('payInvoiceStep: USD dividido con monto en pesos 0 → no registra el cobro USD', async () => {
  const { calls, deps } = usdDeps();
  const order = usdOrder({ payments: [
    { methodId: 'credito', detailId: '3', amount: 50000 },
    { methodId: 'efectivo_usd', detailId: null, amount: 0, usd: 0.005, change: 0, rate: 1665 },
  ] });
  assert.deepEqual(await payInvoiceStep(order, 400, usdCtx(), deps), []);
  assert.deepEqual(only(calls, 'pay').map((c) => c[2].journalId), [35]);
  assert.deepEqual(only(calls, 'readRate'), []);
});

// Cambio de una compra sin factura (diario interno 85 de Las Lomas) que se confirma con factura.
const internalReturn = (qty, unitValue) => ({ invoiceId: 700, invoiceJournalId: 85, qty, unitValue });
const fiscalReturn = (qty, unitValue) => ({ invoiceId: 701, invoiceJournalId: 32, qty, unitValue });
const cambio = (over = {}) => ({
  wantsInvoice: true, invoiceMode: 'fiscal', returnLines: [internalReturn(1, 80)], totals: { returnValue: 80, net: 20, collect: 20 }, ...over,
});
const cambioCtx = { locales: DEFAULT_LOCALES, settings: DEFAULT_SETTINGS };

test('cambioTransferAmount: compra sin factura que vuelve, lo nuevo con factura → el valor de lo que vuelve', () => {
  assert.equal(cambioTransferAmount(cambio(), cambioCtx), 80);
});

test('cambioTransferAmount: lo que vuelve vale más que lo nuevo → solo lo que se aplica a la factura', () => {
  assert.equal(cambioTransferAmount(cambio({ returnLines: [internalReturn(1, 120)], totals: { returnValue: 120, net: -20, collect: 0 } }), cambioCtx), 100);
});

test('cambioTransferAmount: compra con factura, o cambio sin factura → nada', () => {
  assert.equal(cambioTransferAmount(cambio({ returnLines: [fiscalReturn(1, 80)] }), cambioCtx), 0);
  assert.equal(cambioTransferAmount(cambio({ wantsInvoice: false, invoiceMode: 'internal' }), cambioCtx), 0);
  assert.equal(cambioTransferAmount({ ...cambio(), returnLines: [] }, cambioCtx), 0);
});

test('cambioTransferAmount: mezcla de compra con y sin factura → solo la parte sin factura', () => {
  const order = cambio({ returnLines: [internalReturn(1, 50), fiscalReturn(1, 30)], totals: { returnValue: 80, net: 20, collect: 20 } });
  assert.equal(cambioTransferAmount(order, cambioCtx), 50);
});

test('runPostConfirmSteps: cambio sin factura pagado con factura → movimiento de caja sin factura a con factura, una sola vez', async () => {
  const prev = process.env.POS_INVOICING_ENABLED;
  process.env.POS_INVOICING_ENABLED = 'true';
  try {
    const moves = [];
    const { deps } = fakeDeps({
      invoice: async () => ({ status: 'invoiced', invoiceId: 900 }),
      creditNoteIdsOf: async () => [],
      applyCreditNote: async () => {}, saveAppliedCreditNotes: async () => {},
      addSessionMovementOnce: async (sessionId, m) => { moves.push([sessionId, m.id, m.type, m.direction, m.amount, m.concept]); },
    });
    const order = {
      ...baseOrder(), ...cambio(), id: 'o9', number: 'LL-0030', status: 'confirmado', cashSessionId: 'S1', payments: [],
      returnSteps: { creditNotes: { 'nc:700': { id: 801, state: 'posted' } } },
      odooOrders: [{ group: 'local', odooOrderId: 9000, odooOrderName: 'S9000' }],
      lines: [{ lineId: 'L1', productId: 10, sku: 'A', qty: 1, basePrice: 100, origin: 'stock', delivery: 'retira_local', status: 'activo', odooLineId: 71 }],
    };
    await runPostConfirmSteps(order, 'Caja', ctx, deps);
    assert.deepEqual(moves, [['S1', 'cambio-o9', 'traspaso', 'a_fiscal', 80, 'Cambio LL-0030: compra sin factura pasada a factura']]);
  } finally {
    if (prev === undefined) delete process.env.POS_INVOICING_ENABLED; else process.env.POS_INVOICING_ENABLED = prev;
  }
});

// Reintegro en efectivo: sale de la caja según la compra y se paga la NC en Odoo.
const devolucion = (over = {}) => ({
  id: 'd1', number: 'LL-0030', returnLines: [internalReturn(1, 100)], refund: { cashBack: [{ methodId: 'efectivo', amount: 100 }], credit: 0 },
  returnSteps: { creditNotes: { 'nc:700': { id: 501, name: 'RVENTI 1', state: 'posted' } } }, ...over,
});

test('refundBoxOf: compra sin factura → caja sin factura; con factura, mezcla o sin ticket → con factura', () => {
  assert.equal(refundBoxOf(devolucion(), cambioCtx), 'internal');
  assert.equal(refundBoxOf(devolucion({ returnLines: [fiscalReturn(1, 100)] }), cambioCtx), 'fiscal');
  assert.equal(refundBoxOf(devolucion({ returnLines: [internalReturn(1, 50), fiscalReturn(1, 50)] }), cambioCtx), 'fiscal');
  assert.equal(refundBoxOf(devolucion({ returnLines: [{ qty: 1, unitValue: 100 }] }), cambioCtx), 'fiscal');
});

const refundDeps = (residuals, over = {}) => {
  const calls = [];
  const saved = [];
  return {
    calls, saved,
    deps: {
      readMoveResiduals: async (ids) => new Map(ids.map((id) => [id, { residual: residuals[id] ?? 0 }])),
      findDirectPaymentMethodLineId: async (journalId, type) => { calls.push(['line', journalId, type]); return 152; },
      registerInvoicePayment: async (id, p) => { calls.push(['pay', id, p.journalId, p.amount, p.memo, p.paymentMethodLineId]); },
      saveOdooRefund: async (id, r) => { saved.push(structuredClone(r)); },
      ...over,
    },
  };
};

test('refundCashStep: paga la NC desde la caja sin factura con la línea saliente directa', async () => {
  const { calls, saved, deps } = refundDeps({ 501: 100 });
  const warnings = await refundCashStep(devolucion(), { ...ctx, locale: DEFAULT_LOCALES[0] }, deps);
  assert.deepEqual(warnings, []);
  assert.deepEqual(calls, [['line', 33, 'outbound'], ['pay', 501, 33, 100, 'LL-0030 · Reintegro en efectivo', 152]]);
  assert.deepEqual(saved.at(-1), { box: 'internal', payments: { 501: 100 }, unregistered: 0 });
});

test('refundCashStep: tope en lo abierto de la NC; lo que no tiene NC queda para cargar a mano', async () => {
  const { calls, saved, deps } = refundDeps({ 501: 60 });
  const warnings = await refundCashStep(devolucion(), { ...ctx, locale: DEFAULT_LOCALES[0] }, deps);
  assert.deepEqual(calls.filter((c) => c[0] === 'pay').map((c) => c[3]), [60]);
  assert.deepEqual(saved.at(-1), { box: 'internal', payments: { 501: 60 }, unregistered: 40 });
  assert.deepEqual(warnings, ['Reintegro en efectivo: $ 40 sin nota de crédito para pagar en Odoo: cargalo a mano (sale de la caja sin factura)']);
});

test('refundCashStep: reintento no repite lo ya pagado; sin reintegro en efectivo no hace nada', async () => {
  const { calls, deps } = refundDeps({ 501: 0 });
  const done = devolucion({ odooRefund: { box: 'internal', payments: { 501: 100 }, unregistered: 0 } });
  assert.deepEqual(await refundCashStep(done, { ...ctx, locale: DEFAULT_LOCALES[0] }, deps), []);
  assert.deepEqual(await refundCashStep(devolucion({ refund: { cashBack: [], credit: 100 } }), { ...ctx, locale: DEFAULT_LOCALES[0] }, deps), []);
  assert.deepEqual(calls, []);
});

test('refundCashStep: si Odoo falla, avisa y no tira; la caja queda guardada', async () => {
  const { saved, deps } = refundDeps({ 501: 100 }, { registerInvoicePayment: async () => { throw new Error('boom'); } });
  const warnings = await refundCashStep(devolucion(), { ...ctx, locale: DEFAULT_LOCALES[0] }, deps);
  assert.equal(saved[0].box, 'internal');
  assert.match(warnings[0], /No se pudo registrar el reintegro en efectivo en Odoo \(boom\)/);
});

test('runPostConfirmSteps: cambio con reintegro en efectivo → después de aplicar las NC registra el reintegro', async () => {
  const prev = process.env.POS_INVOICING_ENABLED;
  process.env.POS_INVOICING_ENABLED = 'true';
  try {
    const seen = [];
    const { deps } = fakeDeps({
      invoice: async () => ({ status: 'invoiced', invoiceId: 900 }),
      creditNoteIdsOf: async () => [], applyCreditNote: async (inv, nc) => { seen.push(['apply', nc]); }, saveAppliedCreditNotes: async () => {},
      readMoveResiduals: async (ids) => new Map(ids.map((id) => [id, { residual: 30 }])),
      findDirectPaymentMethodLineId: async () => 151,
      registerInvoicePayment: async (id, p) => { seen.push(['pay', id, p.journalId, p.amount]); },
      saveOdooRefund: async () => {},
    });
    const order = {
      ...confirmedOrder(), wantsInvoice: true, invoiceMode: 'fiscal', returnLines: [fiscalReturn(1, 130)],
      returnSteps: { creditNotes: { 'nc:701': { id: 801, state: 'posted' } } },
      refund: { cashBack: [{ methodId: 'efectivo', amount: 30 }], credit: 0 }, payments: [], totals: { total: 100, returnValue: 130, net: -30, collect: 0 },
    };
    await runPostConfirmSteps(order, cajero, ctx, deps);
    assert.deepEqual(seen.filter((c) => c[0] !== 'pay' || c[1] === 801), [['apply', 801], ['pay', 801, 54, 30]]);
  } finally {
    if (prev === undefined) delete process.env.POS_INVOICING_ENABLED; else process.env.POS_INVOICING_ENABLED = prev;
  }
});

// ---- Gift cards ----

const GIFT = { code: 'GF0423E6FDA0', couponId: 555, amount: 1000, productId: 900, sku: 'GFT1' };
const giftOrder = () => ({
  ...baseOrder(),
  giftCards: [GIFT],
  lines: [
    { lineId: 'L1', productId: 10, sku: 'A', qty: 1, basePrice: 1210, origin: 'stock', delivery: 'ahora', status: 'activo' },
    { lineId: 'L2', productId: 11, sku: 'B', qty: 2, basePrice: 1210, origin: 'rolon', delivery: 'retira_local', status: 'activo' },
  ],
});

test('pairOdooLineIds: con la línea de gift al final (Odoo devuelve más ids que líneas activas)', () => {
  const lines = [{ lineId: 'L2', status: 'activo' }];
  assert.deepEqual(pairOdooLineIds(lines, [72, 73]).map((l) => l.odooLineId), [72]);
});

test('confirmPosOrder: la gift va como SKU GFT en −1 a $0 al final del primer pedido, entra al stock y se marca usada', async () => {
  const { deps, calls } = fakeDeps({
    markGiftCardsUsed: async (...a) => { calls.push(['markGiftCardsUsed', ...structuredClone(a)]); },
    receiveGiftStock: async (...a) => { calls.push(['receiveGiftStock', ...a]); },
  });
  await confirmPosOrder(giftOrder(), 'Caja', ctx, deps);
  const payloads = named(calls, 'createSaleOrder').map((c) => c[1]);
  assert.deepEqual(payloads.map((p) => p.order_line.length), [2, 1]);
  assert.deepEqual(payloads[0].order_line.at(-1)[2], { product_id: 900, product_uom_qty: -1, price_unit: 0, discount: 0, name: 'GIFT CARD GF0423E6FDA0' });
  assert.equal(payloads[1].order_line.some((l) => l[2].product_uom_qty < 0), false);
  assert.deepEqual(named(calls, 'receiveGiftStock').map((c) => c.slice(1)), [[9000, [900]]]);
  assert.deepEqual(named(calls, 'saveOdooLineIds')[0][2].map((l) => [l.lineId, l.odooLineId]), [['L1', 71], ['L2', 72]]);
  assert.equal(named(calls, 'markGiftCardsUsed').length, 1);
  assert.deepEqual(named(calls, 'markGiftCardsUsed')[0][1].giftCards, [GIFT]);
  assert.ok(indexOf(calls, 'markOrderConfirmed') < indexOf(calls, 'markGiftCardsUsed'));
});

test('confirmPosOrder: si no se pueden marcar usadas, la venta igual queda confirmada', async () => {
  const { deps, calls } = fakeDeps({ markGiftCardsUsed: async () => { throw new Error('firestore caído'); } });
  const warn = console.warn;
  console.warn = () => {};
  try {
    await confirmPosOrder(giftOrder(), 'Caja', ctx, deps);
  } finally {
    console.warn = warn;
  }
  assert.equal(named(calls, 'markOrderConfirmed').length, 1);
});

test('claimAndConfirmPos: desactiva las gift antes de crear en Odoo', async () => {
  const order = giftOrder();
  const { deps, calls } = fakeDeps({
    claimOrderForConfirm: async () => ({ order, alreadyConfirmed: false }),
    loadCtx: async () => ctx,
    deactivateGiftCards: async (o) => { calls.push(['deactivate', o.id]); },
    markGiftCardsUsed: async () => {},
  });
  await claimAndConfirmPos('o1', { name: 'Caja', localId: 'LL' }, deps);
  assert.equal(named(calls, 'deactivate').length, 1);
  assert.ok(indexOf(calls, 'deactivate') < indexOf(calls, 'createSaleOrder'));
});

test('claimAndConfirmPos: sin gift cards no se llama a deactivateGiftCards', async () => {
  const { deps, calls } = fakeDeps({
    claimOrderForConfirm: async () => ({ order: baseOrder(), alreadyConfirmed: false }),
    loadCtx: async () => ctx,
    deactivateGiftCards: async () => { calls.push(['deactivate']); },
  });
  await claimAndConfirmPos('o1', { name: 'Caja', localId: 'LL' }, deps);
  assert.equal(named(calls, 'deactivate').length, 0);
});

test('claimAndConfirmPos: si falla la desactivación, no se crea nada en Odoo y la orden queda en error', async () => {
  const msg = 'No se pudo desactivar la gift card GF0423E6FDA0 en Tiendanube: boom. La venta no se confirmó';
  const { deps, calls } = fakeDeps({
    claimOrderForConfirm: async () => ({ order: giftOrder(), alreadyConfirmed: false }),
    loadCtx: async () => ctx,
    deactivateGiftCards: async () => { throw new Error(msg); },
    markOrderError: async (...a) => { calls.push(['markOrderError', ...a]); },
  });
  const err = await claimAndConfirmPos('o1', { name: 'Caja', localId: 'LL' }, deps).catch((e) => e);
  assert.equal(err.message, msg);
  assert.equal(err.stage, 'giftcards');
  assert.equal(named(calls, 'createSaleOrder').length, 0);
  assert.equal(named(calls, 'partner').length, 0);
  assert.deepEqual(named(calls, 'markOrderError'), [['markOrderError', 'o1', msg]]);
});

test('claimAndConfirmPos: ya confirmada con gift cards → no se vuelven a desactivar', async () => {
  const { deps, calls } = fakeDeps({
    claimOrderForConfirm: async () => ({ order: confirmedForClaim({ postConfirmPending: false, giftCards: [GIFT] }), alreadyConfirmed: true }),
    loadCtx: async () => ctx,
    deactivateGiftCards: async () => { calls.push(['deactivate']); },
  });
  await claimAndConfirmPos('o1', { name: 'Caja', localId: 'LL' }, deps);
  assert.equal(named(calls, 'deactivate').length, 0);
});


test('annulPosOrder: las deps por defecto anulan liberando las gift cards', () => {
  assert.equal(defaultAnnulDeps().markOrderAnnulled, annulOrderReleasingGifts);
});

test('planInvoicePayments: dos transferencias → claves transferencia:#1 y transferencia:#2 con su monto y diario 35', () => {
  const order = { totals: { total: 10000 }, payments: [
    { methodId: 'transferencia', amount: 6000, operationNumber: '11' }, { methodId: 'efectivo', amount: 1000 }, { methodId: 'transferencia', amount: 3000 },
  ] };
  assert.deepEqual(planInvoicePayments(order, payCtx().methodsById, DEFAULT_LOCALES[0]), [
    { key: 'transferencia:#1', label: 'Transferencia', journalId: 35, amount: 6000, operationNumber: '11' },
    { key: 'efectivo:', label: 'Efectivo', journalId: 54, amount: 1000 },
    { key: 'transferencia:#2', label: 'Transferencia 2', journalId: 35, amount: 3000 },
  ]);
  const single = planInvoicePayments({ totals: { total: 500 }, payments: [{ methodId: 'transferencia', amount: null }] }, payCtx().methodsById, DEFAULT_LOCALES[0]);
  assert.deepEqual(single.map((p) => [p.key, p.label]), [['transferencia:#1', 'Transferencia']]);
});

test('payInvoiceStep: guarda paymentId de cada cobro y usa memos distintos para cada transferencia', async () => {
  const calls = [];
  let saved = null;
  let nextId = 900;
  const deps = {
    readInvoiceResidual: async () => 1000,
    registerInvoicePayment: async (id, vals) => { calls.push(vals); return nextId++; },
    saveOdooPayments: async (id, done) => { saved = done; },
  };
  const order = { id: 'o1', number: 'BL-0019', totals: { total: 1000 }, payments: [
    { methodId: 'transferencia', amount: 600 }, { methodId: 'transferencia', amount: 400, operationNumber: '77' },
  ] };
  assert.deepEqual(await payInvoiceStep(order, 400, payCtx(), deps), []);
  assert.deepEqual(calls.map((c) => [c.journalId, c.amount, c.memo]), [
    [35, 600, 'BL-0019 · Transferencia'], [35, 400, 'BL-0019 · Transferencia 2 · op 77'],
  ]);
  assert.deepEqual(saved, {
    'transferencia:#1': { journalId: 35, amount: 600, paymentId: 900 },
    'transferencia:#2': { journalId: 35, amount: 400, paymentId: 901 },
  });
});

test('payInvoiceStep: venta anterior con el cobro guardado como transferencia: → no lo repite', async () => {
  const calls = [];
  const deps = {
    readInvoiceResidual: async () => 0,
    registerInvoicePayment: async (id, vals) => { calls.push(vals); return 1; },
    saveOdooPayments: async () => { calls.push('save'); },
  };
  const order = { id: 'o1', number: 'LL-0016', totals: { total: 500 }, payments: [{ methodId: 'transferencia', amount: null }], odooPayments: { 'transferencia:': { journalId: 35, amount: 500 } } };
  assert.deepEqual(await payInvoiceStep({ ...order }, 400, payCtx(), { ...deps, readInvoiceResidual: async () => 500 }), []);
  assert.equal(calls.length, 0);
});

// ---- Mercado Pago al confirmar ----
import { odooPaymentOf } from '../posConfirm.mjs';

test('claimAndConfirmPos: consulta Mercado Pago antes del reclamo y le pasa el resultado y la aceptación', async () => {
  const order = confirmedForClaim({ postConfirmPending: false });
  const seen = [];
  const mp = { 'transferencia:#1': { status: 'pendiente' } };
  const { deps } = fakeDeps({
    checkMpForOrder: async (id) => { seen.push(['check', id]); return { results: mp }; },
    claimOrderForConfirm: async (id, user, opts) => { seen.push(['claim', id, opts]); return { order, alreadyConfirmed: true }; },
    loadCtx: async () => ctx,
  });
  await claimAndConfirmPos('o1', { name: 'Caja', localId: 'LL' }, deps, { acceptPendingTransfer: true });
  assert.deepEqual(seen, [['check', 'o1'], ['claim', 'o1', { mp, acceptPendingTransfer: true }]]);
});

test('odooPaymentOf: la clave, y transferencia:#1 cae en la vieja transferencia:', () => {
  const done = { 'transferencia:': { paymentId: 1 }, 'debito:': { paymentId: 2 } };
  assert.equal(odooPaymentOf(done, 'transferencia:#1').paymentId, 1);
  assert.equal(odooPaymentOf(done, 'transferencia:#2'), undefined);
  assert.equal(odooPaymentOf(done, 'debito:').paymentId, 2);
  assert.equal(odooPaymentOf({ 'transferencia:#1': { paymentId: 3 }, 'transferencia:': { paymentId: 1 } }, 'transferencia:#1').paymentId, 3);
  assert.equal(odooPaymentOf(undefined, 'debito:'), undefined);
});

test('runPostConfirmSteps: transferencia sin verificar → aviso en los remitos después de la nota de entrega; si falla, aviso y no tira', async () => {
  const odooOrders = [{ group: 'local', odooOrderId: 9000, odooOrderName: 'S9000' }, { group: 'rolon', odooOrderId: 9001, odooOrderName: 'S9001' }];
  const pending = { ...baseOrder(), status: 'confirmado', odooOrders, mp: { 'transferencia:#1': { status: 'pendiente' }, 'debito:': { status: 'verificado' } } };
  const { deps, calls } = fakeDeps({
    writePickingNotes: async () => { calls.push(['writePickingNotes']); },
    markPickingWarningOn: async (id) => { calls.push(['markPickingWarningOn', id]); },
    setPickingWarning: async (...args) => { calls.push(['setPickingWarning', ...args]); },
  });
  await runPostConfirmSteps(pending, 'Caja', ctx, deps);
  const names = calls.map((c) => c[0]);
  assert.deepEqual(named(calls, 'markPickingWarningOn'), [['markPickingWarningOn', pending.id]]);
  assert.ok(names.indexOf('markPickingWarningOn') < names.indexOf('setPickingWarning'), 'se anota antes de ponerla: la tarea la saca seguro');
  assert.deepEqual(named(calls, 'setPickingWarning'), [['setPickingWarning', ['S9000', 'S9001'], true]]);
  assert.ok(names.lastIndexOf('writePickingNotes') < names.indexOf('setPickingWarning'), 'la nota de entrega pisa la nota: el aviso va después');
  // Transferencias verificadas (o sin transferencia): no se llama.
  const ok = fakeDeps({ setPickingWarning: async (...args) => { ok.calls.push(['setPickingWarning', ...args]); } });
  await runPostConfirmSteps({ ...pending, mp: { 'transferencia:#1': { status: 'verificado' }, 'debito:': { status: 'pendiente' } } }, 'Caja', ctx, ok.deps);
  assert.deepEqual(named(ok.calls, 'setPickingWarning'), []);
  // Si Odoo falla, la venta sigue con un aviso.
  const failing = fakeDeps({ setPickingWarning: async () => { throw new Error('timeout'); } });
  await runPostConfirmSteps(pending, 'Caja', ctx, failing.deps);
  assert.match(named(failing.calls, 'setOrderWarning')[0][2], /TRANSFERENCIA PENDIENTE – NO ENTREGAR.*S9000, S9001 \(timeout\)/);
});

test('MP_VERIFY=0: claimAndConfirmPos no consulta Mercado Pago y runPostConfirmSteps no pone el aviso en los remitos', async (t) => {
  const prev = process.env.MP_VERIFY;
  process.env.MP_VERIFY = '0';
  t.after(() => { if (prev === undefined) delete process.env.MP_VERIFY; else process.env.MP_VERIFY = prev; });
  const seen = [];
  const order = confirmedForClaim({ postConfirmPending: false });
  const { deps } = fakeDeps({
    checkMpForOrder: async (id) => { seen.push(['check', id]); return { results: {} }; },
    claimOrderForConfirm: async (id, user, opts) => { seen.push(['claim', id, opts]); return { order, alreadyConfirmed: true }; },
    loadCtx: async () => ctx,
  });
  await claimAndConfirmPos('o1', { name: 'Caja', localId: 'LL' }, deps);
  assert.deepEqual(seen, [['claim', 'o1', { mp: undefined, acceptPendingTransfer: false }]]);

  const odooOrders = [{ group: 'local', odooOrderId: 9000, odooOrderName: 'S9000' }];
  const pending = { ...baseOrder(), status: 'confirmado', odooOrders, mp: { 'transferencia:#1': { status: 'pendiente' } } };
  const off = fakeDeps({
    markPickingWarningOn: async (id) => { off.calls.push(['markPickingWarningOn', id]); },
    setPickingWarning: async (...args) => { off.calls.push(['setPickingWarning', ...args]); },
  });
  await runPostConfirmSteps(pending, 'Caja', ctx, off.deps);
  assert.deepEqual(named(off.calls, 'markPickingWarningOn'), []);
  assert.deepEqual(named(off.calls, 'setPickingWarning'), []);
});
