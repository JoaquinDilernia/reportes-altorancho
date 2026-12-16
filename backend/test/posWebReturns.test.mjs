import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STATUSES, TRANSITIONS, assertTransition, canEdit, validateDraft, businessDaysBetween,
  isLate, suggestedDestination, computeMoney, buildOdooNoteLines, historyEntry,
} from '../posWebReturns.mjs';

const settings = { webReturns: {
  windowBusinessDays: 30, holidays: [],
  destinations: [{ id: 'fallas', label: 'Fallas', locationId: 1 }, { id: 'ecommerce', label: 'Ecommerce', locationId: 2 }],
  defaultDestinationByReason: { falla: 'fallas', disconformidad: 'ecommerce' },
} };

const baseDraft = (over = {}) => ({
  kind: 'cambio', reason: 'disconformidad', channel: 'manual',
  customer: { name: ' Ana ', phone: '1155', address: 'Calle 1', zone: 'amba' },
  purchase: { source: 'web', ref: '123456' },
  returnLines: [{ productId: 1, qty: '1', unitValue: '100' }],
  newLines: [{ productId: 2, qty: 1, price: 120 }],
  evidence: [],
  logistics: { mode: 'retiro_domicilio' },
  ...over,
});

test('statuses y transiciones', () => {
  assert.equal(STATUSES.length, 8);
  assert.deepEqual(TRANSITIONS.close.from, ['recibida', 'reintegrada']);
  assert.equal(assertTransition({ status: 'pendiente_aprobacion' }, 'approve'), 'aprobada');
  assert.throws(() => assertTransition({ status: 'aprobada' }, 'approve'), /No se puede aprobar/);
  assert.throws(() => assertTransition({ status: 'aprobada' }, 'x'), /Acción desconocida: x/);
  assert.equal(assertTransition({ status: 'aprobada', money: { refundPending: 500 } }, 'receive'), 'reintegro_pendiente');
  assert.equal(assertTransition({ status: 'aprobada', money: { refundPending: 0 } }, 'receive'), 'recibida');
  assert.equal(canEdit({ status: 'pendiente_aprobacion' }), true);
  assert.equal(canEdit({ status: 'aprobada' }), false);
});

test('businessDaysBetween e isLate', () => {
  assert.equal(businessDaysBetween('2026-11-20', '2026-11-27', []), 5);
  assert.equal(businessDaysBetween('2026-12-04', '2026-12-09', ['2026-12-08']), 2);
  assert.equal(businessDaysBetween('2026-11-27', '2026-11-20', []), 0);
  assert.equal(businessDaysBetween('2026-11-20T01:00:00Z', '2026-11-27T12:00:00Z', []), 6); // 01:00Z = jueves 19 en Argentina
  const s = (n) => ({ webReturns: { windowBusinessDays: n, holidays: [] } });
  // 6 días hábiles tras el viernes 2026-11-20 -> hasta 2026-11-30 son 6
  assert.equal(isLate('2026-11-20', '2026-11-30', s(5)), true);
  assert.equal(isLate('2026-11-20', '2026-11-30', s(6)), false);
});

test('suggestedDestination', () => {
  assert.equal(suggestedDestination('falla', settings), 'fallas');
  assert.equal(suggestedDestination('disconformidad', settings), 'ecommerce');
});

test('computeMoney', () => {
  const r = (v) => [{ qty: 1, unitValue: v }];
  const n = (v) => [{ qty: 1, price: v }];
  assert.equal(computeMoney({ kind: 'cambio', returnLines: r(10000), newLines: n(12500), shippingCharge: 3000 }).differenceToCollect, 5500);
  assert.equal(computeMoney({ kind: 'cambio', returnLines: r(10000), newLines: n(8000), shippingCharge: 0 }).refundPending, 2000);
  const d = computeMoney({ kind: 'devolucion', returnLines: r(10000), newLines: [], shippingCharge: 0 });
  assert.equal(d.refundPending, 10000);
  assert.equal(d.newValue, 0);
});

test('validateDraft', () => {
  const ok = validateDraft(baseDraft(), { settings });
  assert.equal(ok.customer.name, 'Ana');
  assert.equal(ok.returnLines[0].qty, 1);
  assert.equal(ok.returnLines[0].destinationId, 'ecommerce');
  assert.equal(ok.logistics.payer, 'cliente');
  assert.equal(ok.logistics.shippingCharge, 0);
  assert.equal(validateDraft(baseDraft({ reason: 'falla', evidence: [{ storagePath: 'a' }] }), { settings }).logistics.payer, 'altorancho');
  assert.throws(() => validateDraft(baseDraft({ reason: 'falla' }), { settings }), /fotos o video/);
  assert.doesNotThrow(() => validateDraft(baseDraft({ reason: 'falla' }), { settings, requireEvidence: false }));
  assert.throws(() => validateDraft(baseDraft({ reason: '' }), { settings }), /Falta el motivo/);
  assert.throws(() => validateDraft(baseDraft({ returnLines: [] }), { settings }), /Elegí qué producto vuelve/);
  assert.throws(() => validateDraft(baseDraft({ newLines: [] }), { settings }), /Elegí el producto nuevo/);
  assert.throws(() => validateDraft(baseDraft({ logistics: {} }), { settings }), /Elegí cómo vuelve el producto/);
  assert.throws(() => validateDraft(baseDraft({ kind: 'otro' }), { settings }), /tipo/i);
});

test('buildOdooNoteLines', () => {
  const lines = buildOdooNoteLines({
    reason: 'falla', reasonLabel: 'Rotura', reasonNote: 'Llegó roto', productOrigin: 'IMPORTADO',
    customer: { name: 'Ana', phone: '1155', address: 'Calle 1' }, purchase: { ref: '123456' },
    logistics: { mode: 'retiro_domicilio' }, number: 'CW-000123',
  });
  assert.deepEqual(lines.slice(0, 3), ['IMPORTADO', 'ROTURA', 'ENVIO NUESTRO']);
  assert.equal(lines.length, 4);
  assert.match(lines[3], /CAMBIO PEDIDO ORIGINAL 123456/);
  assert.ok(lines[3].endsWith('CW-000123'));
  const l2 = buildOdooNoteLines({ reason: 'disconformidad', customer: { name: 'B' }, purchase: { ref: '9' }, logistics: { mode: 'envio_cliente' }, number: 'CW-1' });
  assert.deepEqual(l2.slice(0, 2), ['DISCONFORMIDAD', 'ENVIO EXTERNO']);
  assert.ok(!/undefined|  /.test(l2[2]));
  assert.match(l2[2], /ENVIO NUBE/);
});

test('historyEntry', () => {
  const now = new Date();
  assert.deepEqual(historyEntry('approve', 'u', undefined, now), { at: now, by: 'u', action: 'approve', diff: null });
});

// ---- Pedido de Cami: prioridad, color, motivo por línea, reemplazo pedido ----
import {
  validateLocalDraft, normalizePriority, normalizeRequestedLines, findDuplicate, metaPatch, cleanNote,
  filterAndSortWebReturns, matchesQuery, sourceOf, NOTE_MAX,
} from '../posWebReturns.mjs';

test('validateDraft: prioridad, color y motivo por línea, reemplazo pedido', () => {
  const d = validateDraft(baseDraft({
    priority: 'Crítica',
    returnLines: [{ productId: 1, qty: 1, unitValue: 100, color: ' Verde ', reasonNote: ' Pata floja ' }],
    requestedNewLines: [{ name: ' Silla Tube ', color: 'negro', qty: '2' }, { name: '', qty: 1 }, { name: 'Mesa', qty: 0 }],
  }), { settings });
  assert.equal(d.priority, 'critica');
  assert.equal(d.cambioLocal, false);
  assert.equal(d.returnLines[0].color, 'Verde');
  assert.equal(d.returnLines[0].reasonNote, 'Pata floja');
  assert.deepEqual(d.requestedNewLines, [{ name: 'Silla Tube', color: 'negro', qty: 2 }, { name: 'Mesa', color: '', qty: 1 }]);
  assert.equal(validateDraft(baseDraft({ priority: 'urgentísima' }), { settings }).priority, 'normal');
  assert.equal(validateDraft(baseDraft(), { settings }).priority, 'normal');
  assert.deepEqual(validateDraft(baseDraft(), { settings }).requestedNewLines, []);
});

test('normalizePriority y normalizeRequestedLines', () => {
  assert.equal(normalizePriority('ALTA'), 'alta');
  assert.equal(normalizePriority(' critica '), 'critica');
  assert.equal(normalizePriority(null), 'normal');
  assert.equal(normalizePriority('baja'), 'normal');
  assert.deepEqual(normalizeRequestedLines('x'), []);
  assert.deepEqual(normalizeRequestedLines([{ name: 'A', qty: 2.7 }]), [{ name: 'A', color: '', qty: 2 }]);
});

test('validateDraft: cambio con solo reemplazo pedido pasa como borrador, no para aprobar', () => {
  const draft = baseDraft({ newLines: [], requestedNewLines: [{ name: 'Silla', color: 'verde', qty: 1 }] });
  assert.doesNotThrow(() => validateDraft(draft, { settings }));
  assert.throws(() => validateDraft(draft, { settings, forApproval: true }), /Elegí el producto nuevo/);
  assert.throws(() => validateDraft(baseDraft({ newLines: [{ productId: 0, name: 'x', qty: 1 }] }), { settings, forApproval: true }), /Elegí el producto nuevo/);
  assert.doesNotThrow(() => validateDraft(baseDraft(), { settings, forApproval: true }));
  assert.doesNotThrow(() => validateDraft(baseDraft({ kind: 'devolucion', newLines: [] }), { settings, forApproval: true }));
  assert.throws(() => validateDraft(baseDraft({ newLines: [], requestedNewLines: [] }), { settings }), /Elegí el producto nuevo/);
});

const localInput = (o = {}) => ({
  kind: 'cambio', reason: 'disconformidad', reasonNote: 'No le gustó', channel: 'whatsapp', botConversationId: 'c1',
  customer: { name: ' Ana Perez ', phone: '1155' },
  purchase: { localName: 'Alcorta', ref: 'T-123' }, localReason: 'Vive en Córdoba',
  returnLines: [{ name: 'Silla Tube', color: 'verde', qty: 2, reasonNote: 'Color distinto', purchaseLineId: 9, unitValue: 999 }],
  requestedNewLines: [{ name: 'Silla Tube', color: 'negro', qty: 2 }],
  priority: 'alta',
  ...o,
});

test('validateLocalDraft: CAMBIO LOCAL en texto libre, sin valores ni compra de Odoo', () => {
  const d = validateLocalDraft(localInput());
  assert.equal(d.cambioLocal, true);
  assert.equal(d.localReason, 'Vive en Córdoba');
  assert.equal(d.priority, 'alta');
  assert.equal(d.customer.name, 'Ana Perez');
  assert.deepEqual(d.purchase, { source: 'local', localName: 'Alcorta', ref: 'T-123', purchaseId: null, tnOrderId: null, date: null, late: false });
  assert.deepEqual(d.returnLines, [{ name: 'Silla Tube', color: 'verde', qty: 2, reasonNote: 'Color distinto', productId: 0 }]);
  assert.deepEqual(d.newLines, []);
  assert.deepEqual(d.requestedNewLines, [{ name: 'Silla Tube', color: 'negro', qty: 2 }]);
  assert.equal(d.logistics.mode, null);
  assert.equal(d.logistics.payer, 'cliente');
  assert.equal(validateLocalDraft(localInput({ reason: 'falla' })).logistics.payer, 'altorancho');
  assert.equal(validateLocalDraft(localInput({ logistics: { mode: 'envio_cliente' } })).logistics.mode, 'envio_cliente');
  assert.equal(validateLocalDraft(localInput({ priority: 'x' })).priority, 'normal');
  assert.equal(validateLocalDraft(localInput({ purchase: {} })).purchase.ref, '');
});

test('validateLocalDraft: obligatorios', () => {
  assert.throws(() => validateLocalDraft(localInput({ localReason: ' ' })), /no puede ir al local/);
  assert.throws(() => validateLocalDraft(localInput({ customer: { name: '' } })), /nombre del cliente/);
  assert.throws(() => validateLocalDraft(localInput({ returnLines: [] })), /qué producto vuelve/);
  assert.throws(() => validateLocalDraft(localInput({ returnLines: [{ name: '', qty: 1 }] })), /nombre y cantidad/);
  assert.throws(() => validateLocalDraft(localInput({ returnLines: [{ name: 'Silla', qty: 0 }] })), /nombre y cantidad/);
  assert.throws(() => validateLocalDraft(localInput({ kind: 'otro' })), /Tipo inválido/);
  assert.throws(() => validateLocalDraft(localInput({ reason: 'otro' })), /Motivo inválido/);
  assert.throws(() => validateLocalDraft(localInput({ logistics: { mode: 'avion' } })), /Modo de envío/);
});

test('findDuplicate: misma conversación activa (web: mismo pedido; local: otra CAMBIO LOCAL)', () => {
  const active = [
    { id: 'a', status: 'pendiente_aprobacion', botConversationId: 'c1', purchase: { ref: '123' } },
    { id: 'b', status: 'aprobada', botConversationId: 'c1', cambioLocal: true, purchase: { source: 'local', ref: '' } },
    { id: 'c', status: 'rechazada', botConversationId: 'c2', purchase: { ref: '555' } },
  ];
  assert.equal(findDuplicate(active, { botConversationId: 'c1', ref: '#123' })?.id, 'a');
  assert.equal(findDuplicate(active, { botConversationId: 'c1', ref: '999' }), null);
  assert.equal(findDuplicate(active, { botConversationId: 'c1', cambioLocal: true })?.id, 'b');
  assert.equal(findDuplicate(active, { botConversationId: 'c2', ref: '555' }), null, 'rechazada no cuenta');
  assert.equal(findDuplicate(active, { botConversationId: 'c9', ref: '123' }), null);
  assert.equal(findDuplicate(active, { botConversationId: '', ref: '123' }), null);
  assert.equal(findDuplicate([active[1]], { botConversationId: 'c1', ref: '' }), null, 'una CAMBIO LOCAL no frena una web');
});

test('metaPatch y cleanNote', () => {
  assert.deepEqual(metaPatch({ priority: 'normal', assignee: null }, { priority: 'Crítica', assignee: ' Cami ' }), { priority: 'critica', assignee: 'Cami' });
  assert.deepEqual(metaPatch({ priority: 'alta', assignee: 'Cami' }, { priority: 'alta', assignee: 'Cami' }), {});
  assert.deepEqual(metaPatch({}, { priority: 'normal' }), {}, 'sin prioridad = normal');
  assert.deepEqual(metaPatch({ assignee: 'Cami' }, { assignee: '' }), { assignee: null });
  assert.deepEqual(metaPatch({ assignee: 'Cami' }, {}), {});
  assert.throws(() => metaPatch({}, { priority: 'baja' }), /Prioridad inválida/);
  assert.equal(cleanNote('  hola '), 'hola');
  assert.throws(() => cleanNote(' '), /Escribí la nota/);
  assert.equal(cleanNote('x'.repeat(NOTE_MAX)).length, NOTE_MAX);
  assert.throws(() => cleanNote('x'.repeat(NOTE_MAX + 1)), /hasta 2000 caracteres/);
});

const row = (id, o = {}) => ({
  id, number: `CW-00000${id}`, kind: 'cambio', reason: 'disconformidad', priority: 'normal', assignee: null,
  customer: { name: 'Ana', phone: '1155' }, purchase: { source: 'web', ref: `R${id}` },
  returnLines: [{ name: 'Taza' }], logistics: { payer: 'cliente' }, createdAt: `2026-12-0${id}T10:00:00.000Z`, ...o,
});

test('filterAndSortWebReturns: orden por prioridad y antigüedad', () => {
  const rows = [
    row(1), row(2, { priority: 'critica' }), row(3, { priority: 'alta' }), row(4, { priority: 'critica' }), row(5, { priority: undefined }),
  ];
  assert.deepEqual(filterAndSortWebReturns(rows).map((r) => r.id), [2, 4, 3, 1, 5]);
  assert.deepEqual(filterAndSortWebReturns(rows, { sort: 'recent' }).map((r) => r.id), [4, 2, 3, 5, 1]);
  assert.deepEqual(rows.map((r) => r.id), [1, 2, 3, 4, 5], 'no muta la entrada');
  assert.throws(() => filterAndSortWebReturns(rows, { sort: 'raro' }), /Filtro inválido: sort/);
});

test('filterAndSortWebReturns: filtros', () => {
  const rows = [
    row(1, { priority: 'alta', assignee: 'Cami' }),
    row(2, { kind: 'devolucion', reason: 'falla', logistics: { payer: 'altorancho' } }),
    row(3, { cambioLocal: true, purchase: { source: 'local', localName: 'Belgrano', ref: '' }, returnLines: [{ name: 'Silla Tube' }] }),
    row(4, { requestedNewLines: [{ name: 'Mesa Ratona' }], customer: { name: 'Zoe', phone: '22' } }),
  ];
  const ids = (q) => filterAndSortWebReturns(rows, q).map((r) => r.id);
  assert.deepEqual(ids({ priority: 'alta' }), [1]);
  assert.deepEqual(ids({ priority: 'alta,normal' }), [1, 2, 3, 4]);
  assert.deepEqual(ids({ kind: 'devolucion' }), [2]);
  assert.deepEqual(ids({ reason: 'falla' }), [2]);
  assert.deepEqual(ids({ source: 'local' }), [3]);
  assert.deepEqual(ids({ source: 'web' }), [1, 2, 4]);
  assert.deepEqual(ids({ payer: 'altorancho' }), [2]);
  assert.deepEqual(ids({ assignee: 'cami' }), [1]);
  assert.deepEqual(ids({ assignee: 'sin_asignar' }), [2, 3, 4]);
  assert.deepEqual(ids({ q: 'silla' }), [3], 'busca en productos');
  assert.deepEqual(ids({ q: 'ratona' }), [4], 'y en el reemplazo pedido');
  assert.deepEqual(ids({ q: 'zoe' }), [4]);
  assert.deepEqual(ids({ q: 'CW-000002' }), [2]);
  assert.deepEqual(ids({ q: 'r1' }), [1], 'número de pedido');
  assert.deepEqual(ids({ priority: 'normal', kind: 'cambio', source: 'web' }), [4]);
  for (const k of ['priority', 'kind', 'reason', 'source', 'payer']) {
    assert.throws(() => filterAndSortWebReturns(rows, { [k]: 'cualquiera' }), new RegExp(`Filtro inválido: ${k}`));
  }
  assert.equal(sourceOf({}), 'web');
  assert.equal(matchesQuery({ number: 'CW-1' }, ''), true);
});

test('validateDraft: cambio por el mismo producto carga el reemplazo solo', () => {
  const returnLines = [{ productId: 76253, sku: 'IME067CL', name: 'LAMPARA LED INALAMBRICA METAL FORMA CÚPULA CELESTE', qty: 1, unitValue: 39990 }];
  const same = validateDraft(baseDraft({ newLines: [], returnLines,
    requestedNewLines: [{ name: 'Lámpara LED inalámbrica metal forma cúpula celeste', color: 'celeste', qty: 1 }] }), { settings });
  assert.deepEqual(same.newLines, [{ productId: 76253, sku: 'IME067CL', name: 'LAMPARA LED INALAMBRICA METAL FORMA CÚPULA CELESTE', qty: 1, price: 39990 }]);
  assert.equal(computeMoney(same).differenceToCollect, 0);
  assert.equal(computeMoney(same).refundPending, 0);
  const other = validateDraft(baseDraft({ newLines: [], returnLines,
    requestedNewLines: [{ name: 'Lámpara LED inalámbrica metal forma cúpula rosa', qty: 1 }] }), { settings });
  assert.deepEqual(other.newLines, []);
  const devol = validateDraft(baseDraft({ kind: 'devolucion', newLines: [], returnLines,
    requestedNewLines: [{ name: 'Lámpara LED inalámbrica metal forma cúpula celeste', qty: 1 }] }), { settings });
  assert.deepEqual(devol.newLines, []);
});

test('zona según el envío del pedido: CP 1000-1999 AMBA, resto interior; sin CP por provincia', async () => {
  const { zoneFromShipping } = await import('../posWebReturnsDraft.mjs');
  assert.equal(zoneFromShipping({ zip: '4401', province: 'Salta' }), 'interior');
  assert.equal(zoneFromShipping({ zip: '1642', province: 'Buenos Aires' }), 'amba');
  assert.equal(zoneFromShipping({ zip: 'C1425', province: 'Capital Federal' }), 'amba');
  assert.equal(zoneFromShipping({ zip: '7600', province: 'Buenos Aires' }), 'interior');
  assert.equal(zoneFromShipping({ province: 'Córdoba' }), 'interior');
  assert.equal(zoneFromShipping({ province: 'Ciudad Autónoma de Buenos Aires' }), 'amba');
  assert.equal(zoneFromShipping({}), null);
});

test('nota de Odoo: retiro en el interior va como ENVIO EXTERNO (transporte externo)', () => {
  const base = { reasonLabel: 'Falla', purchase: { ref: '64798' }, logistics: { mode: 'retiro_domicilio' } };
  const amba = buildOdooNoteLines({ ...base, customer: { zone: 'amba' } });
  assert.ok(amba.includes('ENVIO NUESTRO'));
  const interior = buildOdooNoteLines({ ...base, customer: { zone: 'interior' } });
  assert.ok(interior.includes('ENVIO EXTERNO'));
  assert.ok(!interior.includes('ENVIO NUESTRO'));
  assert.match(interior.at(-1), /ENVIO EXTERNO/);
});
