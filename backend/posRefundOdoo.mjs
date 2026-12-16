// Paga en Odoo la nota de crédito de una devolución cuando Mercado Pago ya
// devolvió la plata: pago saliente en el diario de Mercado Pago (35) con el
// método por defecto del diario. No escribe en Firestore: devuelve
// { odooPaymentIds, warning } y quien llama lo guarda en mpRefunds[paymentId].
// Nunca tira.
import { defaultOdoo, registerInvoicePayment } from './posOdoo.mjs';
import { readMoveResiduals, todayArg } from './posReturnsOdoo.mjs';
import { MP_JOURNAL_ID } from './posMpService.mjs';
import { round2 } from './posPricing.mjs';

export const NO_CREDIT_NOTE_WARNING = 'Sin nota de crédito: registrá el reintegro a mano en Odoo';

export const refundMemo = (order, paymentId) => `${order.number} · Reintegro Mercado Pago · op ${paymentId}`;

// registerInvoicePayment no busca antes de crear (solo después, para devolver
// el id): la búsqueda previa por memo la hace este módulo, así un reintento no
// duplica el pago.
export async function findRefundPayment(memo, odoo = defaultOdoo) {
  const [row] = await odoo.read('account.payment', 'search_read', [[
    ['ref', '=', memo], ['journal_id', '=', MP_JOURNAL_ID], ['payment_type', '=', 'outbound'], ['state', '!=', 'cancel'],
  ]], { fields: ['id', 'amount'], order: 'id desc', limit: 1 });
  return row ? { id: row.id, amount: Number(row.amount) || 0 } : null;
}

export function defaultRefundOdooDeps(odoo = defaultOdoo) {
  return {
    readMoveResiduals: (ids) => readMoveResiduals(ids, odoo),
    findPaymentByMemo: (memo) => findRefundPayment(memo, odoo),
    registerInvoicePayment: (id, vals) => registerInvoicePayment(id, vals, odoo),
    today: () => todayArg(),
  };
}

const MAX_ROUNDING = 0.05;

export async function payRefundInOdoo(order, paymentId, deps = defaultRefundOdooDeps()) {
  const odooPaymentIds = [];
  try {
    const amount = round2(Number(order.mpRefunds?.[paymentId]?.amount) || 0);
    const ncs = Object.values(order.returnSteps?.creditNotes ?? {}).filter((n) => n.state === 'posted' && n.id);
    if (!ncs.length) return { odooPaymentIds, warning: NO_CREDIT_NOTE_WARNING };
    if (amount < 0.01) return { odooPaymentIds, warning: 'El reintegro no tiene monto: registralo a mano en Odoo' };
    const residuals = await deps.readMoveResiduals(ncs.map((n) => n.id));
    const base = refundMemo(order, paymentId);
    const date = deps.today ? deps.today() : todayArg();
    let left = amount;
    for (const nc of ncs) {
      if (left < 0.01) break;
      const name = residuals.get(nc.id)?.name ?? nc.name ?? nc.id;
      const memo = ncs.length > 1 ? `${base} · ${name}` : base;
      const existing = await deps.findPaymentByMemo(memo);
      if (existing) {
        odooPaymentIds.push(existing.id);
        left = round2(left - (existing.amount ?? 0));
        continue;
      }
      const pay = round2(Math.min(left, residuals.get(nc.id)?.residual ?? 0));
      if (pay < 0.01) continue;
      const id = await deps.registerInvoicePayment(nc.id, { journalId: MP_JOURNAL_ID, amount: pay, date, memo, paymentMethodLineId: null });
      if (id) odooPaymentIds.push(id);
      left = round2(left - pay);
    }
    // Hasta $ 0,05 es redondeo (la NC de Odoo puede quedar en $ 79,99 por $ 80): no se avisa.
    if (left > MAX_ROUNDING || (left >= 0.01 && !odooPaymentIds.length)) {
      return {
        odooPaymentIds,
        warning: odooPaymentIds.length
          ? `Quedaron $ ${left} sin nota de crédito abierta: registralos a mano en Odoo`
          : 'La nota de crédito no tiene saldo abierto: registrá el reintegro a mano en Odoo',
      };
    }
    return { odooPaymentIds, warning: null };
  } catch (err) {
    return { odooPaymentIds, warning: `No se pudo registrar el reintegro en Odoo (${err?.message ?? err}): registralo a mano` };
  }
}
