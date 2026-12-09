// posGiftCards.mjs — lógica pura de gift cards de Tiendanube como medio de pago (sin I/O).
import { round2 } from './posPricing.mjs';
import { pesos } from './posFormat.mjs';

export const normalizeGiftCode = (raw) => String(raw ?? '').toUpperCase().replace(/[\s-]+/g, '');
export const isGiftCode = (code) => /^GF[0-9A-F]{8}([0-9A-F]{2})?$/.test(code);

export function giftCouponError(coupon, todayYmd) {
  if (!coupon) return 'No existe una gift card con ese código';
  if (coupon.type !== 'absolute') return 'No es una gift card';
  const used = Number(coupon.used ?? 0);
  const maxUses = coupon.max_uses == null || coupon.max_uses === '' ? null : Number(coupon.max_uses);
  if (coupon.valid !== true || (maxUses != null && used >= maxUses)) {
    return 'Esta gift card ya fue usada o está desactivada';
  }
  if (coupon.start_date && todayYmd < coupon.start_date) return 'Esta gift card todavía no está vigente';
  if (coupon.end_date && todayYmd > coupon.end_date) return 'Esta gift card está vencida';
  return null;
}

export const giftAmountOf = (coupon) => round2(Number(coupon.value));

export const giftTotal = (giftCards) => round2((giftCards || []).reduce((s, g) => s + Number(g.amount || 0), 0));

// En Odoo la gift no va como línea: es parte del % de descuento de línea. El
// código y el monto quedan en la nota del pedido.
export const giftNoteFor = (giftCards) => ((giftCards || []).length
  ? `Gift card: ${giftCards.map((g) => `${g.code} (${pesos(g.amount)})`).join(', ')}`
  : null);
