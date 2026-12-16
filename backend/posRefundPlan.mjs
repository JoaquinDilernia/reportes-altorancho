// Reintegros de una devolución (sin I/O): el reintegro va por el mismo medio
// con que se pagó la compra del POS, hasta lo cobrado con ese medio menos lo ya
// reintegrado. planRefunds arma order.mpRefunds (lo que va por Mercado Pago queda
// `por_aprobar`; lo que no se puede devolver por la API, `manual:<methodId>`
// `a_mano`) y lo que suma al índice de reintegrado por compra.
import { paymentsOf, CASH_METHOD_ID } from './posCash.mjs';
import { mpPaymentsOf, isMpPayment } from './posMpService.mjs';
import { round2 } from './posPricing.mjs';
import { pesos } from './posFormat.mjs';

// Índice `pos_purchase_refunds/{purchaseId}` = { byKey: { [key]: monto reintegrado } }.
export const PURCHASE_REFUNDS = 'pos_purchase_refunds';

// Interruptor MP_REFUNDS=0: no se aprueban reintegros (todo queda en el listado). Sin definir: prendido.
export const mpRefundsEnabled = () => process.env.MP_REFUNDS !== '0';

const REFUNDABLE_MP_STATUSES = ['verificado', 'conciliado'];
const NO_MP_PAYMENT = 'Sin pago de Mercado Pago para devolver';
const NOT_POS_PURCHASE = 'La compra no es del POS';

const cents = (n) => Math.round(Number(n) * 100);
const fromCents = (c) => round2(c / 100);
const getFrom = (byId, id) => (byId instanceof Map ? byId.get(id) : byId?.[id]);
const labelOf = (methodsById, methodId) => methodsById.get(methodId)?.label ?? methodId;

// Un elemento por cobro de la compra (sin saldo a favor), con lo que queda por reintegrar.
export function purchaseRefundables(purchase, methodsById, refunded = {}) {
  const mpKeys = mpPaymentsOf(purchase, methodsById).map((p) => p.key);
  let nextMp = 0;
  return paymentsOf(purchase).flatMap((p) => {
    if (p.methodId === 'saldo' || !(p.amount > 0)) return [];
    const key = isMpPayment(methodsById.get(p.methodId)) ? mpKeys[nextMp++] : `${p.methodId}:${p.detailId ?? ''}`;
    const mp = purchase.mp?.[key];
    const paymentId = mp && REFUNDABLE_MP_STATUSES.includes(mp.status) && mp.paymentId != null && mp.paymentId !== '' ? String(mp.paymentId) : null;
    // Cobro ya devuelto a mano en Mercado Pago: no se reintegra otra vez.
    const available = mp?.status === 'devuelto' ? 0 : Math.max(0, round2(p.amount - (refunded[key] ?? 0)));
    return [{
      purchaseId: purchase.id, purchaseNumber: purchase.number ?? null, key, methodId: p.methodId,
      amount: p.amount, available, paymentId,
    }];
  });
}

// Compras del POS de la devolución, en el orden en que aparecen sus líneas, con lo devuelto de cada una.
function appPurchasesOf(returnLines, purchasesById) {
  const weights = new Map();
  for (const l of returnLines ?? []) {
    if (l.source !== 'app' || !getFrom(purchasesById, l.purchaseId)) continue;
    weights.set(l.purchaseId, (weights.get(l.purchaseId) ?? 0) + l.qty * l.unitValue);
  }
  return [...weights].map(([id, weight]) => ({ purchase: getFrom(purchasesById, id), weight }));
}

// Restringido (mismo medio, con tope) solo si todas las líneas son de compras del POS.
export function refundCaps(returnLines, purchasesById, methodsById, refundedByPurchase = {}) {
  const restricted = (returnLines ?? []).length > 0 && returnLines.every((l) => l.source === 'app');
  const caps = {};
  for (const { purchase } of appPurchasesOf(returnLines, purchasesById)) {
    for (const r of purchaseRefundables(purchase, methodsById, refundedByPurchase[purchase.id] ?? {})) {
      caps[r.methodId] = round2((caps[r.methodId] ?? 0) + r.available);
    }
  }
  return { restricted, caps };
}

// El saldo a favor (refund.credit) siempre se puede elegir.
export function validateRefundMethods(refund, capsInfo, methodsById) {
  if (!capsInfo?.restricted) return;
  for (const { methodId, amount } of refund?.cashBack ?? []) {
    const cap = capsInfo.caps[methodId];
    const label = labelOf(methodsById, methodId);
    if (cap === undefined) throw new Error(`${label} no se usó en la compra: el reintegro va por el mismo medio con que se pagó`);
    if (cents(amount) > cents(cap)) throw new Error(`El reintegro por ${label} puede ser hasta ${pesos(cap)}`);
  }
}

// Reparte `total` centavos según los pesos, redondeando acumulado (suma exacta; el resto en la última).
function splitCents(total, weights) {
  const sum = weights.reduce((s, w) => s + w, 0);
  const ws = sum > 0 ? weights : weights.map(() => 1);
  const wSum = sum > 0 ? sum : ws.length;
  let acc = 0;
  let prev = 0;
  return ws.map((w, i) => {
    acc += w;
    const upTo = i === ws.length - 1 ? total : Math.round((total * acc) / wSum);
    const share = upTo - prev;
    prev = upTo;
    return share;
  });
}

export function planRefunds({ order, refund, purchasesById, methodsById, refundedByPurchase = {} }) {
  const mpRefunds = {};
  const refundedDelta = {};
  const returnLines = order?.returnLines ?? [];
  const purchases = appPurchasesOf(returnLines, purchasesById);
  const hasNonPos = returnLines.some((l) => l.source !== 'app');

  const refundedOf = (purchaseId) => {
    const base = refundedByPurchase[purchaseId] ?? {};
    const delta = refundedDelta[purchaseId] ?? {};
    const merged = { ...base };
    for (const [k, v] of Object.entries(delta)) merged[k] = round2((merged[k] ?? 0) + v);
    return merged;
  };
  const addManual = (methodId, amountCents, reason) => {
    const k = `manual:${methodId}`;
    const prev = mpRefunds[k];
    if (!prev) mpRefunds[k] = { amount: fromCents(amountCents), status: 'a_mano', reason };
    else {
      prev.amount = fromCents(cents(prev.amount) + amountCents);
      // Un solo a mano por medio: si hay más de un motivo, van todos.
      if (!prev.reason.split(' · ').includes(reason)) prev.reason = `${prev.reason} · ${reason}`;
    }
  };
  const assignPiece = (piece, amountCents, isCash) => {
    const byKey = (refundedDelta[piece.purchaseId] ??= {});
    byKey[piece.key] = fromCents(cents(byKey[piece.key] ?? 0) + amountCents);
    if (isCash) return;
    if (!piece.paymentId) return addManual(piece.methodId, amountCents, NO_MP_PAYMENT);
    const prev = mpRefunds[piece.paymentId];
    if (prev) prev.amount = fromCents(cents(prev.amount) + amountCents);
    else {
      mpRefunds[piece.paymentId] = {
        purchaseOrderId: piece.purchaseId, purchaseNumber: piece.purchaseNumber, key: piece.key,
        amount: fromCents(amountCents), status: 'por_aprobar',
      };
    }
  };

  // Mixta (hay líneas tpv/web/manual): esas líneas tienen su parte en el reparto y
  // nunca usan el tope de las compras del POS; cada compra toma como mucho su parte.
  const nonPosWeight = returnLines.filter((l) => l.source !== 'app').reduce((s, l) => s + l.qty * l.unitValue, 0);

  for (const { methodId, amount } of refund?.cashBack ?? []) {
    const isCash = methodId === CASH_METHOD_ID;
    const candidates = purchases.map(({ purchase, weight }) => ({
      weight,
      pieces: purchaseRefundables(purchase, methodsById, refundedOf(purchase.id))
        .filter((r) => r.methodId === methodId)
        .map((r) => ({ ...r, room: cents(r.available) })),
    })).filter((c) => hasNonPos || c.pieces.length);
    const roomOf = (c) => c.pieces.reduce((s, p) => s + p.room, 0);

    // Proporcional a lo devuelto de cada compra (y de las líneas que no son del POS), con tope.
    const total = cents(amount);
    const weights = [...candidates.map((c) => c.weight), ...(hasNonPos ? [nonPosWeight] : [])];
    const shares = weights.length ? splitCents(total, weights) : [];
    const nonPosShare = hasNonPos ? shares[candidates.length] : 0;
    const takes = candidates.map((c, i) => Math.min(shares[i], roomOf(c)));
    let left = total - nonPosShare - takes.reduce((s, t) => s + t, 0);
    // Solo en una devolución toda del POS: lo que no entra en una compra va a las que tienen lugar.
    if (!hasNonPos) {
      candidates.forEach((c, i) => {
        const extra = Math.min(left, roomOf(c) - takes[i]);
        takes[i] += extra;
        left -= extra;
      });
    }

    // Dentro de cada compra, en el orden de sus cobros.
    candidates.forEach((c, i) => {
      let rest = takes[i];
      for (const piece of c.pieces) {
        const take = Math.min(rest, piece.room);
        if (take > 0) assignPiece(piece, take, isCash);
        rest -= take;
      }
    });

    if (isCash) continue;
    if (nonPosShare > 0) addManual(methodId, nonPosShare, NOT_POS_PURCHASE);
    if (left > 0) addManual(methodId, left, NO_MP_PAYMENT);
  }
  return { mpRefunds, refundedDelta };
}

// Migración: devoluciones confirmadas desde esta fecha (anteriores a los reintegros por Mercado Pago).
export const MIGRATION_FROM = new Date('2026-12-01T00:00:00-03:00');
export const MIGRATION_REASON = 'Anterior a los reintegros por Mercado Pago';

// Cambio para una devolución confirmada desde el 2026-12-01 con reintegros no efectivo
// (`refund.cashBack`) y sin `mpRefunds`: cada medio queda `a_mano`. null si no hay nada que hacer.
export function migrationPatchOf(order, methodsById) {
  if (!order || order.status !== 'confirmado' || order.mpRefunds) return null;
  const at = order.confirmedAt?.toDate ? order.confirmedAt.toDate() : order.confirmedAt ? new Date(order.confirmedAt) : null;
  if (!at || Number.isNaN(at.getTime()) || at < MIGRATION_FROM) return null;
  const mpRefunds = {};
  for (const { methodId, amount } of order.refund?.cashBack ?? []) {
    if (methodId === CASH_METHOD_ID || !(Number(amount) > 0)) continue;
    const k = `manual:${methodId}`;
    mpRefunds[k] = { amount: round2((mpRefunds[k]?.amount ?? 0) + Number(amount)), status: 'a_mano', reason: MIGRATION_REASON };
  }
  if (!Object.keys(mpRefunds).length) return null;
  return { mpRefunds, mpRefundOpen: true };
}
