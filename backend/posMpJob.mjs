// Tarea programada de Mercado Pago (cada 15 minutos): vuelve a buscar los
// cobros pendientes de las ventas confirmadas, vence los que pasaron el plazo,
// concilia en Odoo los verificados cuya línea `Cobro <id>` ya se importó (si
// la conciliación está prendida) y saca el aviso "TRANSFERENCIA PENDIENTE – NO
// ENTREGAR" de los remitos cuando las transferencias de la venta quedan
// acreditadas. Nunca frena nada: un error de una venta se cuenta y se
// reintenta en la próxima vuelta.
import { getDb } from './firestore.mjs';
import { getLocale, getPaymentMethodsById } from './posConfig.mjs';
import { setPickingWarning } from './posOdoo.mjs';
import { odooPaymentOf } from './posConfirm.mjs';
import { reconcileStep, defaultReconcileDeps } from './posMpOdoo.mjs';
import { isSessionMpApproved } from './posCashClose.mjs';
import {
  checkOrderMp, loadUsedMpIds, defaultMpClient, isTransferKey, hasUnverifiedTransfer,
  computeMpOpen, verifiedSinceMs, MP_LINKS, MP_UNAVAILABLE,
} from './posMpService.mjs';
import { PURCHASE_REFUNDS, mpRefundsEnabled } from './posRefundPlan.mjs';
import {
  updateRefund, finishRefund, finishRefunded, isUnknownOutcome, refundIdempotencyKey, rejectedReason,
  payRefundAndSave, defaultPayRefundInOdoo, MP_NO_ANSWER, MP_REFUND_LINKS,
} from './posRefundAdmin.mjs';

const ORDERS = 'pos_orders';
const CASH_SESSIONS = 'pos_cash_sessions';
const cents = (n) => Math.round(Number(n) * 100);
const toDate = (v) => (v?.toDate ? v.toDate() : new Date(v));
// Día calendario de Argentina (UTC-3, sin horario de verano) como 'AAAA-MM-DD'.
const ART_OFFSET_MS = 3 * 60 * 60_000;
const artDay = (d) => new Date(new Date(d).getTime() - ART_OFFSET_MS).toISOString().slice(0, 10);

// Vencido: transferencia pasado su plazo; posnet desde el día siguiente a la venta.
function isExpired(key, entry, order, now) {
  if (isTransferKey(key)) return Boolean(entry.deadline) && now.getTime() >= new Date(entry.deadline).getTime();
  const sold = order.confirmedAt ?? order.sentAt ?? order.createdAt;
  return Boolean(sold) && artDay(now) > artDay(toDate(sold));
}

// Re-busca los cobros pendientes de una venta. Devuelve los cambios a guardar.
async function recheckOrder(order, deps, ctx, now, res) {
  const open = Object.entries(order.mp ?? {}).filter(([, r]) => r?.status === 'pendiente');
  if (!open.length) return null;
  res.checked += 1;
  // Los pagos que ya tienen los otros cobros de esta venta tampoco se usan
  // (loadUsedMpIds deja afuera los links propios), y solo se cruzan los pendientes.
  const own = Object.values(order.mp ?? {}).filter((r) => r?.status !== 'pendiente').map((r) => r?.paymentId)
    .filter(Boolean).map(String);
  const found = await checkOrderMp(order, {
    mp: deps.mp, locale: await ctx.locale(order.localId), methodsById: await ctx.methodsById(), now,
    keys: new Set(open.map(([key]) => key)),
    usedIds: async (ids) => new Set([...await deps.loadUsedMpIds(ids, order.id), ...own]),
  });
  const checkedAt = now.toISOString();
  const changes = {};
  let unavailable = false;
  let verified = 0;
  let expired = 0;
  for (const [key, prev] of open) {
    const r = found[key];
    // Sin resultado o con otro monto (no debería pasar en una venta confirmada): no se toca.
    if (!r || (prev.amount != null && cents(r.amount) !== cents(prev.amount))) continue;
    if (r.error) {
      unavailable = true;
      continue;
    }
    // Se conserva lo guardado (plazo, monto); cambian estado, pago y candidatos.
    const { paymentId: _p, candidates: _c, error: _e, ...base } = prev;
    if (r.status === 'verificado' && await deps.linkPayment(order.id, key, r.paymentId)) {
      changes[key] = { ...base, status: 'verificado', paymentId: r.paymentId, checkedAt };
      verified += 1;
    } else if (r.status === 'dudoso') {
      changes[key] = { ...base, status: 'dudoso', candidates: r.candidates, checkedAt };
    } else if (isExpired(key, prev, order, now)) {
      // Pendiente, o el pago encontrado ya es de otra venta.
      changes[key] = { ...base, status: 'no_encontrado', checkedAt };
      expired += 1;
    } else {
      changes[key] = { ...base, status: 'pendiente', checkedAt };
    }
  }
  if (unavailable) res.errors.push(`${order.number ?? order.id}: ${MP_UNAVAILABLE}`);
  return Object.keys(changes).length ? { changes, verified, expired } : null;
}

export const MISSING_ODOO_PAYMENT = 'Falta el recibo de Odoo';
// Días que un verificado espera su recibo de Odoo antes de pasar a dudoso.
export const MISSING_ODOO_PAYMENT_DAYS = 3;
const DAY_MS = 24 * 60 * 60_000;
// Estados de Mercado Pago de un pago que se devolvió: no se concilia, va a administración.
const REFUNDED_MP_STATUSES = ['refunded', 'cancelled', 'charged_back'];

// Pago devuelto entero (refunded) y cubierto por los reintegros del POS de ese
// cobro (índice pos_purchase_refunds de la venta): no es un problema, el cobro
// se concilia como siempre (la devolución tiene su propia línea en el extracto).
async function refundedByPos(order, key, payment, deps, ctx) {
  if (payment.status !== 'refunded' || !deps.loadPurchaseRefunds) return false;
  ctx.byKey ??= (await deps.loadPurchaseRefunds(order.id)) ?? {};
  const refunded = Number(payment.refundedAmount) || Number(payment.amount) || 0;
  return refunded > 0 && cents(ctx.byKey[key] ?? 0) >= cents(refunded);
}

// Concilia en Odoo los cobros verificados de una venta. Devuelve los cambios a
// guardar (o null). Cada cobro por separado: un error se cuenta, el cobro
// queda verificado y se reintenta en la próxima vuelta.
async function reconcileOrder(order, mp, deps, now, res) {
  const entries = Object.entries(mp ?? {}).filter(([, r]) => r?.status === 'verificado' && r.paymentId);
  if (!entries.length) return null;
  const at = now.toISOString();
  const changes = {};
  let reconciled = 0;
  const ctx = {};
  for (const [key, entry] of entries) {
    try {
      // Ventas viejas sin el id del recibo: no hay contra qué conciliar.
      const odooPaymentId = odooPaymentOf(order.odooPayments, key)?.paymentId;
      if (!odooPaymentId) {
        // Más de 3 días sin recibo: no se reintenta más, va a administración.
        if (now.getTime() - verifiedSinceMs(entry, order) > MISSING_ODOO_PAYMENT_DAYS * DAY_MS) {
          changes[key] = { ...entry, status: 'dudoso', candidates: [String(entry.paymentId)], checkedAt: at, error: MISSING_ODOO_PAYMENT };
          continue;
        }
        throw new Error(MISSING_ODOO_PAYMENT);
      }
      // Orden: el recibo (cancelado = venta anulada, sale del cruce), la línea
      // del extracto (sin importar: se espera sin consultar Mercado Pago) y
      // recién ahí Mercado Pago (pago devuelto: no se concilia).
      const odooPayment = await deps.reconcile.readOdooPayment(odooPaymentId);
      if (odooPayment?.cancelled || odooPayment?.state === 'cancel') {
        changes[key] = { ...entry, status: 'resuelto', resolvedBy: null, resolvedReason: 'Venta anulada', resolvedAt: at };
        continue;
      }
      const line = await deps.reconcile.findStatementLine(entry.paymentId);
      if (!line) continue;
      if (!deps.mp) throw new Error(MP_UNAVAILABLE);
      const payment = await deps.mp.getPayment(entry.paymentId);
      if (!payment) throw new Error(`El pago ${entry.paymentId} no aparece en Mercado Pago`);
      if (REFUNDED_MP_STATUSES.includes(payment.status) && !(await refundedByPos(order, key, payment, deps, ctx))) {
        changes[key] = { ...entry, status: 'devuelto', mpStatus: payment.status, checkedAt: at };
        continue;
      }
      const out = await reconcileStep(entry, odooPayment, { ...deps.reconcile, findStatementLine: async () => line });
      if (out === 'conciliado') {
        changes[key] = { ...entry, status: 'conciliado', reconciledAt: at };
        reconciled += 1;
      } else if (out === 'dudoso') {
        changes[key] = {
          ...entry, status: 'dudoso', candidates: [String(entry.paymentId)], checkedAt: at,
          error: 'El recibo de Odoo no coincide con el monto de Mercado Pago (más de $1 de diferencia)',
        };
      } else if (out === 'anulado') {
        // Recibo cancelado en Odoo (venta anulada): el cobro sale del cruce y su línea no se toca.
        changes[key] = { ...entry, status: 'resuelto', resolvedBy: null, resolvedReason: 'Venta anulada', resolvedAt: at };
      }
      // 'esperando': la línea todavía no se importó; queda verificado.
    } catch (err) {
      res.errors.push(`${order.number ?? order.id}: ${err.message}`);
    }
  }
  return Object.keys(changes).length ? { changes, reconciled } : null;
}

// ---- Reintegros por Mercado Pago (devoluciones con mpRefundOpen) ----

// Un devolviendo sin error recién aprobado lo está esperando administración: la tarea no lo toca.
export const REFUND_RETRY_AFTER_MS = 2 * 60_000;
// Diferencia de reloj aceptada entre el POS y Mercado Pago al buscar el reembolso ya hecho.
const REFUND_CLOCK_SKEW_MS = 60_000;
const FAILED_MP_REFUNDS = ['rejected', 'cancelled'];

// Reembolso de Mercado Pago ya ligado a alguna devolución (abierta o cerrada).
async function refundTaken(db, refundId, claimed) {
  if (claimed.has(refundId)) return true;
  return (await db.collection(MP_REFUND_LINKS).doc(refundId).get()).exists;
}

// El reembolso de este reintegro que ya está en Mercado Pago (se hizo pero no llegó la
// respuesta), o null. Solo si no hay dudas: un único candidato libre de ese monto desde
// la aprobación y ninguna otra devolución del mismo pago y monto devolviéndose. Si hay
// dudas, refundPayment con la clave de esta devolución trae el suyo (o lo hace).
async function findOwnRefund(payment, order, id, e, ctx) {
  const { db, claimed, orders } = ctx;
  const twin = orders.some((o) => o.id !== order.id && o.status === 'confirmado'
    && o.mpRefunds?.[id]?.status === 'devolviendo' && cents(o.mpRefunds[id].amount) === cents(e.amount));
  if (twin) return null;
  const since = Date.parse(e.approvedAt) - REFUND_CLOCK_SKEW_MS;
  const candidates = [];
  for (const r of payment.refunds ?? []) {
    if (r?.id == null || FAILED_MP_REFUNDS.includes(r.status) || cents(r.amount) !== cents(e.amount)) continue;
    if (!(Date.parse(r.createdAt) >= since)) continue;
    if (await refundTaken(db, String(r.id), claimed)) continue;
    candidates.push(r);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

// Un reintegro: devolviendo → busca el reembolso en Mercado Pago (o reintenta con
// la misma clave), devuelto → paga en Odoo, y con la conciliación prendida, la
// línea "Devolución … <id>" del extracto → conciliado. Cada escritura solo pisa
// el reintegro si sigue en el estado que se leyó.
async function settleRefund(order, id, entry, deps, now, res, ctx) {
  const { db, payRefundInOdoo, reconcile } = deps.refunds;
  let cur = order;
  let e = entry;
  if (e?.status === 'devolviendo') {
    if (!e.error && !(now.getTime() - Date.parse(e.approvedAt) >= REFUND_RETRY_AFTER_MS)) return;
    if (!deps.mp) throw new Error(MP_UNAVAILABLE);
    const payment = await deps.mp.getPayment(id);
    if (!payment) throw new Error(`El pago ${id} no aparece en Mercado Pago`);
    // No se vuelve a mirar lo que queda por devolver: vería el reembolso de esta misma devolución.
    let refund = await findOwnRefund(payment, order, id, e, ctx);
    let refundedAt = refund?.createdAt ?? now.toISOString();
    if (!refund) {
      // Con los reintegros apagados (MP_REFUNDS=0) no sale plata.
      if (!mpRefundsEnabled()) return;
      try {
        refund = await deps.mp.refundPayment(id, Number(e.amount), refundIdempotencyKey(order.id, id));
        refundedAt = now.toISOString();
      } catch (err) {
        if (isUnknownOutcome(err)) {
          await finishRefund(db, order.id, id, e.approvedAt, (x) => ({ ...x, error: MP_NO_ANSWER }));
          throw new Error(MP_NO_ANSWER);
        }
        await finishRefund(db, order.id, id, e.approvedAt, (x) => ({ ...x, status: 'a_mano', reason: rejectedReason(err) }));
        return;
      }
    }
    // Devuelto y ligado en una transacción; si el reembolso ya es de otra devolución → a_mano.
    cur = await finishRefunded(db, order.id, id, e.approvedAt, refund, refundedAt);
    e = cur?.mpRefunds?.[id];
    if (e?.status !== 'devuelto') return;
    if (e.refundId != null) ctx.claimed.add(String(e.refundId));
    res.refunds.refunded += 1;
  }
  // Devuelto sin el pago de Odoo ni el aviso: se paga la nota de crédito (una vez, con marca).
  if (e?.status === 'devuelto' && e.odooPaymentId == null && !e.odooWarning) {
    cur = await payRefundAndSave(db, cur, id, payRefundInOdoo, now);
    e = cur?.mpRefunds?.[id];
  }
  // Conciliación (MP_RECONCILE=1): la línea negativa del extracto contra el pago de Odoo.
  if (reconcile && e?.status === 'devuelto' && e.odooPaymentId != null) {
    const line = await reconcile.findRefundStatementLine(id, e.refundAmount ?? e.amount);
    if (!line) return;
    if (!line.isReconciled) await reconcile.reconcileStatementLine({ statementLineId: line.id, paymentId: e.odooPaymentId });
    const at = now.toISOString();
    const after = await updateRefund(db, order.id, id, (x) => (x.status === 'devuelto' && String(x.odooPaymentId) === String(e.odooPaymentId)
      ? { ...x, status: 'conciliado', reconciledAt: at } : null));
    const saved = after?.mpRefunds?.[id];
    if (saved?.status === 'conciliado' && saved.reconciledAt === at) res.refunds.reconciled += 1;
  }
}

async function settleRefunds(deps, now, res) {
  const orders = await deps.refunds.listOpenOrders();
  // Reembolsos ya tomados por reintegros del listado (los cerrados están en pos_mp_refund_links).
  const claimed = new Set(orders.flatMap((o) => Object.values(o.mpRefunds ?? {}).map((r) => r?.refundId))
    .filter((v) => v != null).map(String));
  const ctx = { db: deps.refunds.db, claimed, orders };
  for (const order of orders) {
    // Solo devoluciones confirmadas (las que quedaron en error no se devuelven).
    if (order.status !== 'confirmado') continue;
    for (const [id, entry] of Object.entries(order.mpRefunds ?? {})) {
      try {
        await settleRefund(order, id, entry, deps, now, res, ctx);
      } catch (err) {
        res.errors.push(`${order.number ?? order.id}: ${err.message}`);
      }
    }
  }
}

// Una vuelta. `deps`: { listOpenOrders, saveOrderMp, mp, loadUsedMpIds,
// linkPayment, setPickingWarning, getPaymentMethodsById, getLocale, reconcile }
// (`reconcile`: { findStatementLine, readOdooPayment, reconcileStatementLine },
// o null/ausente para no conciliar), loadPurchaseRefunds(ventaId) → byKey (opcional),
// refunds: { db, listOpenOrders, payRefundInOdoo, reconcile: { findRefundStatementLine,
// reconcileStatementLine } | null } (opcional: sin él no se tocan los reintegros).
export async function runMpCycle(deps, now = new Date()) {
  const res = { checked: 0, verified: 0, expired: 0, reconciled: 0, errors: [] };
  const orders = await deps.listOpenOrders();
  let methods = null;
  const locales = new Map();
  const sessions = new Map();
  const ctx = {
    methodsById: async () => (methods ??= await deps.getPaymentMethodsById()),
    locale: async (id) => {
      if (!locales.has(id)) locales.set(id, await deps.getLocale(id));
      return locales.get(id);
    },
    // OK de Mercado Pago de cada caja, leído una vez por vuelta. Sin caja: no.
    sessionMpApproved: async (sessionId) => {
      if (!sessionId || !deps.reconcile?.isSessionMpApproved) return false;
      if (!sessions.has(sessionId)) sessions.set(sessionId, Boolean(await deps.reconcile.isSessionMpApproved(sessionId)));
      return sessions.get(sessionId);
    },
  };
  for (const order of orders) {
    try {
      // Anulada: sale del cruce (sus pagos ya los soltó la anulación).
      if (order.status === 'anulado') {
        await deps.saveOrderMp(order.id, { mpOpen: false });
        continue;
      }
      // Sin confirmar (en error, reintentándose): la confirmación la vuelve a consultar.
      if (order.status !== 'confirmado') continue;
      const out = await recheckOrder(order, deps, ctx, now, res);
      let mp = order.mp;
      let saved = false;
      if (out) {
        saved = true;
        const after = await deps.saveOrderMp(order.id, { mp: out.changes });
        res.verified += out.verified;
        res.expired += out.expired;
        mp = after?.mp ?? { ...order.mp, ...out.changes };
      }
      // Solo se concilia con el OK de Mercado Pago de la caja de la venta (decisión 18/12/2026).
      if (deps.reconcile && await ctx.sessionMpApproved(order.cashSessionId)) {
        const rec = await reconcileOrder(order, mp, deps, now, res);
        if (rec) {
          saved = true;
          const after = await deps.saveOrderMp(order.id, { mp: rec.changes, from: 'verificado' });
          res.reconciled += rec.reconciled;
          mp = after?.mp ?? { ...mp, ...rec.changes };
        }
      }
      // Los remitos llevan el aviso de transferencia pendiente: con todas
      // acreditadas (o resueltas) se saca y se anota; si Odoo falla, se
      // reintenta en la próxima vuelta (mpOpen sigue en true hasta sacarlo).
      if (order.pickingWarningOn && !order.pickingWarningCleared && !hasUnverifiedTransfer(mp)) {
        const names = (order.odooOrders ?? []).map((o) => o.odooOrderName).filter(Boolean);
        await deps.setPickingWarning(names, false);
        await deps.saveOrderMp(order.id, { pickingWarningCleared: true });
        saved = true;
      }
      // Nada que guardar pero ya no hay nada abierto (verificado sin
      // conciliación prendida, o de más de 30 días): sale del cruce.
      if (!saved && !computeMpOpen({ ...order, mp }, now)) await deps.saveOrderMp(order.id, { recomputeOpen: true, now });
    } catch (err) {
      res.errors.push(`${order.number ?? order.id}: ${err.message}`);
    }
  }
  // Reintegros: el resultado solo los nombra si la vuelta hizo algo con ellos.
  if (deps.refunds) {
    res.refunds = { refunded: 0, reconciled: 0 };
    try {
      await settleRefunds(deps, now, res);
    } catch (err) {
      res.errors.push(`Reintegros: ${err.message}`);
    }
    if (!res.refunds.refunded && !res.refunds.reconciled) delete res.refunds;
  }
  return res;
}

// ---- Firestore ----

// Ventas con cobros de Mercado Pago abiertos (índice de un campo: mpOpen).
export async function listOpenMpOrders(db = getDb()) {
  const snap = await db.collection(ORDERS).where('mpOpen', '==', true).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// Devoluciones con reintegros abiertos (índice de un campo: mpRefundOpen).
export async function listOpenRefundOrders(db = getDb()) {
  const snap = await db.collection(ORDERS).where('mpRefundOpen', '==', true).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// Lo que el POS ya reintegró de cada cobro de una venta (índice pos_purchase_refunds).
export async function loadPurchaseRefunds(db, purchaseId) {
  const snap = await db.collection(PURCHASE_REFUNDS).doc(String(purchaseId)).get();
  return snap.exists ? { ...(snap.data().byKey ?? {}) } : {};
}

// Liga el pago al cobro en una transacción: libre o ya de este mismo cobro →
// true; de otra venta o de otro cobro de esta venta → false (no se toma).
export function linkMpPayment(db, orderId, key, paymentId) {
  const ref = db.collection(MP_LINKS).doc(String(paymentId));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) return snap.data().orderId === orderId && snap.data().key === key;
    tx.set(ref, { orderId, key, createdAt: new Date() });
    return true;
  });
}

// Guarda lo que cambió la tarea: `mpOpen` (venta anulada), `pickingWarningCleared`
// (se sacó el aviso de los remitos) o `mp` con los cobros re-buscados (`from`
// 'pendiente', por defecto) o conciliados (`from` 'verificado'). De `mp` solo
// pisa los cobros que siguen en el estado `from` (y, si no es pendiente, con el
// mismo pago): lo que resolvió administración mientras tanto queda.
// mpOpen se recalcula (computeMpOpen) salvo que venga dado.
export function saveOrderMpChanges(db, orderId, { mp: changes = null, from = 'pendiente', now = new Date(), ...flags } = {}) {
  const ref = db.collection(ORDERS).doc(orderId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const cur = snap.data();
    if (!changes) {
      const patch = {};
      if ('mpOpen' in flags) patch.mpOpen = Boolean(flags.mpOpen);
      // `recomputeOpen`: recalcula mpOpen con lo que hay guardado ahora.
      if (flags.recomputeOpen && !('mpOpen' in flags)) patch.mpOpen = computeMpOpen(cur, now);
      if ('pickingWarningCleared' in flags) {
        patch.pickingWarningCleared = Boolean(flags.pickingWarningCleared);
        if (!('mpOpen' in flags)) patch.mpOpen = computeMpOpen({ ...cur, ...patch }, now);
      }
      tx.update(ref, { ...patch, updatedAt: new Date() });
      return { id: orderId, ...cur, ...patch };
    }
    if (cur.status !== 'confirmado') return { id: orderId, ...cur };
    const mp = { ...(cur.mp ?? {}) };
    const unchanged = (prev, r) => prev?.status === from
      && (from === 'pendiente' || String(prev.paymentId ?? '') === String(r?.paymentId ?? ''));
    for (const [key, r] of Object.entries(changes)) if (unchanged(mp[key], r)) mp[key] = r;
    const open = computeMpOpen({ ...cur, mp }, now);
    tx.update(ref, { mp, mpOpen: open, updatedAt: new Date() });
    return { id: orderId, ...cur, mp, mpOpen: open };
  });
}

// ¿La caja tiene el OK de Mercado Pago de administración? (sin caja o inexistente: no)
export async function loadSessionMpApproved(db, sessionId) {
  if (!sessionId) return false;
  const snap = await db.collection(CASH_SESSIONS).doc(sessionId).get();
  return snap.exists ? isSessionMpApproved(snap.data()) : false;
}

// `reconcile`: arma la conciliación en Odoo (index.mjs la prende con MP_RECONCILE=1).
export function defaultMpDeps(db = getDb(), { reconcile = false } = {}) {
  const odooReconcile = reconcile ? { ...defaultReconcileDeps(), isSessionMpApproved: (id) => loadSessionMpApproved(db, id) } : null;
  return {
    reconcile: odooReconcile,
    loadPurchaseRefunds: (purchaseId) => loadPurchaseRefunds(db, purchaseId),
    refunds: {
      db,
      listOpenOrders: () => listOpenRefundOrders(db),
      payRefundInOdoo: defaultPayRefundInOdoo,
      reconcile: odooReconcile,
    },
    mp: defaultMpClient(),
    listOpenOrders: () => listOpenMpOrders(db),
    saveOrderMp: (orderId, patch) => saveOrderMpChanges(db, orderId, patch),
    loadUsedMpIds: (ids, exceptOrderId) => loadUsedMpIds(db, { ids, exceptOrderId }),
    linkPayment: (orderId, key, paymentId) => linkMpPayment(db, orderId, key, paymentId),
    setPickingWarning: (names, on) => setPickingWarning(names, on),
    getPaymentMethodsById,
    getLocale,
  };
}

// Para el cron: no arranca una vuelta si la anterior sigue corriendo (devuelve null).
let running = false;
export async function runScheduledMpCycle(makeDeps = defaultMpDeps, now = new Date()) {
  if (running) {
    console.warn('[mp] la vuelta anterior sigue corriendo: se saltea esta');
    return null;
  }
  running = true;
  try {
    const res = await runMpCycle(makeDeps(), now);
    if (res.checked || res.reconciled || res.refunds || res.errors.length) {
      console.log(`[mp] ${res.checked} ventas consultadas, ${res.verified} verificados, ${res.expired} vencidos, ${res.reconciled} conciliados`
        + (res.refunds ? `; reintegros: ${res.refunds.refunded} devueltos, ${res.refunds.reconciled} conciliados` : '')
        + (res.errors.length ? `; errores: ${res.errors.join(' · ')}` : ''));
    }
    return res;
  } finally {
    running = false;
  }
}
