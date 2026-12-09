// posGiftCards.mjs — lógica pura de gift cards de Tiendanube como medio de pago (sin I/O).
import { round2, netOfIva } from './posPricing.mjs';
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
  const p = (products || []).find((x) =>
    String(x.default_code || '').startsWith('GFT') && Math.abs(Number(x.lst_price) - amount) < 1); // lst_price de los GFT = valor de la gift (con IVA)
  return p ? { productId: p.id, sku: p.default_code } : null;
}

export const giftTotal = (giftCards) => round2((giftCards || []).reduce((s, g) => s + Number(g.amount || 0), 0));

// Cada gift va entera a un solo pedido: el que más lugar tiene. Mayores primero.
export function assignGiftsToGroups(groups, gifts) {
  const room = new Map(groups.map((g) => [g.group, g.amount]));
  const out = new Map(groups.map((g) => [g.group, []]));
  const sorted = [...gifts].sort((a, b) => b.amount - a.amount);
  for (const gift of sorted) {
    let best = null;
    for (const [group, left] of room) if (best == null || left > room.get(best)) best = group;
    if (best == null || room.get(best) < gift.amount - 0.01) {
      throw new Error(`La gift card ${gift.code} (${pesos(gift.amount)}) no entra en ningún pedido: el pedido con más lugar tiene ${pesos(round2(best == null ? 0 : room.get(best)))}`);
    }
    out.get(best).push(gift.code);
    room.set(best, round2(room.get(best) - gift.amount));
  }
  return out;
}

export const giftOdooLine = ({ code, amount, productId }) => ({
  productId, qty: -1, unitPrice: netOfIva(amount), discountPct: 0, name: `GIFT CARD ${code}`,
});
