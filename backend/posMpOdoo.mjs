// Conciliación en Odoo de los cobros de Mercado Pago del POS: la línea
// `Cobro <id>` (o `Ingreso de dinero` / `Dinero recibido <id>`) del extracto que importa administración (diario 35) contra el
// recibo (account.payment) que el POS registró al confirmar la venta. Solo se
// tocan líneas cuyo id de Mercado Pago quedó ligado a un cobro del POS.
// Las lecturas son de solo lectura; la escritura (reconcileStatementLine) sale
// de la prueba técnica (Task 6) y hasta entonces tira.
import { defaultOdoo } from './posOdoo.mjs';
import { MP_JOURNAL_ID } from './posMpService.mjs';

// 4.2.1.01.030 Ajuste por redondeo: la diferencia que se acepta va ahí, como a mano.
export const WRITEOFF_ACCOUNT_ID = 141;
// Diferencia aceptada entre Mercado Pago y el recibo de Odoo (en centavos: $1).
const TOLERANCE_CENTS = 100;
const cents = (n) => Math.round(Number(n) * 100);

// Cómo nombra el extracto de Mercado Pago un ingreso, con el id del pago:
// posnet y web "Cobro", transferencia desde un banco "Ingreso de dinero",
// desde otra cuenta de Mercado Pago "Dinero recibido" (visto el 16/12/2026).
export const STATEMENT_PREFIXES = ['Cobro', 'Ingreso de dinero', 'Dinero recibido'];
export const statementRefsOf = (mpPaymentId) => STATEMENT_PREFIXES.map((p) => `${p} ${mpPaymentId}`);

// Línea de ingreso del extracto del diario 35 con alguna de esas referencias, o
// null si todavía no se importó. Más de una: no se sabe cuál es, tira (no se concilia).
export async function findStatementLine(mpPaymentId, odoo = defaultOdoo) {
  const rows = await odoo.read('account.bank.statement.line', 'search_read',
    [[['journal_id', '=', MP_JOURNAL_ID], ['payment_ref', 'in', statementRefsOf(mpPaymentId)], ['amount', '>', 0]]],
    { fields: ['id', 'amount', 'is_reconciled'] });
  if (!rows?.length) return null;
  if (rows.length > 1) throw new Error(`Hay más de una línea del pago ${mpPaymentId} en el extracto`);
  const [l] = rows;
  return { id: l.id, amount: Number(l.amount), isReconciled: Boolean(l.is_reconciled) };
}

// Cómo nombra el extracto la devolución de un pago (línea negativa), con el id del pago.
export const REFUND_STATEMENT_PREFIXES = [
  'Devolución de cobro', 'Devolución parcial de cobro', 'Devolución de dinero recibido', 'Devolución parcial de dinero recibido',
];
export const refundStatementRefsOf = (mpPaymentId) => REFUND_STATEMENT_PREFIXES.map((p) => `${p} ${mpPaymentId}`);

// Línea de la devolución de un reintegro en el extracto del diario 35 (amount = −monto),
// o null si todavía no se importó. Más de una: no se sabe cuál es, tira.
export async function findRefundStatementLine(mpPaymentId, amount, odoo = defaultOdoo) {
  const rows = await odoo.read('account.bank.statement.line', 'search_read',
    [[['journal_id', '=', MP_JOURNAL_ID], ['payment_ref', 'in', refundStatementRefsOf(mpPaymentId)], ['amount', '=', -cents(amount) / 100]]],
    { fields: ['id', 'amount', 'is_reconciled'] });
  if (!rows?.length) return null;
  if (rows.length > 1) throw new Error(`Hay más de una línea de devolución del pago ${mpPaymentId} en el extracto`);
  const [l] = rows;
  return { id: l.id, amount: Number(l.amount), isReconciled: Boolean(l.is_reconciled) };
}

// Recibo del cobro en Odoo: estado y monto (cancelado = venta anulada), o null.
export async function readOdooPayment(paymentId, odoo = defaultOdoo) {
  const rows = await odoo.read('account.payment', 'read', [[paymentId]], { fields: ['state', 'amount'] });
  const p = rows?.[0];
  if (!p) return null;
  return { id: p.id, state: p.state, amount: Number(p.amount), cancelled: p.state === 'cancel' };
}

// Concilia la línea del extracto contra la línea 301 del recibo (con la
// diferencia a `writeoffAccountId` si viene). Cómo hacerlo por API en Odoo 16
// lo define la prueba técnica en producción (Task 6), que todavía no se hizo:
// hasta entonces no escribe nada y tira (la tarea lo cuenta y reintenta).
export async function reconcileStatementLine({ statementLineId: _l, paymentId: _p, writeoffAccountId: _w } = {}) {
  throw new Error('Conciliación por API pendiente de la prueba técnica (Task 6)');
}

// Un cobro verificado: 'anulado' (recibo cancelado, no se toca la línea),
// 'esperando' (sin línea importada), 'conciliado' (ya estaba, o se concilió
// ahora) o 'dudoso' (más de $1 de diferencia, sin escribir). `deps`:
// { findStatementLine(mpId), reconcileStatementLine({ statementLineId, paymentId, writeoffAccountId? }) }.
export async function reconcileStep(entry, odooPayment, deps) {
  if (!odooPayment) throw new Error('No se encontró el recibo de Odoo');
  if (!entry?.paymentId) throw new Error('El cobro no tiene pago de Mercado Pago');
  if (odooPayment.cancelled || odooPayment.state === 'cancel') return 'anulado';
  const line = await deps.findStatementLine(entry.paymentId);
  if (!line) return 'esperando';
  if (line.isReconciled) return 'conciliado';
  const diff = cents(line.amount) - cents(odooPayment.amount);
  if (Math.abs(diff) > TOLERANCE_CENTS) return 'dudoso';
  await deps.reconcileStatementLine({
    statementLineId: line.id, paymentId: odooPayment.id, ...(diff ? { writeoffAccountId: WRITEOFF_ACCOUNT_ID } : {}),
  });
  return 'conciliado';
}

// Lo que usa la tarea cuando la conciliación está prendida (MP_RECONCILE=1).
export function defaultReconcileDeps(odoo = defaultOdoo) {
  return {
    findStatementLine: (mpPaymentId) => findStatementLine(mpPaymentId, odoo),
    findRefundStatementLine: (mpPaymentId, amount) => findRefundStatementLine(mpPaymentId, amount, odoo),
    readOdooPayment: (paymentId) => readOdooPayment(paymentId, odoo),
    reconcileStatementLine,
  };
}
