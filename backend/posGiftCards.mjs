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

export function pickGiftProduct(products, amount) {
  // lst_price de los GFT = valor de la gift (con IVA).
  const p = (products || []).find((x) => String(x.default_code || '').startsWith('GFT') && Math.abs(Number(x.lst_price) - amount) < 1);
  return p ? { productId: p.id, sku: p.default_code } : null;
}

export const giftTotal = (giftCards) => round2((giftCards || []).reduce((s, g) => s + Number(g.amount || 0), 0));

// En Odoo la gift va dentro del % de descuento de línea; además, como línea
// del SKU GFT en −1 a $0 (no mueve plata): la gift vuelve al stock del local.
export function giftOdooLine({ code, productId }) {
  if (!productId) throw new Error(`La gift card ${code} no tiene SKU: quitala y volvé a cargarla`);
  return { productId, qty: -1, unitPrice: 0, discountPct: 0, name: `GIFT CARD ${code}` };
}
