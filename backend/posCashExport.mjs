// Detalle de una caja por operación, para descargar (pedido de administración,
// 18/12/2026): una fila por cobro de cada venta de la caja, con todo lo que
// hace falta para revisar cuando no cierra Mercado Pago o el efectivo.
// Lo descargan admin (cualquier caja) y caja (las de su local). Solo lee.
import { getDb } from './firestore.mjs';
import { getPaymentMethodsById, TRANSFER_METHOD_ID } from './posConfig.mjs';
import { paymentsOf } from './posCash.mjs';
import { odooPaymentOf } from './posConfirm.mjs';
import { scopeLocalId } from './posAuth.mjs';

const SESSIONS = 'pos_cash_sessions';
const ORDERS = 'pos_orders';
const TZ = 'America/Argentina/Buenos_Aires';

export const CASH_EXPORT_COLUMNS = [
  ['fecha', 'Fecha'], ['venta', 'Venta'], ['estado', 'Estado'], ['vendedor', 'Vendedor'], ['cobro', 'Cobró'],
  ['cliente', 'Cliente'], ['documento', 'Documento'], ['caja', 'Caja'], ['factura', 'Factura'], ['pedidos', 'Pedidos Odoo'],
  ['medio', 'Medio de pago'], ['detalle', 'Detalle'], ['monto', 'Monto'], ['totalVenta', 'Total venta'],
  ['operacion', 'N° de operación'], ['estadoMp', 'Estado Mercado Pago'], ['pagoMp', 'Pago Mercado Pago'], ['reciboOdoo', 'Recibo Odoo'],
];
const MONEY_COLUMNS = new Set(['monto', 'totalVenta']);

const ORDER_STATUS = { confirmado: 'Confirmada', anulado: 'Anulada', confirmando: 'Confirmando', error: 'Con error' };
const MP_STATUS = {
  verificado: 'Verificado', pendiente: 'Transferencia pendiente', dudoso: 'Dudoso', no_encontrado: 'No encontrado',
  conciliado: 'Conciliado', devuelto: 'Devuelto', resuelto: 'Resuelto por administración',
};
const BOX = { fiscal: 'Con factura', internal: 'Sin factura' };

const toDate = (v) => (v?.toDate ? v.toDate() : v ? new Date(v) : null);
function fechaOf(v) {
  const d = toDate(v);
  if (!d || Number.isNaN(d.getTime())) return '';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('es-AR', {
    timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}
const dayOf = (v) => (toDate(v) ?? new Date()).toLocaleDateString('en-CA', { timeZone: TZ });

// Filas del detalle: ventas que llegaron a confirmarse (los carritos no), por número.
export function buildCashExportRows(orders, methodsById) {
  return orders
    .filter((o) => o.status && o.status !== 'carrito')
    .sort((a, b) => String(a.number ?? '').localeCompare(String(b.number ?? '')))
    .flatMap((o) => {
      let transfers = 0;
      const base = {
        fecha: fechaOf(o.confirmedAt), venta: o.number ?? '', estado: ORDER_STATUS[o.status] ?? o.status,
        vendedor: o.sellerName ?? '', cobro: o.confirmedBy?.name ?? o.confirmedBy ?? '',
        cliente: o.customer?.name ?? '', documento: o.customer?.docNumber ?? '',
        caja: BOX[o.invoiceMode] ?? '', factura: o.invoiceName ?? '',
        pedidos: (o.odooOrders ?? []).map((x) => x.odooOrderName).filter(Boolean).join(' / '),
        totalVenta: Number(o.totals?.total) || 0,
      };
      return paymentsOf(o).map((p) => {
        const method = methodsById.get(p.methodId);
        const n = p.methodId === TRANSFER_METHOD_ID ? ++transfers : null;
        // La misma clave que usan mp y odooPayments (mpPaymentsOf / planInvoicePayments).
        const key = n ? `${p.methodId}:#${n}` : `${p.methodId}:${p.detailId ?? ''}`;
        const mp = o.mp?.[key];
        const detail = (method?.details ?? []).find((d) => String(d.id) === String(p.detailId));
        return {
          ...base,
          medio: `${method?.label ?? p.methodId}${n > 1 ? ` ${n}` : ''}`,
          detalle: p.detailId ? (detail?.label ?? String(p.detailId)) : '',
          monto: Number(p.amount) || 0,
          operacion: p.operationNumber ?? '',
          estadoMp: mp ? (MP_STATUS[mp.status] ?? mp.status) : '',
          pagoMp: mp?.paymentId ? String(mp.paymentId) : '',
          reciboOdoo: odooPaymentOf(o.odooPayments, key)?.paymentId != null ? String(odooPaymentOf(o.odooPayments, key).paymentId) : '',
        };
      });
    });
}

// CSV para Excel en castellano: `;`, coma decimal, BOM y CRLF.
const cell = (v) => {
  const s = String(v ?? '');
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const money = (n) => String(Math.round(Number(n) * 100) / 100).replace('.', ',');
export function toCsv(rows) {
  const lines = [CASH_EXPORT_COLUMNS.map(([, label]) => label).join(';')];
  for (const r of rows) lines.push(CASH_EXPORT_COLUMNS.map(([k]) => cell(MONEY_COLUMNS.has(k) ? money(r[k]) : r[k])).join(';'));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export async function exportCashSession(sessionId, user, { db = getDb(), getMethodsById = getPaymentMethodsById } = {}) {
  const snap = await db.collection(SESSIONS).doc(sessionId).get();
  if (!snap.exists) throw Object.assign(new Error('No se encontró la caja'), { status: 404 });
  const session = snap.data();
  // Caja: solo las de su local (tira 403 si es de otro).
  scopeLocalId(user, session.localId);
  const orders = (await db.collection(ORDERS).where('cashSessionId', '==', sessionId).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  const rows = buildCashExportRows(orders, await getMethodsById());
  return { filename: `caja-${session.localId ?? 'local'}-${dayOf(session.closedAt ?? session.openedAt)}.csv`, csv: toCsv(rows) };
}
