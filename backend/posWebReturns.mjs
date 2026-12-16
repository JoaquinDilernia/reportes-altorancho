// Reglas puras de cambios/devoluciones web (sin Firestore ni Odoo).
import { round2 } from './posPricing.mjs';

export const STATUSES = ['pendiente_aprobacion', 'rechazada', 'derivada_local', 'aprobada', 'recibida', 'reintegro_pendiente', 'reintegrada', 'cerrada'];

export const TRANSITIONS = {
  approve: { from: ['pendiente_aprobacion'], to: 'aprobada' },
  reject: { from: ['pendiente_aprobacion'], to: 'rechazada' },
  derive: { from: ['pendiente_aprobacion'], to: 'derivada_local' },
  receive: { from: ['aprobada'], to: 'recibida' },
  refundDone: { from: ['reintegro_pendiente'], to: 'reintegrada' },
  close: { from: ['recibida', 'reintegrada'], to: 'cerrada' },
};
const VERBS = { approve: 'aprobar', reject: 'rechazar', derive: 'derivar', receive: 'recibir', refundDone: 'marcar el reintegro de', close: 'cerrar' };

const KINDS = ['cambio', 'devolucion'];
const REASONS = ['falla', 'disconformidad'];
const CHANNELS = ['whatsapp', 'instagram', 'manual'];
const MODES = ['retiro_domicilio', 'envio_cliente', 'logistica_paga_cliente', 'derivado_local'];
const ZONES = ['amba', 'interior'];
const PAYERS = ['altorancho', 'cliente'];
export const PRIORITIES = ['critica', 'alta', 'normal'];
export const NOTE_MAX = 2000;

export function assertTransition(request, action) {
  const t = TRANSITIONS[action];
  if (!t) throw new Error(`Acción desconocida: ${action}`);
  if (!t.from.includes(request?.status)) {
    throw new Error(`No se puede ${VERBS[action]} una solicitud ${String(request?.status ?? '').replace(/_/g, ' ')}`);
  }
  if (action === 'receive' && Number(request.money?.refundPending) > 0) return 'reintegro_pendiente';
  return t.to;
}

export const canEdit = (request) => request?.status === 'pendiente_aprobacion';

const str = (v) => (v == null ? '' : String(v).trim());
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
// Minúsculas y sin tildes: "Crítica" -> "critica".
const plain = (v) => str(v).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

// Prioridad: lo que no se reconoce queda en 'normal' (el bot puede mandar cualquier cosa).
export function normalizePriority(v) {
  const p = plain(v);
  return PRIORITIES.includes(p) ? p : 'normal';
}

// Lo que el cliente pide de reemplazo, en texto (Cami elige el producto real antes de aprobar).
export function normalizeRequestedLines(lines) {
  return (Array.isArray(lines) ? lines : [])
    .map((l) => ({ name: str(l?.name), color: str(l?.color), qty: Math.max(1, Math.trunc(num(l?.qty)) || 1) }))
    .filter((l) => l.name);
}

// Nombre comparable: sin tildes, mayúsculas ni signos.
const normName = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Cambio por el mismo producto (el caso típico de una falla): si cada reemplazo
// pedido es uno de los productos que vuelven, se carga como producto nuevo con
// lo que pagó, y la diferencia queda en 0. Si alguno no coincide, no se toca.
export function sameProductNewLines(returnLines = [], requested = []) {
  if (!requested.length) return [];
  const out = [];
  for (const req of requested) {
    const n = normName(req.name);
    const hit = returnLines.find((l) => l.productId > 0 && normName(l.name) === n);
    if (!hit) return [];
    out.push({ productId: hit.productId, sku: hit.sku, name: hit.name, qty: req.qty, price: hit.unitValue });
  }
  return out;
}

export function suggestedDestination(reason, settings) {
  return settings?.webReturns?.defaultDestinationByReason?.[reason] ?? null;
}

// forApproval: al aprobar, el cambio necesita el producto real (newLines con
// productId); antes alcanza con lo que pidió el cliente (requestedNewLines).
export function validateDraft(input, { settings, requireEvidence = true, forApproval = false } = {}) {
  const i = input || {};
  const reason = str(i.reason);
  if (!reason) throw new Error('Falta el motivo');
  if (!REASONS.includes(reason)) throw new Error('Motivo inválido');
  const kind = str(i.kind);
  if (!KINDS.includes(kind)) throw new Error('Tipo inválido: tiene que ser cambio o devolución');
  const channel = str(i.channel) || 'manual';
  if (!CHANNELS.includes(channel)) throw new Error('Canal inválido');
  const c = i.customer || {};
  const zone = str(c.zone) || 'amba';
  if (!ZONES.includes(zone)) throw new Error('Zona inválida');
  const p = i.purchase || {};
  const lg = i.logistics || {};
  const mode = str(lg.mode);
  const evidence = (Array.isArray(i.evidence) ? i.evidence : []).map((e) => ({ storagePath: str(e.storagePath), kind: str(e.kind), mimetype: str(e.mimetype) }));
  const dest = suggestedDestination(reason, settings);
  const returnLines = (Array.isArray(i.returnLines) ? i.returnLines : []).map((l) => ({
    purchaseLineId: l.purchaseLineId ?? null, productId: num(l.productId), sku: str(l.sku), name: str(l.name),
    qty: num(l.qty), unitValue: num(l.unitValue), destinationId: str(l.destinationId) || dest,
    moveIds: Array.isArray(l.moveIds) ? l.moveIds : [], lots: Array.isArray(l.lots) ? l.lots : [],
    color: str(l.color), reasonNote: str(l.reasonNote),
  }));
  const requestedNewLines = normalizeRequestedLines(i.requestedNewLines);
  let newLines = (Array.isArray(i.newLines) ? i.newLines : []).map((l) => ({
    productId: num(l.productId), sku: str(l.sku), name: str(l.name), qty: num(l.qty), price: num(l.price),
  }));
  if (requireEvidence && reason === 'falla' && !evidence.length) throw new Error('En una falla hacen falta fotos o video');
  if (!returnLines.length) throw new Error('Elegí qué producto vuelve');
  if (kind === 'cambio' && !newLines.length) newLines = sameProductNewLines(returnLines, requestedNewLines);
  if (kind === 'cambio') {
    if (forApproval && (!newLines.length || newLines.some((l) => !(l.productId > 0)))) throw new Error('Elegí el producto nuevo');
    if (!newLines.length && !requestedNewLines.length) throw new Error('Elegí el producto nuevo');
  }
  if (!mode) throw new Error('Elegí cómo vuelve el producto');
  if (!MODES.includes(mode)) throw new Error('Modo de envío inválido');
  const payer = str(lg.payer) || (reason === 'falla' ? 'altorancho' : 'cliente');
  if (!PAYERS.includes(payer)) throw new Error('Pagador inválido');
  return {
    kind, reason, reasonLabel: str(i.reasonLabel) || reason.toUpperCase(), reasonNote: str(i.reasonNote),
    productOrigin: str(i.productOrigin), channel, botConversationId: i.botConversationId ?? null,
    customer: { name: str(c.name), phone: str(c.phone), email: str(c.email), doc: str(c.doc), address: str(c.address), zone },
    purchase: { source: 'web', purchaseId: p.purchaseId ?? null, ref: str(p.ref), tnOrderId: p.tnOrderId ?? null, date: p.date ?? null, late: !!p.late },
    returnLines, newLines, requestedNewLines, evidence,
    logistics: { mode, payer, cost: num(lg.cost), shippingCharge: num(lg.shippingCharge), labelPath: lg.labelPath ?? null, derivedLocalId: lg.derivedLocalId ?? null },
    priority: normalizePriority(i.priority), cambioLocal: false,
    number: i.number ?? null,
  };
}

// CAMBIO LOCAL: compra en un local que el cliente no puede llevar al local.
// Todo en texto libre (sin compra de Odoo ni valores); al aprobar no se toca Odoo.
export function validateLocalDraft(input) {
  const i = input || {};
  const reason = str(i.reason);
  if (!reason) throw new Error('Falta el motivo');
  if (!REASONS.includes(reason)) throw new Error('Motivo inválido');
  const kind = str(i.kind);
  if (!KINDS.includes(kind)) throw new Error('Tipo inválido: tiene que ser cambio o devolución');
  const channel = str(i.channel) || 'manual';
  if (!CHANNELS.includes(channel)) throw new Error('Canal inválido');
  const c = i.customer || {};
  const zone = str(c.zone) || 'amba';
  if (!ZONES.includes(zone)) throw new Error('Zona inválida');
  if (!str(c.name)) throw new Error('Falta el nombre del cliente');
  const p = i.purchase || {};
  const localReason = str(i.localReason);
  if (!localReason) throw new Error('Falta por qué no puede ir al local');
  const returnLines = (Array.isArray(i.returnLines) ? i.returnLines : []).map((l) => ({
    name: str(l?.name), color: str(l?.color), qty: num(l?.qty), reasonNote: str(l?.reasonNote), productId: 0,
  }));
  if (!returnLines.length) throw new Error('Falta qué producto vuelve');
  if (returnLines.some((l) => !l.name || !Number.isInteger(l.qty) || l.qty < 1)) throw new Error('Cada producto necesita nombre y cantidad');
  const lg = i.logistics || {};
  const mode = str(lg.mode) || null;
  if (mode && !MODES.includes(mode)) throw new Error('Modo de envío inválido');
  const payer = str(lg.payer) || (reason === 'falla' ? 'altorancho' : 'cliente');
  if (!PAYERS.includes(payer)) throw new Error('Pagador inválido');
  const evidence = (Array.isArray(i.evidence) ? i.evidence : []).map((e) => ({ storagePath: str(e.storagePath), kind: str(e.kind), mimetype: str(e.mimetype) }));
  return {
    kind, reason, reasonLabel: str(i.reasonLabel) || reason.toUpperCase(), reasonNote: str(i.reasonNote),
    productOrigin: str(i.productOrigin), channel, botConversationId: i.botConversationId ?? null,
    customer: { name: str(c.name), phone: str(c.phone), email: str(c.email), doc: str(c.doc), address: str(c.address), zone },
    purchase: { source: 'local', localName: str(p.localName), ref: str(p.ref), purchaseId: null, tnOrderId: null, date: null, late: false },
    cambioLocal: true, localReason,
    returnLines, newLines: [], requestedNewLines: normalizeRequestedLines(i.requestedNewLines), evidence,
    logistics: { mode, payer, cost: num(lg.cost), shippingCharge: num(lg.shippingCharge), labelPath: lg.labelPath ?? null, derivedLocalId: lg.derivedLocalId ?? null },
    priority: normalizePriority(i.priority),
    number: i.number ?? null,
  };
}

// ---- Duplicados ----
// Una conversación del bot no abre dos solicitudes activas para lo mismo: en
// web, el mismo pedido; en CAMBIO LOCAL, otra CAMBIO LOCAL activa.
const ACTIVE_FOR_DUP = ['pendiente_aprobacion', 'aprobada'];
export const normalizeRef = (v) => str(v).replace(/^[#\s]+/, '').trim();

export function findDuplicate(active, { botConversationId, cambioLocal = false, ref = '' } = {}) {
  const conv = str(botConversationId);
  if (!conv) return null;
  return (active || []).find((r) => ACTIVE_FOR_DUP.includes(r?.status)
    && str(r.botConversationId) === conv
    && (cambioLocal ? !!r.cambioLocal : (!r.cambioLocal && normalizeRef(r.purchase?.ref) === normalizeRef(ref)))) ?? null;
}

// ---- Prioridad, responsable y notas ----
// Devuelve solo lo que cambia; tira si la prioridad no existe.
export function metaPatch(cur, body = {}) {
  const b = body || {};
  const out = {};
  if (b.priority !== undefined) {
    const p = plain(b.priority);
    if (!PRIORITIES.includes(p)) throw new Error('Prioridad inválida');
    if (p !== (cur?.priority ?? 'normal')) out.priority = p;
  }
  if (b.assignee !== undefined) {
    const a = str(b.assignee).slice(0, 100) || null;
    if (a !== (cur?.assignee ?? null)) out.assignee = a;
  }
  return out;
}

export function cleanNote(text) {
  const t = str(text);
  if (!t) throw new Error('Escribí la nota');
  if (t.length > NOTE_MAX) throw new Error(`La nota puede tener hasta ${NOTE_MAX} caracteres`);
  return t;
}

// ---- Lista: búsqueda, filtros y orden (sin Firestore) ----
export const sourceOf = (r) => (r?.cambioLocal ? 'local' : (r?.purchase?.source || 'web'));

// Busca en número, pedido, cliente (nombre y teléfono) y nombres de producto.
export function matchesQuery(r, needle) {
  const n = str(needle).toLowerCase();
  if (!n) return true;
  const names = [...(r?.returnLines ?? []), ...(r?.requestedNewLines ?? []), ...(r?.newLines ?? [])].map((l) => l?.name);
  return [r?.number, r?.purchase?.ref, r?.customer?.name, r?.customer?.phone, ...names]
    .some((v) => String(v ?? '').toLowerCase().includes(n));
}

export const UNASSIGNED = 'sin_asignar';
const FILTER_VALUES = { priority: PRIORITIES, kind: KINDS, reason: REASONS, source: ['web', 'local'], payer: PAYERS };
const FILTER_OF = {
  priority: (r) => r.priority || 'normal', kind: (r) => r.kind, reason: (r) => r.reason,
  source: sourceOf, payer: (r) => r.logistics?.payer,
};
const PRIORITY_RANK = { critica: 0, alta: 1, normal: 2 };
const rankOf = (r) => PRIORITY_RANK[r?.priority] ?? 2;
const timeOf = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; };
const listOf = (v) => str(v).split(',').map((x) => x.trim()).filter(Boolean);

// Filtros opcionales (varios valores separados por coma = cualquiera de ellos;
// assignee=sin_asignar = sin responsable) y orden: prioridad (crítica, alta,
// normal) y, dentro, más antiguas primero; sort=recent pone primero las nuevas.
export function filterAndSortWebReturns(rows, query = {}) {
  const f = query || {};
  const wanted = [];
  for (const [k, allowed] of Object.entries(FILTER_VALUES)) {
    const vals = listOf(f[k]);
    if (vals.some((v) => !allowed.includes(v))) throw new Error(`Filtro inválido: ${k}`);
    if (vals.length) wanted.push([FILTER_OF[k], vals]);
  }
  const sort = str(f.sort) || 'old';
  if (!['old', 'recent'].includes(sort)) throw new Error('Filtro inválido: sort');
  const dir = sort === 'recent' ? -1 : 1;
  const assignee = str(f.assignee).toLowerCase();
  const byAssignee = (r) => !assignee || (assignee === UNASSIGNED ? !str(r.assignee) : str(r.assignee).toLowerCase() === assignee);
  return (rows || [])
    .filter((r) => wanted.every(([of, vals]) => vals.includes(of(r))) && byAssignee(r) && matchesQuery(r, f.q))
    .sort((a, b) => (rankOf(a) - rankOf(b)) || dir * (timeOf(a.createdAt) - timeOf(b.createdAt)));
}

const DAY_MS = 86400000;
// Fecha calendario en Argentina (UTC-3), como medianoche UTC en ms.
function arDay(iso) {
  const s = String(iso);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(`${s}T00:00:00Z`);
  const d = new Date(Date.parse(s) - 3 * 3600 * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function businessDaysBetween(fromISO, toISO, holidays = []) {
  const from = arDay(fromISO);
  const to = arDay(toISO);
  const hol = new Set((holidays || []).map(String));
  let n = 0;
  for (let t = from + DAY_MS; t <= to; t += DAY_MS) {
    const d = new Date(t);
    const dow = d.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    if (hol.has(d.toISOString().slice(0, 10))) continue;
    n += 1;
  }
  return n;
}

export const isLate = (purchaseDateISO, nowISO, settings) =>
  businessDaysBetween(purchaseDateISO, nowISO, settings?.webReturns?.holidays) > (settings?.webReturns?.windowBusinessDays ?? 30);

export function computeMoney({ kind, returnLines = [], newLines = [], shippingCharge = 0 }) {
  const returnValue = round2(returnLines.reduce((s, l) => s + num(l.qty) * num(l.unitValue), 0));
  const newValue = kind === 'cambio' ? round2(newLines.reduce((s, l) => s + num(l.qty) * num(l.price), 0)) : 0;
  const ship = num(shippingCharge);
  if (kind === 'cambio') {
    const net = round2(newValue - returnValue);
    return { returnValue, newValue, net, differenceToCollect: round2(Math.max(net, 0) + ship), refundPending: round2(Math.max(-net, 0)) };
  }
  return { returnValue, newValue, net: -returnValue, differenceToCollect: round2(ship), refundPending: returnValue };
}

export function buildOdooNoteLines(request) {
  const r = request || {};
  const mode = r.logistics?.mode;
  // Interior (fuera de AMBA): no llega nuestra logística, va por transporte
  // externo y Logística arma la etiqueta.
  const interior = r.customer?.zone === 'interior';
  const ours = !interior && (mode === 'retiro_domicilio' || mode === 'logistica_paga_cliente');
  const external = interior || mode === 'envio_cliente';
  const label = str(r.reasonLabel) || str(r.reason);
  const long = [
    str(r.reasonNote), 'CAMBIO PEDIDO ORIGINAL', str(r.purchase?.ref),
    ours ? 'ENVIO NUESTRO' : interior ? 'ENVIO EXTERNO' : external ? 'ENVIO NUBE' : '',
    str(r.customer?.name), str(r.customer?.phone),
    r.customer?.address ? `Dirección: ${str(r.customer.address)}` : '',
  ].filter(Boolean).join(' ');
  return [
    str(r.productOrigin).toUpperCase(), label.toUpperCase(),
    ours ? 'ENVIO NUESTRO' : external ? 'ENVIO EXTERNO' : '',
  ].filter(Boolean).concat(r.number ? `${long} · ${r.number}` : long);
}

export const historyEntry = (action, user, diff, now = new Date()) => ({ at: now, by: user, action, diff: diff ?? null });
