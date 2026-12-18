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

// Cuentas del asiento que deja la importación del extracto y del recibo del POS.
const MP_ACCOUNT_ID = 307; // 1.1.1.02.015 Mercado Pago (liquidez del diario 35)
const SUSPENSE_ACCOUNT_ID = 300; // 1.1.1.02.001 Cuenta transitoria (línea sin conciliar)
// 301 Recibos pendientes (cobros) / 302 Pagos pendientes (reintegros).
const OUTSTANDING_ACCOUNT_IDS = [301, 302];
const idOf = (m2o) => (Array.isArray(m2o) ? m2o[0] : m2o ?? null);
const round2c = (c) => Math.round(c) / 100;

// Concilia la línea del extracto contra la línea 301/302 del recibo, como lo hace
// administración a mano (método probado en producción el 18/12/2026, líneas 221936/221937):
// borrador del asiento del extracto → la contrapartida transitoria (300) pasa a la
// cuenta del recibo, con su partner y su monto (la diferencia, hasta $1, a 141)
// → publicar → conciliar esa línea con la del recibo. Antes de escribir revisa
// todo; si algo no es como se espera, tira sin tocar Odoo. Si Odoo falla después
// del borrador, vuelve a publicar el asiento (queda como estaba) y tira.
export async function reconcileStatementLine({ statementLineId, paymentId, writeoffAccountId = WRITEOFF_ACCOUNT_ID } = {}, odoo = defaultOdoo) {
  const [st] = await odoo.read('account.bank.statement.line', 'read', [[statementLineId]],
    { fields: ['journal_id', 'amount', 'move_id', 'is_reconciled'] }) ?? [];
  if (!st) throw new Error(`No existe la línea de extracto ${statementLineId}`);
  if (idOf(st.journal_id) !== MP_JOURNAL_ID) throw new Error(`La línea ${statementLineId} no es del diario ${MP_JOURNAL_ID}`);
  if (st.is_reconciled) throw new Error(`La línea ${statementLineId} ya está conciliada`);
  const [pay] = await odoo.read('account.payment', 'read', [[paymentId]],
    { fields: ['state', 'amount', 'journal_id', 'partner_id', 'move_id'] }) ?? [];
  if (!pay) throw new Error(`No existe el recibo ${paymentId}`);
  if (pay.state !== 'posted') throw new Error(`El recibo ${paymentId} no está publicado (${pay.state})`);
  if (idOf(pay.journal_id) !== MP_JOURNAL_ID) throw new Error(`El recibo ${paymentId} no es del diario ${MP_JOURNAL_ID}`);

  const linesOf = (moveId) => odoo.read('account.move.line', 'search_read', [[['move_id', '=', moveId]]],
    { fields: ['id', 'account_id', 'debit', 'credit', 'reconciled'] });
  const stLines = await linesOf(idOf(st.move_id));
  const liquidity = stLines.filter((l) => idOf(l.account_id) === MP_ACCOUNT_ID);
  const counterparts = stLines.filter((l) => idOf(l.account_id) !== MP_ACCOUNT_ID);
  if (liquidity.length !== 1) throw new Error(`El asiento de la línea ${statementLineId} tiene ${liquidity.length} líneas en la cuenta de Mercado Pago`);
  if (counterparts.length !== 1) throw new Error(`El asiento de la línea ${statementLineId} tiene ${counterparts.length} contrapartidas`);
  const [suspense] = counterparts;
  if (idOf(suspense.account_id) !== SUSPENSE_ACCOUNT_ID) throw new Error(`La contrapartida de la línea ${statementLineId} no está en la cuenta transitoria`);
  const payLines = (await linesOf(idOf(pay.move_id))).filter((l) => OUTSTANDING_ACCOUNT_IDS.includes(idOf(l.account_id)));
  if (payLines.length !== 1) throw new Error(`El recibo ${paymentId} tiene ${payLines.length} líneas en recibos/pagos pendientes`);
  const [payLine] = payLines;
  if (payLine.reconciled) throw new Error(`La línea del recibo ya está conciliada (recibo ${paymentId})`);

  // Ingreso: el recibo debita 301 y la contrapartida va al haber; devolución, al revés.
  const incoming = Number(st.amount) > 0;
  if (incoming !== Number(payLine.debit) > 0) throw new Error(`La línea ${statementLineId} y el recibo ${paymentId} van en sentido contrario`);
  const diff = Math.abs(cents(st.amount)) - cents(pay.amount);
  if (Math.abs(diff) > TOLERANCE_CENTS) throw new Error(`La línea ${statementLineId} y el recibo ${paymentId} difieren en más de $1`);

  const side = incoming ? 'credit' : 'debit';
  const other = incoming ? 'debit' : 'credit';
  const partnerId = idOf(pay.partner_id) ?? false;
  const commands = [
    [1, liquidity[0].id, { partner_id: partnerId }],
    [1, suspense.id, { account_id: idOf(payLine.account_id), partner_id: partnerId, [side]: round2c(cents(pay.amount)), [other]: 0 }],
  ];
  if (diff) {
    // Entró más de lo cobrado: la diferencia va del mismo lado que la contrapartida.
    const [s, o] = diff > 0 ? [side, other] : [other, side];
    commands.push([0, 0, { account_id: writeoffAccountId, partner_id: false, name: 'Ajuste por redondeo', [s]: round2c(Math.abs(diff)), [o]: 0 }]);
  }

  const moveId = idOf(st.move_id);
  await odoo.write('account.move', 'button_draft', [[moveId]]);
  try {
    await odoo.write('account.move', 'write', [[moveId], { line_ids: commands }]);
    await odoo.write('account.move', 'action_post', [[moveId]]);
  } catch (err) {
    await odoo.write('account.move', 'action_post', [[moveId]]).catch(() => {});
    throw err;
  }
  await odoo.write('account.move.line', 'reconcile', [[suspense.id, payLine.id]]);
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
    reconcileStatementLine: (args) => reconcileStatementLine(args, odoo),
  };
}
