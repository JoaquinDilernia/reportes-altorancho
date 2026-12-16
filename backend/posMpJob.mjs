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
import {
  checkOrderMp, loadUsedMpIds, defaultMpClient, isTransferKey, hasUnverifiedTransfer,
  computeMpOpen, verifiedSinceMs, MP_LINKS, MP_UNAVAILABLE,
} from './posMpService.mjs';

const ORDERS = 'pos_orders';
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

// Concilia en Odoo los cobros verificados de una venta. Devuelve los cambios a
// guardar (o null). Cada cobro por separado: un error se cuenta, el cobro
// queda verificado y se reintenta en la próxima vuelta.
async function reconcileOrder(order, mp, deps, now, res) {
  const entries = Object.entries(mp ?? {}).filter(([, r]) => r?.status === 'verificado' && r.paymentId);
  if (!entries.length) return null;
  const at = now.toISOString();
  const changes = {};
  let reconciled = 0;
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
      if (!deps.mp) throw new Error(MP_UNAVAILABLE);
      const payment = await deps.mp.getPayment(entry.paymentId);
      if (!payment) throw new Error(`El pago ${entry.paymentId} no aparece en Mercado Pago`);
      if (REFUNDED_MP_STATUSES.includes(payment.status)) {
        changes[key] = { ...entry, status: 'devuelto', mpStatus: payment.status, checkedAt: at };
        continue;
      }
      const odooPayment = await deps.reconcile.readOdooPayment(odooPaymentId);
      const out = await reconcileStep(entry, odooPayment, deps.reconcile);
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

// Una vuelta. `deps`: { listOpenOrders, saveOrderMp, mp, loadUsedMpIds,
// linkPayment, setPickingWarning, getPaymentMethodsById, getLocale, reconcile }
// (`reconcile`: { findStatementLine, readOdooPayment, reconcileStatementLine },
// o null/ausente para no conciliar).
export async function runMpCycle(deps, now = new Date()) {
  const res = { checked: 0, verified: 0, expired: 0, reconciled: 0, errors: [] };
  const orders = await deps.listOpenOrders();
  let methods = null;
  const locales = new Map();
  const ctx = {
    methodsById: async () => (methods ??= await deps.getPaymentMethodsById()),
    locale: async (id) => {
      if (!locales.has(id)) locales.set(id, await deps.getLocale(id));
      return locales.get(id);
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
      if (deps.reconcile) {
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
  return res;
}

// ---- Firestore ----

// Ventas con cobros de Mercado Pago abiertos (índice de un campo: mpOpen).
export async function listOpenMpOrders(db = getDb()) {
  const snap = await db.collection(ORDERS).where('mpOpen', '==', true).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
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

// `reconcile`: arma la conciliación en Odoo (index.mjs la prende con MP_RECONCILE=1).
export function defaultMpDeps(db = getDb(), { reconcile = false } = {}) {
  return {
    reconcile: reconcile ? defaultReconcileDeps() : null,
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
    if (res.checked || res.reconciled || res.errors.length) {
      console.log(`[mp] ${res.checked} ventas consultadas, ${res.verified} verificados, ${res.expired} vencidos, ${res.reconciled} conciliados`
        + (res.errors.length ? `; errores: ${res.errors.join(' · ')}` : ''));
    }
    return res;
  } finally {
    running = false;
  }
}
