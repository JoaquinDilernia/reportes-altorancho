// Verificación de los cobros de Mercado Pago de una venta del POS (débito,
// crédito y transferencia: diario 35) contra la API de Mercado Pago.
// checkOrderMp consulta y cruza (no guarda); planMpConfirm es lo que corre
// dentro de la transacción de confirmación: sin I/O, solo valida el resultado
// ya calculado y arma lo que se escribe (order.mp, order.mpOpen, pos_mp_links).
import { getDb } from './firestore.mjs';
import { paymentJournalId, withMethodDefaults, TRANSFER_METHOD_ID } from './posConfig.mjs';
import { paymentsOf } from './posCash.mjs';
import { activeLines } from './posLines.mjs';
import { createMpClient } from './posMp.mjs';
import { matchPosnet, matchTransfer, businessDeadline, MATCH_WINDOW } from './posMpMatch.mjs';

export const MP_JOURNAL_ID = 35;
// Pago de Mercado Pago ligado a un cobro del POS: doc id = id del pago, { orderId, key }.
export const MP_LINKS = 'pos_mp_links';
const ORDERS = 'pos_orders';
export const MP_UNAVAILABLE = 'No pudimos consultar Mercado Pago';
export const PENDING_TRANSFER_ERROR = 'La transferencia todavía no está acreditada en Mercado Pago';
export const PENDING_TRANSFER_DELIVERY_ERROR = 'Con la transferencia sin acreditar no se puede entregar en el acto: elegí retiro otro día o envío';
// Estados en los que el cobro ya no necesita nada más.
export const CLOSED_MP_STATUSES = ['conciliado', 'resuelto'];
// Transferencia que ya no frena la entrega (acreditada o resuelta por administración).
const CLEARED_TRANSFER_STATUSES = ['verificado', ...CLOSED_MP_STATUSES];
export const isTransferKey = (key) => key.startsWith(`${TRANSFER_METHOD_ID}:`);
// ¿Alguna transferencia de order.mp sin acreditar (pendiente, dudosa o no encontrada)?
export const hasUnverifiedTransfer = (mp) => Object.entries(mp ?? {})
  .some(([key, r]) => isTransferKey(key) && !CLEARED_TRANSFER_STATUSES.includes(r?.status));
// Interruptor general: MP_VERIFY=0 vuelve a la caja de antes de la etapa 3 (no
// consulta Mercado Pago al confirmar, no frena transferencias, no escribe
// order.mp ni el aviso de los remitos, no corre la tarea). Sin definir: prendido.
export const mpVerifyEnabled = () => process.env.MP_VERIFY !== '0';
export const MP_VERIFY_OFF = 'La verificación con Mercado Pago está apagada';
// Conciliación automática en Odoo (apagada hasta la prueba técnica, Task 6).
export const mpReconcileEnabled = () => process.env.MP_RECONCILE === '1';

const MIN = 60_000;
const DAY_MS = 24 * 60 * MIN;
// Un verificado espera la conciliación a lo sumo 30 días; después sale del cruce.
export const VERIFIED_OPEN_DAYS = 30;
const toDate = (v) => (v?.toDate ? v.toDate() : new Date(v));
const msOf = (v) => {
  if (v == null) return NaN;
  const t = toDate(v).getTime();
  return Number.isFinite(t) ? t : NaN;
};
// Desde cuándo está verificado el cobro (checkedAt; si falta, la confirmación).
export const verifiedSinceMs = (entry, order) => {
  const t = msOf(entry?.checkedAt);
  return Number.isFinite(t) ? t : msOf(order?.confirmedAt);
};

// ¿Este cobro sigue abierto? Conciliado o resuelto: no. Verificado: solo con la
// conciliación prendida y por 30 días (si no, no hay nada más que esperar).
function entryOpen(entry, order, now) {
  if (CLOSED_MP_STATUSES.includes(entry?.status)) return false;
  if (entry?.status !== 'verificado') return true;
  if (!mpReconcileEnabled()) return false;
  const since = verifiedSinceMs(entry, order);
  return !Number.isFinite(since) || now.getTime() - since < VERIFIED_OPEN_DAYS * DAY_MS;
}

// La venta sigue en el cruce (mpOpen) mientras algún cobro esté abierto
// (entryOpen) o sus remitos lleven el aviso de transferencia pendiente sin sacar.
// Única regla de mpOpen: la usan la confirmación, la tarea y administración.
export const computeMpOpen = (order, now = new Date()) => Object.values(order?.mp ?? {}).some((r) => entryOpen(r, order, new Date(now)))
  || Boolean(order?.pickingWarningOn && !order?.pickingWarningCleared);

const MAX_LOOKBACK_DAYS = 7;
// Tiempo total para consultar Mercado Pago al confirmar (todas las páginas y
// los pagos pedidos de a uno): pasado eso, los cobros quedan pendientes.
export const CONFIRM_MP_BUDGET_MS = 8_000;
const cents = (n) => Math.round(Number(n) * 100);

export function isMpPayment(method) {
  if (!method) return false;
  return paymentJournalId(withMethodDefaults(method), null) === MP_JOURNAL_ID;
}

// Cobros de Mercado Pago de la venta con la clave de odooPayments: transferencias
// `transferencia:#n` (n en el orden de la venta, como planInvoicePayments), el resto
// `methodId:detailId`. Pago único: el monto es lo que se cobra (totals).
export function mpPaymentsOf(order, methodsById) {
  let transfers = 0;
  return paymentsOf(order).flatMap((p) => {
    const n = p.methodId === TRANSFER_METHOD_ID ? ++transfers : null;
    if (!(p.amount > 0) || !isMpPayment(methodsById.get(p.methodId))) return [];
    return [{
      key: n ? `${p.methodId}:#${n}` : `${p.methodId}:${p.detailId ?? ''}`,
      transfer: n !== null, amount: p.amount, operationNumber: p.operationNumber ?? null,
    }];
  });
}

// Cliente de la API solo si hay token (sin token: los cobros quedan pendientes).
export const defaultMpClient = () => (process.env.MP_ACCESS_TOKEN ? createMpClient() : null);

// Pagos aprobados con algún monto de la venta: la búsqueda cubre la ventana de
// transferencias (desde poco antes de la venta) y la de posnet; los n° de
// operación cargados que no aparecen se piden de a uno (uno inválido se ignora).
async function fetchPool(entries, { mp, soldAt, confirmedAt, now, signal }) {
  // Tope: un carrito viejo no hace recorrer semanas de pagos (el plazo de una
  // transferencia es de 3 días hábiles).
  const from = new Date(Math.max(now.getTime() - MAX_LOOKBACK_DAYS * 24 * 60 * MIN, Math.min(
    soldAt.getTime() - MATCH_WINDOW.transferBeforeMinutes * MIN,
    confirmedAt.getTime() - MATCH_WINDOW.posnetMinutes * MIN,
  )));
  // Por id: un mismo pago nunca aparece dos veces (sería un falso dudoso).
  const byId = new Map();
  for (const p of await mp.searchPayments({ from, to: now, ...(signal ? { signal } : {}) })) if (!byId.has(p.id)) byId.set(p.id, p);
  const ops = [...new Set(entries.map((e) => e.operationNumber).filter((op) => op && !byId.has(String(op))))];
  for (const op of ops) {
    signal?.throwIfAborted();
    try {
      const p = await mp.getPayment(op, ...(signal ? [{ signal }] : []));
      if (p && !byId.has(p.id)) byId.set(p.id, p);
    } catch (err) {
      if (signal?.aborted) throw err;
      // N° que no es un id de Mercado Pago: se busca por monto como si no estuviera.
    }
  }
  const wanted = new Set(entries.map((e) => cents(e.amount)));
  return [...byId.values()].filter((p) => p.status === 'approved' && wanted.has(cents(p.amount)));
}

// Corta `promise` cuando se aborta `signal` (por si el cliente no lo respeta).
function untilAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Tiempo agotado'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

// { [key]: { status, paymentId?, candidates?, checkedAt, deadline?, error? } }.
// `usedIds`: Set de ids ya ligados a otras órdenes, o función async (ids) → Set
// para leer solo los candidatos. `keys`: solo cruza esos cobros (los demás ni
// se consultan ni toman pagos). `budgetMs`: tiempo total para Mercado Pago
// (búsqueda y pagos de a uno); si se pasa, como si no respondiera. Nunca tira:
// si Mercado Pago falla o tarda, pendiente.
export async function checkOrderMp(order, { mp, locale, methodsById, usedIds = new Set(), now = new Date(), keys = null, budgetMs = null }) {
  const entries = mpPaymentsOf(order, methodsById).filter((e) => !keys || keys.has(e.key));
  if (!entries.length) return {};
  const at = new Date(now);
  const checkedAt = at.toISOString();
  // Venta: cuando el vendedor la mandó a caja (o se creó el carrito).
  const sold = order.sentAt ?? order.createdAt;
  const soldAt = sold ? toDate(sold) : at;
  const confirmedAt = order.confirmedAt ? toDate(order.confirmedAt) : at;
  // Plazo de la transferencia: 3 días hábiles desde la venta.
  const deadline = businessDeadline(confirmedAt).toISOString();
  // `amount`: el monto consultado; al confirmar se compara con el que se cobra.
  const base = (e) => ({ amount: e.amount, checkedAt, ...(e.transfer ? { deadline } : {}) });
  try {
    if (!mp) throw new Error('Falta MP_ACCESS_TOKEN');
    const budget = budgetMs != null ? new AbortController() : null;
    const timer = budget && setTimeout(() => budget.abort(new Error(`Mercado Pago no respondió en ${budgetMs} ms`)), budgetMs);
    let pool;
    try {
      pool = await untilAborted(fetchPool(entries, { mp, soldAt, confirmedAt, now: at, signal: budget?.signal }), budget?.signal);
    } finally {
      clearTimeout(timer);
    }
    const used = new Set(typeof usedIds === 'function' ? await usedIds(pool.map((p) => p.id)) : usedIds);
    const out = {};
    for (const e of entries) {
      const r = e.transfer
        ? matchTransfer({ amount: e.amount, customerDoc: order.customer?.docNumber, operationNumber: e.operationNumber, soldAt }, pool, used)
        : matchPosnet({ amount: e.amount, operationNumber: e.operationNumber, storeId: locale?.mpStoreId ?? null, confirmedAt }, pool, used);
      if (r.paymentId) used.add(r.paymentId); // dos cobros de la venta no usan el mismo pago
      out[e.key] = { ...r, ...base(e) };
    }
    return out;
  } catch (err) {
    if (mp) console.error('[mp] no se pudo consultar Mercado Pago:', err.message);
    return Object.fromEntries(entries.map((e) => [e.key, { status: 'pendiente', ...base(e), error: MP_UNAVAILABLE }]));
  }
}

// Ids de Mercado Pago ya ligados a una orden (salvo `exceptOrderId`). Con `ids`
// lee solo esos documentos.
export async function loadUsedMpIds(db = getDb(), { ids = null, exceptOrderId = null } = {}) {
  const col = db.collection(MP_LINKS);
  const snaps = ids
    ? (await Promise.all([...new Set(ids.map(String))].map((id) => col.doc(id).get()))).filter((s) => s.exists)
    : (await col.get()).docs;
  return new Set(snaps.filter((s) => s.data().orderId !== exceptOrderId).map((s) => s.id));
}

// Lo que se escribe al confirmar. `owners`: Map paymentId → orderId de los
// links ya guardados (leídos en la transacción). Un pago ligado a otra orden no
// se usa: ese cobro queda pendiente. Una transferencia sin verificar solo se
// confirma aceptándola como pendiente y sin "Se lo lleva ahora" (`enforce`:
// false si la venta ya está en Odoo, sus pagos y entregas ya no cambian).
export function planMpConfirm(order, entries, results, { owners, acceptPendingTransfer = false, enforce = true, now = new Date() }) {
  const checkedAt = new Date(now).toISOString();
  const mp = {};
  for (const e of entries) {
    // Sin resultado, o consultado con otro monto (el pago cambió o se recalculó
    // entre la consulta y la transacción): no se usa, queda pendiente.
    const found = results?.[e.key];
    let r = found && cents(found.amount) === cents(e.amount) ? found : {
      status: 'pendiente', amount: e.amount, checkedAt, error: MP_UNAVAILABLE,
      ...(e.transfer ? { deadline: found?.deadline ?? businessDeadline(now).toISOString() } : {}),
    };
    const owner = r.paymentId ? owners.get(r.paymentId) : undefined;
    if (owner && owner !== order.id) {
      const { paymentId: _taken, ...rest } = r;
      r = { ...rest, status: 'pendiente' };
    }
    mp[e.key] = r;
  }
  const unverifiedTransfer = entries.some((e) => e.transfer && mp[e.key].status !== 'verificado');
  if (unverifiedTransfer && enforce) {
    if (activeLines(order.lines).some((l) => l.delivery === 'ahora')) throw new Error(PENDING_TRANSFER_DELIVERY_ERROR);
    if (!acceptPendingTransfer) throw new Error(PENDING_TRANSFER_ERROR);
  }
  const link = entries.filter((e) => mp[e.key].paymentId).map((e) => ({ paymentId: mp[e.key].paymentId, key: e.key }));
  const keep = new Set(link.map((l) => l.paymentId));
  const unlink = Object.values(order.mp ?? {}).map((r) => r?.paymentId)
    .filter((id) => id && !keep.has(id) && owners.get(id) === order.id);
  return {
    mp, link, unlink: [...new Set(unlink)],
    mpOpen: computeMpOpen({ ...order, mp }, now),
    mpPendingAccepted: unverifiedTransfer && acceptPendingTransfer,
  };
}

// Venta anulada: suelta los pagos de Mercado Pago ligados a ella (quedan
// libres para otra venta) y la saca del cruce (mpOpen false). Nunca tira.
export async function releaseMpLinks(order, db) {
  try {
    const store = db ?? getDb();
    const snap = await store.collection(MP_LINKS).where('orderId', '==', order.id).get();
    const ids = snap.docs.map((d) => d.id);
    await Promise.all(ids.map((id) => store.collection(MP_LINKS).doc(id).delete()));
    await store.collection(ORDERS).doc(order.id).update({ mpOpen: false, updatedAt: new Date() });
    return { released: ids };
  } catch (err) {
    console.warn(`[mp] no se pudieron soltar los pagos de Mercado Pago de ${order.id}: ${err.message}`);
    return { released: [], error: err.message };
  }
}

// Se puso el aviso de transferencia pendiente en los remitos: la tarea de
// Mercado Pago lo saca cuando se acrediten (y hasta entonces la venta sigue en el cruce).
export async function markPickingWarningOn(orderId, db = getDb()) {
  await db.collection(ORDERS).doc(orderId).update({ pickingWarningOn: true, pickingWarningCleared: false, mpOpen: true, updatedAt: new Date() });
}

// Ids que la transacción tiene que leer de pos_mp_links.
export const mpLinkIdsOf = (order, results) => [...new Set([
  ...Object.values(results ?? {}).map((r) => r?.paymentId),
  ...Object.values(order.mp ?? {}).map((r) => r?.paymentId),
].filter(Boolean).map(String))];
