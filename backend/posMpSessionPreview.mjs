// Vista previa de Mercado Pago de una caja, para la pantalla de aprobación
// (decisión 18/12/2026): qué cobros de MP de sus ventas se van a conciliar
// cuando administración dé el OK, cuáles esperan el extracto y cuáles hay que
// revisar. Solo lee (Firestore y Odoo, dos lecturas a Odoo por caja).
import { getDb } from './firestore.mjs';
import { defaultOdoo } from './posOdoo.mjs';
import { odooPaymentOf } from './posConfirm.mjs';
import { MP_JOURNAL_ID } from './posMpService.mjs';
import { statementRefsOf } from './posMpOdoo.mjs';
import { isSessionMpApproved } from './posCashClose.mjs';

const SESSIONS = 'pos_cash_sessions';
const ORDERS = 'pos_orders';
const TOLERANCE_CENTS = 100;
const cents = (n) => Math.round(Number(n) * 100);
export const PREVIEW_GROUPS = ['listo', 'esperando', 'revisar', 'pendiente', 'conciliado', 'resuelto'];
const ISSUE_REASON = {
  dudoso: 'Dudoso: revisar en Mercado Pago', no_encontrado: 'No se encontró en Mercado Pago', devuelto: 'Devuelto en Mercado Pago',
};

// Un cobro verificado, con lo leído de Odoo: a qué grupo va y por qué.
function classifyVerified(entry, odooPaymentId, payment, lines) {
  if (!odooPaymentId) return { group: 'revisar', reason: 'Falta el recibo de Odoo' };
  if (!payment) return { group: 'revisar', reason: 'No se encontró el recibo de Odoo' };
  if (payment.state === 'cancel') return { group: 'resuelto', reason: 'Venta anulada' };
  if (!lines.length) return { group: 'esperando', reason: 'Todavía no está en el extracto' };
  if (lines.length > 1) return { group: 'revisar', reason: 'Hay más de una línea de este pago en el extracto' };
  const [line] = lines;
  if (line.is_reconciled) return { group: 'conciliado', reason: 'Conciliado en Odoo', statementLineId: line.id };
  const diff = cents(line.amount) - cents(payment.amount);
  if (Math.abs(diff) > TOLERANCE_CENTS) {
    return { group: 'revisar', reason: 'El recibo de Odoo no coincide con el extracto (más de $1 de diferencia)', statementLineId: line.id };
  }
  return { group: 'listo', statementLineId: line.id, difference: diff / 100 };
}

export async function previewSessionMp(sessionId, { db = getDb(), odoo = defaultOdoo } = {}) {
  const snap = await db.collection(SESSIONS).doc(sessionId).get();
  if (!snap.exists) throw Object.assign(new Error('No se encontró la caja'), { status: 404 });
  const session = snap.data();
  const orders = (await db.collection(ORDERS).where('cashSessionId', '==', sessionId).get()).docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((o) => o.status === 'confirmado');
  const entries = orders.flatMap((o) => Object.entries(o.mp ?? {}).map(([key, entry]) => ({
    order: o, key, entry, odooPaymentId: odooPaymentOf(o.odooPayments, key)?.paymentId ?? null,
  })));

  // Lo que hay que mirar en Odoo: los verificados.
  const verified = entries.filter((e) => e.entry?.status === 'verificado' && e.entry.paymentId);
  const paymentIds = [...new Set(verified.map((e) => e.odooPaymentId).filter(Boolean))];
  const mpIds = [...new Set(verified.map((e) => String(e.entry.paymentId)))];
  const payments = new Map();
  const linesByMp = new Map();
  if (paymentIds.length) {
    for (const p of await odoo.read('account.payment', 'read', [paymentIds], { fields: ['state', 'amount'] }) ?? []) payments.set(p.id, p);
  }
  if (mpIds.length) {
    const rows = await odoo.read('account.bank.statement.line', 'search_read',
      [[['journal_id', '=', MP_JOURNAL_ID], ['payment_ref', 'in', mpIds.flatMap(statementRefsOf)], ['amount', '>', 0]]],
      { fields: ['id', 'payment_ref', 'amount', 'is_reconciled'] }) ?? [];
    for (const r of rows) {
      const mpId = String(r.payment_ref).split(' ').at(-1);
      linesByMp.set(mpId, [...(linesByMp.get(mpId) ?? []), r]);
    }
  }

  const items = entries.map(({ order, key, entry, odooPaymentId }) => {
    const base = {
      orderId: order.id, orderNumber: order.number ?? order.id, key,
      amount: Number(entry?.amount) || 0, mpPaymentId: entry?.paymentId ? String(entry.paymentId) : null, status: entry?.status ?? null,
    };
    switch (entry?.status) {
      case 'verificado':
        return { ...base, ...classifyVerified(entry, odooPaymentId, payments.get(odooPaymentId), linesByMp.get(String(entry.paymentId)) ?? []) };
      case 'conciliado': return { ...base, group: 'conciliado', reason: 'Conciliado' };
      case 'resuelto': return { ...base, group: 'resuelto', reason: entry.resolvedReason ?? 'Resuelto por administración' };
      case 'pendiente': return { ...base, group: 'pendiente', reason: 'Transferencia sin acreditar' };
      default: return { ...base, group: 'revisar', reason: ISSUE_REASON[entry?.status] ?? 'Revisar' };
    }
  }).sort((a, b) => String(a.orderNumber).localeCompare(String(b.orderNumber)) || a.key.localeCompare(b.key));

  const counts = Object.fromEntries(PREVIEW_GROUPS.map((g) => [g, items.filter((i) => i.group === g).length]));
  return { sessionId, approved: isSessionMpApproved(session), mpApproval: session.mpApproval ?? null, items, counts };
}
