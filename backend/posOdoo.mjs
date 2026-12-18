// Escrituras en Odoo del POS de locales. Reusa lo genérico de la feria
// (feriaOdoo/feriaPlacement no se modifican) y agrega: cliente con datos de
// ARCA, líneas con la cascada de descuentos, un pedido por depósito de origen
// (local / Rolón, spike S1b) y una sola factura para todos.
import { callKw } from './odoo.mjs';
import {
  ensureAuth, callKwReadWithRetry, docIdentityType, findIdentificationTypeIds, findProductIdBySku as findIdBySku,
} from './feriaOdoo.mjs';
import { planMoveLocations } from './feriaPlacement.mjs';
import { netOfIva, round2 } from './posPricing.mjs';
import { activeLines, shipsFromRolon, pickWebLots, isCustomLine, VARIOS_SKU } from './posLines.mjs';
import { giftOdooLine } from './posGiftCards.mjs';

// Acceso a Odoo inyectable (los tests pasan uno falso): lecturas con
// reintento de sesión, escrituras sin reintento (ver callKwReadWithRetry).
export const defaultOdoo = {
  read: callKwReadWithRetry,
  write: async (model, method, args = [], kwargs = {}) => {
    await ensureAuth();
    return callKw(model, method, args, kwargs);
  },
};

export const AFIP_RESPONSIBILITY_NAMES = {
  responsable_inscripto: 'IVA Responsable Inscripto',
  consumidor_final: 'Consumidor Final',
  monotributo: 'Responsable Monotributo',
  exento: 'IVA Sujeto Exento',
};

let responsibilityCache = null;
export async function findResponsibilityIds() {
  if (responsibilityCache) return responsibilityCache;
  const rows = await callKwReadWithRetry('l10n_ar.afip.responsibility.type', 'search_read', [
    [['name', 'in', Object.values(AFIP_RESPONSIBILITY_NAMES)]],
  ], { fields: ['id', 'name'] });
  responsibilityCache = Object.fromEntries(Object.entries(AFIP_RESPONSIBILITY_NAMES)
    .map(([code, name]) => [code, rows.find((r) => r.name === name)?.id ?? null]));
  return responsibilityCache;
}

async function allIds() {
  const [types, responsibility, arStates] = await Promise.all([findIdentificationTypeIds(), findResponsibilityIds(), listArStates()]);
  return { ...types, responsibility, arStates };
}

// Provincias de Argentina en Odoo (desplegable del cliente). Una vez por proceso.
let arStatesCache = null;
export async function listArStates() {
  if (arStatesCache) return arStatesCache;
  const rows = await callKwReadWithRetry('res.country.state', 'search_read', [
    [['country_id.code', '=', 'AR']],
  ], { fields: ['id', 'name', 'code', 'country_id'], order: 'name' });
  arStatesCache = rows.map((r) => ({ id: r.id, name: r.name, code: r.code, countryId: r.country_id?.[0] ?? null }));
  return arStatesCache;
}

const stateKey = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()
  .replace(/[^A-Z ]/g, ' ').split(/\s+/).filter((w) => w && !['DE', 'DEL', 'LA', 'E'].includes(w)).join(' ');

// descripcionProvincia de ARCA ("CIUDAD AUTONOMA BUENOS AIRES", "ENTRE RIOS")
// → id de la provincia en Odoo. null si no la reconoce. Puro.
export function matchArStateId(province, states) {
  const key = stateKey(province);
  if (!key) return null;
  if (/^(CIUDAD|CAPITAL)\b/.test(key)) return states.find((s) => s.code === 'C')?.id ?? null;
  const exact = states.find((s) => s.code !== 'C' && stateKey(s.name) === key);
  if (exact) return exact.id;
  const prefix = states.find((s) => s.code !== 'C' && (key.startsWith(`${stateKey(s.name)} `) || stateKey(s.name).startsWith(`${key} `)));
  return prefix?.id ?? null;
}

const countryOfState = (stateId, ids) => (ids.arStates ?? []).find((s) => s.id === Number(stateId))?.countryId ?? null;

function responsibilityCode(customer) {
  if (customer.afipResponsibility) return customer.afipResponsibility;
  return docIdentityType(customer.docNumber) === 'dni' ? 'consumidor_final' : null;
}

export function buildPartnerVals(customer, ids) {
  const vals = { name: customer.name, vat: customer.docNumber, phone: customer.phone, email: customer.email };
  const type = docIdentityType(customer.docNumber);
  if (type && ids[type]) vals.l10n_latam_identification_type_id = ids[type];
  const code = responsibilityCode(customer);
  if (code && ids.responsibility[code]) vals.l10n_ar_afip_responsibility_type_id = ids.responsibility[code];
  for (const field of ['street', 'city', 'zip']) if (customer[field]) vals[field] = customer[field];
  if (customer.stateId) {
    vals.state_id = Number(customer.stateId);
    const country = countryOfState(customer.stateId, ids);
    if (country) vals.country_id = country;
  }
  return vals;
}

// ARCA es la fuente de verdad de razón social, domicilio y condición de IVA;
// el email se pisa (la factura va ahí); el teléfono solo si faltaba.
export function partnerUpdate(existing, customer, ids) {
  const update = {};
  if (customer.fromArca) {
    if (customer.name && customer.name !== existing.name) update.name = customer.name;
    for (const field of ['street', 'city', 'zip']) {
      if (customer[field] && customer[field] !== (existing[field] || '')) update[field] = customer[field];
    }
  }
  const code = responsibilityCode(customer);
  const wanted = code ? ids.responsibility[code] : null;
  const current = existing.l10n_ar_afip_responsibility_type_id?.[0] ?? null;
  if (wanted && (customer.fromArca || !current) && wanted !== current) update.l10n_ar_afip_responsibility_type_id = wanted;
  if (customer.email && customer.email.toLowerCase() !== (existing.email || '').toLowerCase()) update.email = customer.email;
  if (!existing.phone && customer.phone) update.phone = customer.phone;
  // La provincia la eligió la caja (o vino de ARCA): se guarda si cambió.
  if (customer.stateId && Number(customer.stateId) !== (existing.state_id?.[0] ?? null)) {
    update.state_id = Number(customer.stateId);
    const country = countryOfState(customer.stateId, ids);
    if (country && !existing.country_id) update.country_id = country;
  }
  return Object.keys(update).length ? update : null;
}

const PARTNER_FIELDS = ['id', 'name', 'email', 'phone', 'street', 'city', 'zip', 'category_id', 'l10n_ar_afip_responsibility_type_id', 'state_id', 'country_id'];
const CODE_BY_NAME = Object.fromEntries(Object.entries(AFIP_RESPONSIBILITY_NAMES).map(([code, name]) => [name, code]));

export async function findPartnerForLookup(docNumber) {
  const digits = String(docNumber ?? '').replace(/\D/g, '');
  if (!digits) return null;
  const [p] = await callKwReadWithRetry('res.partner', 'search_read', [[['vat', '=', digits]]], { fields: PARTNER_FIELDS, limit: 1 });
  if (!p) return null;
  return {
    id: p.id, name: p.name, email: p.email || '', phone: p.phone || '', street: p.street || '', city: p.city || '', zip: p.zip || '',
    afipResponsibility: CODE_BY_NAME[p.l10n_ar_afip_responsibility_type_id?.[1]] ?? null, tagIds: p.category_id ?? [],
    stateId: p.state_id?.[0] ?? null,
  };
}

export async function findOrCreatePosPartner(customer) {
  const ids = await allIds();
  const [existing] = await callKwReadWithRetry('res.partner', 'search_read', [[['vat', '=', customer.docNumber]]], { fields: PARTNER_FIELDS, limit: 1 });
  await ensureAuth();
  if (existing) {
    const update = partnerUpdate(existing, customer, ids);
    if (update) await callKw('res.partner', 'write', [[existing.id], update]);
    return existing.id;
  }
  const [id] = await callKw('res.partner', 'create', [[buildPartnerVals(customer, ids)]]);
  return id;
}

export async function createChildPartner(vals) {
  await ensureAuth();
  const [id] = await callKw('res.partner', 'create', [[vals]]);
  return id;
}

// Contacto hijo ya existente del cliente con los mismos datos (solo lectura):
// evita un contacto duplicado en cada venta. keys = campos que deben coincidir.
export async function findChildPartner(vals, keys = ['name', 'street']) {
  const domain = [['parent_id', '=', vals.parent_id], ['type', '=', vals.type], ...keys.map((k) => [k, '=', vals[k] || false])];
  const [found] = await callKwReadWithRetry('res.partner', 'search_read', [domain], { fields: ['id'], limit: 1 });
  return found?.id ?? null;
}

// Contacto de entrega para retiros: el remito muestra dónde lo busca.
export function buildPickupPartnerVals(parentId, customerName, label, address) {
  return { parent_id: parentId, type: 'delivery', name: `${customerName} — ${label}`, street: address || false };
}

export function pickupLabelFor(line, locale, locales) {
  if (line.delivery === 'retira_local') return `Retira en Local ${locale.name}`;
  if (line.delivery === 'retira_otro_local') return `Retira en Local ${locales.find((l) => l.id === line.pickupLocalId)?.name ?? line.pickupLocalId}`;
  if (line.delivery === 'retira_rolon') return 'Retira en Rolón';
  return null;
}

// Nota de entrega del pedido y sus remitos, para que logística lo vea sin
// abrir la app: "Envío a domicilio", "Retira en Local X" o nada si todo se
// lo lleva en el momento. Puro.
export function deliveryNoteFor(groupLines, locale, locales) {
  const labels = new Set();
  const active = activeLines(groupLines);
  if (active.some((l) => l.delivery === 'envio')) labels.add('Envío a domicilio');
  for (const l of active) {
    const pickup = pickupLabelFor(l, locale, locales);
    if (pickup) labels.add(pickup);
  }
  return labels.size ? [...labels].join(' · ') : null;
}

// Nota completa del pedido y sus remitos: entrega, vendedor (en Odoo opera un
// usuario técnico) y lo que se fabrica. Puro.
export const MANUFACTURE_DAYS = 30;
export function orderNoteFor(groupLines, { sellerName } = {}, locale, locales) {
  const parts = [];
  const delivery = deliveryNoteFor(groupLines, locale, locales);
  if (delivery) parts.push(delivery);
  if (sellerName) parts.push(`Vendedor: ${sellerName}`);
  const manufacture = activeLines(groupLines).filter((l) => l.toManufacture).map((l) => l.sku);
  if (manufacture.length) parts.push(`A fabricar (${MANUFACTURE_DAYS} días): ${manufacture.join(', ')}`);
  return parts.length ? parts.join(' · ') : null;
}

// Escribe la nota de entrega en los remitos (no cancelados) del pedido.
export async function writePickingNotes(odooOrderId, note, odoo = defaultOdoo) {
  const pickings = await odoo.read('stock.picking', 'search_read', [[['sale_id', '=', odooOrderId], ['state', '!=', 'cancel']]], { fields: ['id'] });
  if (pickings.length) await odoo.write('stock.picking', 'write', [pickings.map((p) => p.id), { note }]);
}

// Aviso a logística mientras una transferencia de la venta no está acreditada.
export const PICKING_WARNING = 'TRANSFERENCIA PENDIENTE – NO ENTREGAR';
// La línea del aviso en la nota (HTML en Odoo 16, el párrafo puede traer atributos
// como style), con la raya tal cual o escapada.
const WARNING_LINE = /<p(?:\s[^>]*)?>\s*TRANSFERENCIA PENDIENTE (?:–|&ndash;|&#8211;) NO ENTREGAR\s*<\/p>/g;
const noteText = (note) => (typeof note === 'string' ? note : '');

// Agrega (on) o saca el aviso al principio de la nota de los remitos abiertos
// (no hechos ni cancelados) de esos pedidos, sin tocar el resto. Idempotente:
// solo escribe los remitos que cambian.
export async function setPickingWarning(odooOrderNames, on, odoo = defaultOdoo) {
  const names = [...new Set((odooOrderNames ?? []).filter(Boolean))];
  if (!names.length) return;
  const pickings = await odoo.read('stock.picking', 'search_read', [[['origin', 'in', names], ['state', 'not in', ['done', 'cancel']]]], { fields: ['id', 'note'] });
  for (const p of pickings) {
    const note = noteText(p.note);
    const has = note.search(WARNING_LINE) !== -1;
    if (has === on) continue;
    const next = on ? `<p>${PICKING_WARNING}</p>${note}` : note.replace(WARNING_LINE, '');
    await odoo.write('stock.picking', 'write', [[p.id], { note: next }]);
  }
}

// Venta interna (sin factura fiscal, diario VINTE): precio con IVA incluido y
// sin impuestos, como las facturas internas de administración.
const priceOf = (gross, internal) => round2(internal ? gross : netOfIva(gross));
const noTaxes = (internal) => (internal ? { taxIds: [] } : {});

// Artículo varios: en Odoo la línea dice qué se vendió ("[ARTVARIOS] Estrellas").
const customName = (l) => (isCustomLine(l) ? { name: `[${l.sku}] ${l.name}` } : {});

export function buildOdooOrderLines(lines, totals, shippingProductId, { internal = false } = {}) {
  const result = activeLines(lines).map((l) => ({
    productId: l.productId, qty: l.qty, unitPrice: priceOf(l.basePrice, internal), discountPct: round2(totals.lineDiscountPct), ...noTaxes(internal),
    ...customName(l),
  }));
  if (shippingProductId && totals.shipping > 0) {
    result.push({ productId: shippingProductId, qty: 1, unitPrice: priceOf(totals.shipping, internal), discountPct: 0, ...noTaxes(internal) });
  }
  return result;
}

// Producto de Artículo varios en Odoo: se busca por SKU (como el de envío) y
// el id queda en caché mientras corre el proceso (no cambia). Si no se
// encuentra no se guarda: se vuelve a buscar la próxima vez.
const variosIds = new Map();
export async function findVariosProductId(find = findIdBySku, cache = variosIds) {
  if (cache.has(VARIOS_SKU)) return cache.get(VARIOS_SKU);
  const id = await find(VARIOS_SKU);
  if (!id) throw new Error(`Producto de Artículo varios no encontrado en Odoo: ${VARIOS_SKU}`);
  cache.set(VARIOS_SKU, id);
  return id;
}

export function splitByOrigin(lines) {
  const active = activeLines(lines);
  return { local: active.filter((l) => !shipsFromRolon(l.origin)), rolon: active.filter((l) => shipsFromRolon(l.origin)) };
}

// Un pedido de Odoo por depósito de origen (spike S1b): primero el del local,
// después el de Rolón; los grupos vacíos no van. El costo de envío va como
// última línea del primer grupo que tiene una línea con envío (si ninguna lo
// tiene, del primer grupo). Las gift cards ya están en totals.lineDiscountPct:
// van además como línea GFT en −1 a $0 al final del primer pedido. Puro.
export function planOdooOrders({ lines, totals, locale, settings, shippingProductId, homeServiceProductId = null, internal = false, giftCards = [] }) {
  const { local, rolon } = splitByOrigin(lines);
  const groups = [
    { group: 'local', warehouseId: locale.warehouseId, lines: local },
    { group: 'rolon', warehouseId: settings.rolon.warehouseId, lines: rolon },
  ].filter((g) => g.lines.length)
    .map((g) => ({ ...g, odooLines: buildOdooOrderLines(g.lines, totals, null, { internal }) }));
  const target = groups.find((g) => g.lines.some((l) => l.delivery === 'envio')) ?? groups[0];
  if (shippingProductId && totals.shipping > 0 && target) {
    target.odooLines.push({ productId: shippingProductId, qty: 1, unitPrice: priceOf(totals.shipping, internal), discountPct: 0, ...noTaxes(internal) });
  }
  // Subida al domicilio: línea extra justo después del envío, mismo pedido.
  if (homeServiceProductId && totals.homeService > 0 && target) {
    target.odooLines.push({ productId: homeServiceProductId, qty: 1, unitPrice: priceOf(totals.homeService, internal), discountPct: 0, ...noTaxes(internal) });
  }
  if (groups[0]) for (const gift of giftCards ?? []) groups[0].odooLines.push(giftOdooLine(gift));
  return groups;
}

// Qué contacto de entrega lleva el pedido de un grupo. Puro.
export function shippingPartnerKindFor(groupLines) {
  if (groupLines.some((l) => l.delivery === 'envio')) return 'envio';
  if (groupLines.some((l) => ['retira_local', 'retira_otro_local', 'retira_rolon'].includes(l.delivery))) return 'pickup';
  return null;
}

const MOVE_FIELDS = [
  'id', 'sale_line_id', 'move_orig_ids', 'picking_id', 'product_id', 'product_uom', 'location_id', 'location_dest_id',
  'state', 'company_id',
];

// Primer tramo de cada línea. En 2 pasos (todos los locales y Rolón) el move
// del PICK NO tiene sale_line_id en este Odoo: solo el del OUT, que lo apunta
// por move_orig_ids. Se le copia el sale_line_id del OUT para que los
// planificadores de la feria (que agrupan por sale_line_id) sirvan tal cual.
// En 1 paso (sin move_orig_ids) el move de la línea es su propio primer tramo.
// Puro.
export function firstLegMoves(lineMoves, origMoves) {
  const byId = new Map(origMoves.map((m) => [m.id, m]));
  const result = [];
  for (const m of lineMoves) {
    if (m.state === 'cancel') continue;
    if (!m.move_orig_ids?.length) {
      result.push(m);
      continue;
    }
    for (const origId of m.move_orig_ids) {
      const orig = byId.get(origId);
      if (orig && orig.state !== 'cancel') result.push({ ...orig, sale_line_id: m.sale_line_id });
    }
  }
  return result;
}

// Lee los moves de esas líneas (los del OUT) y sus primeros tramos.
export async function readLegMoves(odooLineIds, odoo = defaultOdoo) {
  const lineMoves = await odoo.read('stock.move', 'search_read', [[
    ['sale_line_id', 'in', odooLineIds], ['state', '!=', 'cancel'],
  ]], { fields: MOVE_FIELDS });
  const origIds = [...new Set(lineMoves.flatMap((m) => m.move_orig_ids ?? []))];
  const origMoves = origIds.length ? await odoo.read('stock.move', 'read', [origIds], { fields: MOVE_FIELDS }) : [];
  return { lineMoves, firstLeg: firstLegMoves(lineMoves, origMoves) };
}

// Exhibición: Odoo reserva el PICK desde el Stock del almacén. Se apunta el
// move del PICK a la ubicación real y se vuelve a reservar (spike S1b: el
// do_unreserve libera todo el PICK y action_assign re-reserva todas sus
// líneas). `items`: [{ odooLineId, locationId }].
export async function alignFirstLegMoves(items, odoo = defaultOdoo) {
  if (!items.length) return [];
  const { firstLeg } = await readLegMoves(items.map((i) => i.odooLineId), odoo);
  const plan = planMoveLocations(firstLeg, items.map((i) => ({ odooLineId: i.odooLineId, location: i.locationId })), (loc) => loc);
  if (!plan.length) return [];
  const pickingIds = [...new Set(plan.map((p) => p.pickingId).filter(Boolean))];
  if (pickingIds.length) await odoo.write('stock.picking', 'do_unreserve', [pickingIds]);
  for (const { moveId, locationId } of plan) await odoo.write('stock.move', 'write', [[moveId], { location_id: locationId }]);
  if (pickingIds.length) await odoo.write('stock.picking', 'action_assign', [pickingIds]);
  return plan;
}

// Pedidos de una venta que ya existen en Odoo para ese depósito (solo
// lectura). Si la respuesta de un create se perdió después de que Odoo lo
// guardó, el reintento lo encuentra acá en vez de crear otro.
export function findSaleOrdersByRef({ clientOrderRef, warehouseId, teamId }, odoo = defaultOdoo) {
  return odoo.read('sale.order', 'search_read', [[
    ['client_order_ref', '=', clientOrderRef], ['warehouse_id', '=', warehouseId], ['team_id', '=', teamId], ['state', '!=', 'cancel'],
  ]], { fields: ['id', 'name', 'state'] });
}

// Lotes con stock en la ubicación web para el traslado a Rolón.
export async function webLotsFor(productIds, locationId, odoo = defaultOdoo) {
  if (!productIds.length) return new Map();
  const quants = await odoo.read('stock.quant', 'search_read', [[
    ['product_id', 'in', productIds], ['location_id', '=', locationId], ['lot_id', '!=', false], ['quantity', '>', 0],
  ]], { fields: ['product_id', 'lot_id', 'quantity'] });
  return pickWebLots(quants);
}

// Traslado sin cajas físicas: motivo + "Sin bultos" (los dos obligatorios al validar).
export function markVirtualTransfer(pickingId, reason, odoo = defaultOdoo) {
  return odoo.write('stock.picking', 'write', [[pickingId], { x_motivo_transferencia: reason, x_sin_bultos: true }]);
}

export function readOrderStates(odooOrderIds, odoo = defaultOdoo) {
  return odoo.read('sale.order', 'read', [odooOrderIds], { fields: ['id', 'name', 'state'] });
}

// Lo que falta cobrar de una factura publicada (amount_residual).
export async function readInvoiceResidual(invoiceId) {
  const [move] = await callKwReadWithRetry('account.move', 'read', [[invoiceId]], { fields: ['state', 'amount_residual'] });
  return move?.state === 'posted' ? Number(move.amount_residual) || 0 : 0;
}

// Cobro directo de una caja: la línea de cobro entrante cuya cuenta es la de la
// propia caja (la configura administración en Odoo). Solo en diarios de
// efectivo: Mercado Pago y los bancos tienen extracto importado y se duplicaría.
export function pickDirectMethodLine(journal, lines, paymentType = 'inbound') {
  if (journal?.type !== 'cash' || !journal.default_account_id) return null;
  const accountId = journal.default_account_id[0];
  const ids = lines.filter((l) => l.payment_type === paymentType && l.payment_account_id && l.payment_account_id[0] === accountId).map((l) => l.id);
  return ids.length ? Math.min(...ids) : null;
}

const DIRECT_LINE_CACHE_MS = 10 * 60 * 1000;
const directLines = new Map();
// Solo se cachea la línea encontrada: una caja sin cobro directo se vuelve a
// consultar, así se usa apenas administración la configura.
// Entrante (cobros) o saliente (reintegros): `paymentType`. Se acepta `read` como segundo argumento.
export async function findDirectPaymentMethodLineId(journalId, paymentType = 'inbound', read = callKwReadWithRetry) {
  if (typeof paymentType === 'function') [read, paymentType] = [paymentType, 'inbound'];
  const key = `${journalId}:${paymentType}`;
  const hit = directLines.get(key);
  if (hit && Date.now() - hit.at < DIRECT_LINE_CACHE_MS) return hit.id;
  const [journal] = await read('account.journal', 'read', [[journalId]], { fields: ['type', 'default_account_id'] });
  const lines = await read('account.payment.method.line', 'search_read', [[['journal_id', '=', journalId]]], { fields: ['payment_type', 'payment_account_id'] });
  const id = pickDirectMethodLine(journal, lines, paymentType);
  if (id) directLines.set(key, { at: Date.now(), id });
  return id;
}

// Registra un cobro en la factura (asistente "Registrar pago" de Odoo): la
// factura queda pagada o parcialmente pagada. `paymentMethodLineId`: con el
// cobro directo de una caja, el pago va a la cuenta de la caja y queda
// conciliado (no pasa por Recibos pendientes).
// Devuelve el id del `account.payment` creado (o null si no se pudo leer).
// `currencyId`: cobro en otra moneda (USD: `amount` en dólares). `writeoff =
// { accountId, label }`: la diferencia que quede se cancela contra esa cuenta
// (centavos de cambio); sin él, la diferencia queda abierta.
export async function registerInvoicePayment(invoiceId, {
  journalId, amount, date, memo, paymentMethodLineId = null, currencyId = null, writeoff = null,
}, odoo = defaultOdoo) {
  const context = { active_model: 'account.move', active_ids: [invoiceId], active_id: invoiceId };
  const [wizardId] = await odoo.write('account.payment.register', 'create', [[{
    journal_id: journalId, amount, payment_date: date, communication: memo,
    ...(paymentMethodLineId ? { payment_method_line_id: paymentMethodLineId } : {}),
    ...(currencyId ? { currency_id: currencyId } : {}),
    ...(writeoff
      ? { payment_difference_handling: 'reconcile', writeoff_account_id: writeoff.accountId, writeoff_label: writeoff.label }
      : { payment_difference_handling: 'open' }),
  }]], { context });
  await odoo.write('account.payment.register', 'action_create_payments', [[wizardId]], { context });
  // El asistente no devuelve el pago: se busca por el memo (su `ref`), único en
  // la venta. Si la búsqueda falla el cobro ya está hecho: null, nunca tira
  // (tirar acá haría que un reintento lo repita).
  try {
    const [payment] = await odoo.read('account.payment', 'search_read', [[
      ['ref', '=', memo], ['journal_id', '=', journalId], ['state', '!=', 'cancel'],
    ]], { fields: ['id'], order: 'id desc', limit: 1 });
    return payment?.id ?? null;
  } catch {
    return null;
  }
}

// Vuelto en pesos de un cobro en dólares: el cobro USD pagó la factura y dejó
// un sobrante a favor del cliente; este pago saliente en pesos (desde la caja
// de pesos) lo cancela conciliando las dos líneas de deudores. `partnerId`
// null → el del cobro USD. Reintentable: busca el pago por su memo antes de
// crear otro. Devuelve el id del pago.
export async function registerChangePayment({ partnerId = null, journalId, amount, date, memo, paymentMethodLineId = null, invoiceId }, odoo = defaultOdoo) {
  let usdLine;
  const findUsdLine = async () => {
    if (usdLine) return usdLine;
    [usdLine] = await odoo.read('account.move.line', 'search_read', [[
      ['matched_debit_ids.debit_move_id.move_id', '=', invoiceId], ['account_id.account_type', '=', 'asset_receivable'],
      ['reconciled', '=', false], ['parent_state', '=', 'posted'], ['currency_id', '=', ARS_CURRENCY_ID],
    ]], { fields: ['id', 'partner_id'], limit: 1 });
    if (!usdLine) throw new Error('no se encontró el cobro en dólares abierto de la factura');
    return usdLine;
  };
  const [existing] = await odoo.read('account.payment', 'search_read', [[
    ['ref', '=', memo], ['journal_id', '=', journalId], ['payment_type', '=', 'outbound'], ['partner_type', '=', 'customer'], ['state', '!=', 'cancel'],
  ]], { fields: ['id', 'state'], limit: 1 });
  let paymentId = existing?.id;
  if (!paymentId) {
    const partner = partnerId ?? (await findUsdLine()).partner_id?.[0];
    const created = await odoo.write('account.payment', 'create', [{
      payment_type: 'outbound', partner_type: 'customer', partner_id: partner, amount, journal_id: journalId, date, ref: memo,
      ...(paymentMethodLineId ? { payment_method_line_id: paymentMethodLineId } : {}),
    }]);
    paymentId = Array.isArray(created) ? created[0] : created;
  }
  if (existing?.state !== 'posted') await odoo.write('account.payment', 'action_post', [[paymentId]]);
  const [changeLine] = await odoo.read('account.move.line', 'search_read', [[
    ['payment_id', '=', paymentId], ['account_id.account_type', '=', 'asset_receivable'], ['reconciled', '=', false],
  ]], { fields: ['id'], limit: 1 });
  if (!changeLine) return paymentId; // ya conciliado (un intento anterior)
  await odoo.write('account.move.line', 'reconcile', [[(await findUsdLine()).id, changeLine.id]]);
  return paymentId;
}

// Una sola factura para todos los pedidos de la venta (spike S1b): el
// asistente con todos en sale_order_ids y en active_ids.
export async function createInvoiceForOrders(odooOrderIds) {
  await ensureAuth();
  const context = { active_model: 'sale.order', active_ids: odooOrderIds, active_id: odooOrderIds[0] };
  const [wizardId] = await callKw('sale.advance.payment.inv', 'create', [[{
    advance_payment_method: 'delivered', sale_order_ids: [[6, 0, odooOrderIds]],
  }]], { context });
  await callKw('sale.advance.payment.inv', 'create_invoices', [[wizardId]], { context });
}

// ¿Se validó algún remito del pedido (PICK u OUT)? hasDeliveredMoves solo ve
// los moves con sale_line_id (los del OUT); un PICK hecho ya movió stock.
export async function hasDoneTransfers(odooOrderId) {
  const count = await callKwReadWithRetry('stock.picking', 'search_count', [
    [['sale_id', '=', odooOrderId], ['state', '=', 'done']],
  ]);
  return count > 0;
}

export {
  findPaymentMethodId, findProductIdBySku, buildSaleOrderPayload, buildShippingPartnerVals, createSaleOrder,
  confirmSaleOrder, readOrderName, readOrderLineIds, cancelSaleOrder, hasDeliveredMoves,
  findOrderInvoices, createInvoiceFromOrder, postInvoice, planInvoiceStep, invoiceWizardContext,
} from './feriaOdoo.mjs';

// Opciones para los desplegables del Admin (solo lectura).
export async function listOdooOptions() {
  const read = (model, domain, fields) => callKwReadWithRetry(model, 'search_read', [domain], { fields });
  const [warehouses, locations, teams, journals, pricelists, pickingTypes, tags, paymentJournals] = await Promise.all([
    read('stock.warehouse', [], ['id', 'name', 'code']),
    read('stock.location', [['usage', '=', 'internal']], ['id', 'complete_name']),
    read('crm.team', [], ['id', 'name']),
    read('account.journal', [['type', '=', 'sale']], ['id', 'name']),
    read('product.pricelist', [], ['id', 'name']),
    read('stock.picking.type', [['code', '=', 'outgoing']], ['id', 'name', 'warehouse_id']),
    read('res.partner.category', [], ['id', 'name']),
    read('account.journal', [['type', 'in', ['cash', 'bank']]], ['id', 'name']),
  ]);
  return { warehouses, locations, teams, journals, pricelists, pickingTypes, tags, paymentJournals };
}

// Cierre de caja (cobros etapa 2): asientos manuales en el diario de la caja.
export async function findAccountIdsByCode(codes, read = callKwReadWithRetry) {
  const rows = await read('account.account', 'search_read', [[['code', 'in', codes], ['deprecated', '=', false]]], { fields: ['code'] });
  return Object.fromEntries(rows.map((r) => [r.code, r.id]));
}

export async function journalDefaultAccountIds(journalIds, read = callKwReadWithRetry) {
  const rows = await read('account.journal', 'read', [journalIds], { fields: ['default_account_id'] });
  return Object.fromEntries(rows.filter((r) => r.default_account_id).map((r) => [r.id, r.default_account_id[0]]));
}

export async function findEntryByRef(ref, read = callKwReadWithRetry) {
  const [found] = await read('account.move', 'search_read', [[['ref', '=', ref], ['move_type', '=', 'entry'], ['state', '!=', 'cancel']]], { fields: ['name', 'state'], limit: 1 });
  return found ? { id: found.id, name: found.name, state: found.state } : null;
}

export async function postEntry(moveId, { write = callKw, read = callKwReadWithRetry, auth = ensureAuth } = {}) {
  await auth();
  await write('account.move', 'action_post', [[moveId]]);
  const [m] = await read('account.move', 'read', [[moveId]], { fields: ['name', 'state'] });
  return { id: moveId, name: m.name, state: m.state };
}

export async function createPostedEntry({ journalId, date, ref, lines }, io = {}) {
  const { write = callKw, auth = ensureAuth } = io;
  await auth();
  const created = await write('account.move', 'create', [{
    move_type: 'entry', journal_id: journalId, date, ref,
    line_ids: lines.map((l) => [0, 0, { account_id: l.accountId, name: l.name, debit: l.debit, credit: l.credit }]),
  }]);
  const moveId = Array.isArray(created) ? created[0] : created;
  return postEntry(moveId, { ...io, write, auth });
}


// Productos de gift card (SKU GFT...): uno por monto.
export async function findGiftCardProducts() {
  return callKwReadWithRetry('product.product', 'search_read', [[['default_code', '=like', 'GFT%'], ['active', '=', true]]], {
    fields: ['id', 'default_code', 'lst_price'],
  });
}

// ---- Cotización del dólar en Odoo ----
export const USD_CURRENCY_ID = 2;
// Pesos (moneda de la compañía): el cobro en Efectivo USD va en pesos a los diarios de dólares.
export const ARS_CURRENCY_ID = 20;
const FX_COMPANY_ID = 1;

const usdRateDomain = (date) => [['currency_id', '=', USD_CURRENCY_ID], ['name', '=', date], ['company_id', '=', FX_COMPANY_ID]];

async function readUsdRateRow(date, read) {
  const rows = await read('res.currency.rate', 'search_read', [usdRateDomain(date)], { fields: ['inverse_company_rate'], limit: 1 });
  return rows?.[0] ?? null;
}

// Pesos por dólar que Odoo tiene para `date`, o null si no hay cotización.
export async function readOdooUsdRate(date, read = callKwReadWithRetry) {
  const row = await readUsdRateRow(date, read);
  return row ? row.inverse_company_rate : null;
}

// Escribe la cotización USD del día sin pisar una existente: si ya hay una igual
// devuelve su id; si hay otra distinta tira error. Devuelve el id del registro.
export async function writeOdooUsdRate(date, rate, { read = callKwReadWithRetry, write = callKw, auth = ensureAuth } = {}) {
  const row = await readUsdRateRow(date, read);
  if (row) {
    if (Math.abs(row.inverse_company_rate - rate) < 0.005) return row.id;
    throw new Error(`Odoo ya tiene otra cotización USD para ${date}: ${row.inverse_company_rate}`);
  }
  await auth();
  return write('res.currency.rate', 'create', [{
    currency_id: USD_CURRENCY_ID, name: date, company_id: FX_COMPANY_ID, inverse_company_rate: rate,
  }]);
}
