// Listado de reintegros (Admin → Mercado Pago → "Reintegros"): administración
// aprueba los reintegros por Mercado Pago (el POS devuelve la plata por la API),
// los rechaza (pasan a a mano) o marca hechos los que se hacen a mano.
// Solo devoluciones confirmadas: las que quedaron en error también tienen
// mpRefunds por aprobar, pero no salen en el listado ni se aprueban.
import { getDb } from './firestore.mjs';
import { getPaymentMethodsById } from './posConfig.mjs';
import { defaultMpClient, MP_UNAVAILABLE } from './posMpService.mjs';
import { mpKeyLabel, MP_NOT_CONNECTED } from './posMpAdmin.mjs';
import { mpRefundsEnabled } from './posRefundPlan.mjs';
import { httpError } from './posHttp.mjs';
import { pesos } from './posFormat.mjs';
import { round2 } from './posPricing.mjs';
import { payRefundInOdoo, defaultRefundOdooDeps } from './posRefundOdoo.mjs';

const ORDERS = 'pos_orders';
export const REFUND_STATUSES = ['por_aprobar', 'devolviendo', 'devuelto', 'conciliado', 'a_mano', 'hecho'];
const CLOSED = ['conciliado', 'hecho'];
// Mercado Pago aprobado o parcialmente devuelto: todavía se puede devolver.
const REFUNDABLE_PAYMENT = ['approved', 'partially_refunded'];
// Devuelto hace más de esto sin conciliar: el listado lo marca "conciliar a mano".
export const RECONCILE_BY_HAND_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const MP_REFUNDS_OFF = 'Los reintegros por Mercado Pago están apagados';
export const ALREADY_REFUNDING = 'Ese reintegro ya se está devolviendo o ya se devolvió';
export const MP_NO_ANSWER = 'Mercado Pago no respondió: se reintenta solo';
const NOT_CONFIRMED = 'La devolución no está confirmada';

const cents = (n) => Math.round(Number(n) * 100);
const isManualKey = (key) => String(key).startsWith('manual:');
const toDate = (v) => (v?.toDate ? v.toDate() : v ? new Date(v) : null);
const isoOf = (v) => {
  const d = toDate(v);
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
};

// true mientras algún reintegro no esté conciliado o hecho.
export const computeMpRefundOpen = (mpRefunds) => Object.values(mpRefunds ?? {}).some((r) => !CLOSED.includes(r?.status));

// Pago de la nota de crédito en el diario 35 (Task 6); los tests lo inyectan.
export const defaultPayRefundInOdoo = (order, paymentId) => payRefundInOdoo(order, paymentId, defaultRefundOdooDeps());

const mpOrNotConnected = (mp) => {
  if (!mp) throw httpError(MP_NOT_CONNECTED, 503);
  return mp;
};

function refundEntryOf(order, key) {
  if (!order) throw new Error('Devolución no encontrada');
  if (order.status !== 'confirmado') throw new Error(NOT_CONFIRMED);
  const entry = order.mpRefunds?.[key];
  if (!entry) throw new Error('Esa devolución no tiene ese reintegro');
  return entry;
}

// Cambia un reintegro de la devolución en una transacción (y recalcula
// mpRefundOpen). `apply(entry)` devuelve el nuevo reintegro, o null para no
// escribir nada (devuelve la devolución como está).
export function updateRefund(db, orderId, key, apply) {
  const ref = db.collection(ORDERS).doc(orderId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const cur = snap.exists ? { id: orderId, ...snap.data() } : null;
    const next = apply(refundEntryOf(cur, key));
    if (!next) return cur;
    return writeRefund(tx, ref, cur, key, next);
  });
}

function writeRefund(tx, ref, cur, key, next) {
  const mpRefunds = { ...cur.mpRefunds, [key]: next };
  const mpRefundOpen = computeMpRefundOpen(mpRefunds);
  tx.update(ref, { mpRefunds, mpRefundOpen, updatedAt: new Date() });
  return { ...cur, mpRefunds, mpRefundOpen };
}

// Reembolsos de Mercado Pago ya tomados: `pos_mp_refund_links/{refundId}` = { orderId, paymentId }.
// Un reembolso cuenta para una sola devolución (aunque esa devolución ya esté cerrada).
export const MP_REFUND_LINKS = 'pos_mp_refund_links';
export const REFUND_TAKEN = 'El reembolso de Mercado Pago ya es de otra devolución';

// Devolviendo → devuelto con el reembolso, ligándolo en la misma transacción (solo si
// sigue devolviendo con esta aprobación). Si el reembolso ya es de otra devolución → a_mano.
export function finishRefunded(db, orderId, key, approvedAt, refund, refundedAt) {
  const ref = db.collection(ORDERS).doc(orderId);
  const refundId = refund?.id != null ? String(refund.id) : null;
  const linkRef = refundId ? db.collection(MP_REFUND_LINKS).doc(refundId) : null;
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const link = linkRef ? await tx.get(linkRef) : null;
    const cur = snap.exists ? { id: orderId, ...snap.data() } : null;
    const e = refundEntryOf(cur, key);
    if (e.status !== 'devolviendo' || e.approvedAt !== approvedAt) return cur;
    const owner = link?.exists ? link.data() : null;
    if (owner && (owner.orderId !== orderId || String(owner.paymentId) !== String(key))) {
      const { error: _e, ...base } = e;
      return writeRefund(tx, ref, cur, key, { ...base, status: 'a_mano', reason: REFUND_TAKEN });
    }
    if (linkRef && !owner) tx.set(linkRef, { orderId, paymentId: String(key), createdAt: new Date() });
    return writeRefund(tx, ref, cur, key, refundedEntry(e, refund, refundedAt));
  });
}

// Escribe el resultado de la devolución solo si el reintegro sigue `devolviendo`
// con esta aprobación (si otro proceso ya lo resolvió, no lo pisa).
export const finishRefund = (db, orderId, key, approvedAt, apply) => updateRefund(db, orderId, key, (e) => (
  e.status === 'devolviendo' && e.approvedAt === approvedAt ? apply(e) : null
));

// Error sin respuesta clara de Mercado Pago (red, tiempo agotado, 5xx, 408/409/429):
// la devolución pudo haberse hecho, no se pasa a mano.
export const isUnknownOutcome = (err) => !err?.status || err.status >= 500 || [408, 409, 429].includes(err.status);

// Clave de idempotencia de la devolución en Mercado Pago: la misma en la aprobación y en los reintentos.
export const refundIdempotencyKey = (orderId, paymentId) => `pos-refund-${orderId}-${paymentId}`;
export const rejectedReason = (err) => `Mercado Pago rechazó la devolución: ${err.mpMessage || err.message}`;

// Devuelto: monto e id del reembolso de Mercado Pago (sin el error de un intento anterior).
export function refundedEntry(e, refund, refundedAt) {
  const { error: _e, ...base } = e;
  const refundAmount = Number.isFinite(Number(refund?.amount)) && refund?.amount != null ? Number(refund.amount) : Number(e.amount);
  return { ...base, status: 'devuelto', refundId: refund?.id != null ? String(refund.id) : null, refundedAt, refundAmount };
}

// Paga la nota de crédito en Odoo (nunca tira ni deshace la devolución) y guarda
// el pago o el aviso en el reintegro, si sigue devuelto.
// Mientras uno paga en Odoo (odooPayingAt de hace menos de esto) nadie más lo intenta.
export const ODOO_PAYING_LEASE_MS = 5 * 60_000;

export async function payRefundAndSave(db, order, paymentId, payInOdoo, now = new Date()) {
  // Marca en una transacción: solo uno paga (la búsqueda por memo de Odoo no es atómica).
  const stamp = new Date(now).toISOString();
  const leased = await updateRefund(db, order.id, paymentId, (e) => {
    if (e.status !== 'devuelto' || e.odooPaymentId != null || e.odooWarning) return null;
    const paying = Date.parse(e.odooPayingAt);
    if (paying && new Date(now).getTime() - paying < ODOO_PAYING_LEASE_MS) return null;
    return { ...e, odooPayingAt: stamp };
  });
  if (leased?.mpRefunds?.[paymentId]?.odooPayingAt !== stamp) return leased;
  let odoo;
  try {
    odoo = await payInOdoo(order, paymentId);
  } catch (err) {
    odoo = { odooPaymentIds: [], warning: `No se pudo registrar en Odoo: ${err.message}` };
  }
  return updateRefund(db, order.id, paymentId, (e) => {
    if (e.status !== 'devuelto') return null;
    const { odooPayingAt: _p, ...base } = e;
    return { ...base, odooPaymentId: odoo?.odooPaymentIds?.[0] ?? null, odooWarning: odoo?.warning ?? null };
  });
}

// Administración aprueba: el POS devuelve el reintegro por Mercado Pago al mismo pago.
export async function approveRefund(orderId, { paymentId } = {}, user, deps = {}) {
  if (!mpRefundsEnabled()) throw httpError(MP_REFUNDS_OFF, 409);
  const id = String(paymentId ?? '').trim();
  if (!id) throw new Error('Elegí el reintegro');
  if (isManualKey(id)) throw new Error('Ese reintegro se hace a mano');
  const db = deps.db ?? getDb();
  const mp = mpOrNotConnected('mp' in deps ? deps.mp : defaultMpClient());
  const payInOdoo = deps.payRefundInOdoo ?? defaultPayRefundInOdoo;

  // 1. por_aprobar → devolviendo en una transacción: un solo clic devuelve.
  const approvedAt = new Date().toISOString();
  const approvedBy = user?.name ?? null;
  const started = await updateRefund(db, orderId, id, (e) => {
    if (e.status !== 'por_aprobar') throw httpError(ALREADY_REFUNDING, 409);
    const { error: _e, ...base } = e;
    return { ...base, status: 'devolviendo', approvedBy, approvedAt };
  });
  const amount = Number(started.mpRefunds[id].amount);
  const toManual = (reason) => finishRefund(db, orderId, id, approvedAt, (e) => ({ ...e, status: 'a_mano', reason }));
  if (!(cents(amount) > 0)) return toManual('Monto inválido');

  // 2. Lo que queda por devolver de ese pago en Mercado Pago (cubre devoluciones hechas a mano desde el panel).
  let payment;
  try {
    payment = await mp.getPayment(id);
  } catch {
    // No se pidió ninguna devolución: vuelve a por aprobar.
    await finishRefund(db, orderId, id, approvedAt, ({ approvedBy: _b, approvedAt: _a, ...e }) => ({ ...e, status: 'por_aprobar' }));
    throw httpError(MP_UNAVAILABLE, 502);
  }
  if (!payment) return toManual('No existe ese pago en Mercado Pago');
  const leftCents = REFUNDABLE_PAYMENT.includes(payment.status)
    ? Math.max(0, cents(payment.amount) - cents(payment.refundedAmount ?? 0)) : 0;
  if (leftCents < cents(amount)) return toManual(`En Mercado Pago queda ${pesos(round2(leftCents / 100))} para devolver de ese pago`);

  // 3. Devolución con clave de idempotencia (un reintento no devuelve dos veces).
  let refund;
  try {
    refund = await mp.refundPayment(id, amount, refundIdempotencyKey(orderId, id));
  } catch (err) {
    if (isUnknownOutcome(err)) {
      await finishRefund(db, orderId, id, approvedAt, (e) => ({ ...e, error: MP_NO_ANSWER }));
      throw httpError(MP_NO_ANSWER, 502);
    }
    return toManual(rejectedReason(err));
  }
  const refundedAt = new Date().toISOString();
  const done = await finishRefunded(db, orderId, id, approvedAt, refund, refundedAt);
  if (done.mpRefunds?.[id]?.status !== 'devuelto') return done;

  // 4. Pago de la nota de crédito en Odoo (nunca deshace la devolución).
  return payRefundAndSave(db, done, id, payInOdoo);
}

// Administración rechaza un reintegro por aprobar (devolución cargada con error): no sale plata, queda a mano.
export async function rejectRefund(orderId, { paymentId, reason } = {}, user, deps = {}) {
  const db = deps.db ?? getDb();
  const id = String(paymentId ?? '').trim();
  const why = String(reason ?? '').trim();
  if (!id) throw new Error('Elegí el reintegro');
  if (!why) throw new Error('Escribí el motivo');
  const at = new Date().toISOString();
  return updateRefund(db, orderId, id, (e) => {
    if (e.status !== 'por_aprobar') throw httpError('Ese reintegro no está por aprobar', 409);
    return { ...e, status: 'a_mano', reason: `Rechazado: ${why}`, rejectedBy: user?.name ?? null, rejectedAt: at };
  });
}

// Administración hizo a mano un reintegro (posnet, panel de Mercado Pago, transferencia) y lo cierra con una nota.
export async function markRefundDone(orderId, { key, note } = {}, user, deps = {}) {
  const db = deps.db ?? getDb();
  const k = String(key ?? '').trim();
  const why = String(note ?? '').trim();
  if (!k) throw new Error('Elegí el reintegro');
  if (!why) throw new Error('Escribí una nota');
  const at = new Date().toISOString();
  return updateRefund(db, orderId, k, (e) => {
    if (e.status !== 'a_mano') throw httpError('Ese reintegro no está a mano', 409);
    return { ...e, status: 'hecho', doneBy: user?.name ?? null, doneNote: why, doneAt: at };
  });
}

function parseStatuses(status) {
  if (status == null || status === '') return null;
  const list = (Array.isArray(status) ? status : String(status).split(',')).map((s) => String(s).trim()).filter(Boolean);
  if (!list.length) return null;
  if (list.some((s) => !REFUND_STATUSES.includes(s))) throw new Error('Estado inválido');
  return list;
}

// Día de Argentina 'YYYY-MM-DD' → inicio del día (00 h -03:00).
function dayStart(day, label) {
  if (day == null || day === '') return null;
  const d = DAY.test(String(day)) ? new Date(`${day}T00:00:00-03:00`) : null;
  if (!d || Number.isNaN(d.getTime())) throw new Error(`Elegí una fecha ${label} válida`);
  return d;
}

// Reintegros de las devoluciones confirmadas: los abiertos (mpRefundOpen) y,
// con rango de fechas (confirmedAt, días de Argentina), también los cerrados.
// `key` es la clave del reintegro en mpRefunds (paymentId o manual:<medio>).
export async function listRefunds({ status = null, localId = null, from = null, to = null } = {}, deps = {}) {
  const statuses = parseStatuses(status);
  const fromD = dayStart(from, 'desde');
  const toStart = dayStart(to, 'hasta');
  const toD = toStart ? new Date(toStart.getTime() + DAY_MS) : null;
  const db = deps.db ?? getDb();
  const methodsById = deps.methodsById ?? await getPaymentMethodsById();
  const now = new Date(deps.now ?? Date.now());

  const byId = new Map();
  const open = await db.collection(ORDERS).where('mpRefundOpen', '==', true).get();
  for (const d of open.docs) byId.set(d.id, d.data());
  if (fromD || toD) {
    let q = db.collection(ORDERS);
    if (fromD) q = q.where('confirmedAt', '>=', fromD);
    if (toD) q = q.where('confirmedAt', '<', toD);
    for (const d of (await q.get()).docs) if (!byId.has(d.id)) byId.set(d.id, d.data());
  }

  const out = [];
  for (const [orderId, o] of byId) {
    if (o.status !== 'confirmado' || !o.mpRefunds) continue;
    if (localId && o.localId !== localId) continue;
    const confirmed = toDate(o.confirmedAt);
    if (fromD && !(confirmed >= fromD)) continue;
    if (toD && !(confirmed < toD)) continue;
    for (const [key, e] of Object.entries(o.mpRefunds)) {
      if (!e || (statuses && !statuses.includes(e.status))) continue;
      const manual = isManualKey(key);
      const refundedAt = toDate(e.refundedAt);
      out.push({
        orderId, number: o.number ?? orderId, localId: o.localId ?? null, date: isoOf(o.confirmedAt),
        customer: { name: o.customer?.name ?? '', docNumber: o.customer?.docNumber ?? '', phone: o.customer?.phone ?? '' },
        key, purchaseNumber: e.purchaseNumber ?? null,
        methodLabel: manual
          ? (methodsById.get(key.slice('manual:'.length))?.label ?? key.slice('manual:'.length))
          : (e.key ? mpKeyLabel(e.key, methodsById) : 'Mercado Pago'),
        paymentId: manual ? null : key,
        amount: e.amount ?? null, status: e.status, reason: e.reason ?? null,
        refundId: e.refundId ?? null, odooPaymentId: e.odooPaymentId ?? null, odooWarning: e.odooWarning ?? null,
        approvedBy: e.approvedBy ?? null, doneBy: e.doneBy ?? null, doneNote: e.doneNote ?? null,
        error: e.error ?? null,
        reconcileByHand: e.status === 'devuelto' && !!refundedAt && now - refundedAt > RECONCILE_BY_HAND_DAYS * DAY_MS,
      });
    }
  }
  return out.sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));
}
