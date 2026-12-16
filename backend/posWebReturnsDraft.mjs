// Arma el borrador de una solicitud web desde lo que manda el panel o el bot.
// Lo que sale del pedido (valores, movimientos, fecha, plazo) lo pone el
// servidor: el cliente nunca manda unitValue, moveIds ni la compra.
import { validateDraft, isLate } from './posWebReturns.mjs';
import { resolveWebPurchase, resolveReturnLine } from './posWebReturnsPurchase.mjs';

const CUSTOMER_FIELDS = ['name', 'phone', 'email', 'doc', 'address', 'zone'];
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

// Zona según la dirección de envío del pedido: códigos postales 1000-1999 son
// CABA y el Gran Buenos Aires (AMBA); el resto del país, interior. Sin código
// postal, por la provincia. null si no se puede saber.
export function zoneFromShipping({ zip, province } = {}) {
  const cp = String(zip ?? '').match(/\d{4}/)?.[0];
  if (cp) return Number(cp) >= 1000 && Number(cp) <= 1999 ? 'amba' : 'interior';
  const p = String(province ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (!p) return null;
  if (/capital|caba|ciudad autonoma|buenos aires/.test(p)) return 'amba';
  return 'interior';
}

const defaultResolve = (n, opts) => resolveWebPurchase(n, undefined, opts);

// excludeRequestId: al editar, la propia solicitud no cuenta contra sí misma.
export async function buildDraftFromInput(input, { channel, settings, now = new Date(), resolve = defaultResolve, evidence = [], logisticsExtra = {}, excludeRequestId = null } = {}) {
  const i = input || {};
  const tnNumber = String(i.tnNumber ?? '').trim();
  if (!tnNumber) throw new Error('Falta el número de pedido');
  const { tn, purchase } = await resolve(tnNumber, { excludeRequestId });
  // La misma línea en dos filas (dos destinos) suma contra lo disponible.
  const taken = new Map();
  const returnLines = (Array.isArray(i.returnLines) ? i.returnLines : []).map((l) => {
    const key = String(l?.purchaseLineId);
    const resolved = resolveReturnLine(purchase, { purchaseLineId: l?.purchaseLineId, qty: l?.qty }, taken.get(key) ?? 0);
    taken.set(key, (taken.get(key) ?? 0) + resolved.qty);
    return { ...resolved, destinationId: l?.destinationId ?? null, color: l?.color, reasonNote: l?.reasonNote };
  });
  const nowISO = (now instanceof Date ? now : new Date(now)).toISOString();
  const customer = {
    name: tn?.customer?.name ?? '', phone: tn?.customer?.phone ?? '', email: tn?.customer?.email ?? '',
    doc: tn?.customer?.identification ?? '', address: tn?.shippingAddress ?? '',
  };
  const zone = zoneFromShipping({ zip: tn?.shippingZip, province: tn?.shippingProvince });
  if (zone) customer.zone = zone;
  for (const k of CUSTOMER_FIELDS) if (nonEmpty(i.customer?.[k])) customer[k] = i.customer[k];
  const lg = i.logistics || {};
  const draft = {
    kind: i.kind, reason: i.reason, reasonLabel: i.reasonLabel, reasonNote: i.reasonNote, productOrigin: i.productOrigin,
    channel, botConversationId: i.botConversationId ?? null,
    customer,
    purchase: {
      source: 'web', purchaseId: purchase.purchaseId, ref: purchase.ref, tnOrderId: purchase.tnOrderId, date: purchase.date,
      late: purchase.date ? isLate(purchase.date, nowISO, settings) : false,
    },
    returnLines,
    newLines: i.newLines,
    requestedNewLines: i.requestedNewLines,
    priority: i.priority,
    evidence,
    logistics: { mode: lg.mode, payer: lg.payer, cost: lg.cost, shippingCharge: lg.shippingCharge, ...logisticsExtra },
  };
  return validateDraft(draft, { settings, requireEvidence: false });
}
