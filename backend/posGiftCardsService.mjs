// posGiftCardsService.mjs — cargar y quitar gift cards (cupones de Tiendanube) en una orden de caja.
// Tiendanube y Odoo se consultan fuera de la transacción; adentro se relee la orden y la reserva.
import { getDb } from './firestore.mjs';
import { findCouponByCode as tnFindCouponByCode } from './tiendanube.mjs';
import { findGiftCardProducts as odooFindGiftCardProducts } from './posOdoo.mjs';
import { isDirectorio } from './posPricing.mjs';
import { assertDraftEditable, COLLECTION } from './posOrders.mjs';
import { normalizeGiftCode, isGiftCode, giftCouponError, giftAmountOf, pickGiftProduct } from './posGiftCards.mjs';

export const GIFT_COLLECTION = 'pos_gift_cards';

const forbidden = () => Object.assign(new Error('No tenés acceso a ese local'), { status: 403 });

// Fecha de hoy en Argentina, YYYY-MM-DD.
export const todayAr = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());

const defaultDeps = () => ({
  db: getDb(), findCouponByCode: tnFindCouponByCode, findGiftCardProducts: odooFindGiftCardProducts, today: todayAr(),
});

function assertOrderTakesGifts(order, user) {
  if (order.localId !== user.localId) throw forbidden();
  assertDraftEditable(order);
  if (isDirectorio(order)) throw new Error('Las ventas con lista Directorio no llevan gift cards');
  if ((order.returnLines ?? []).length) throw new Error('Un cambio no se puede pagar con gift card');
}

const readOrder = async (db, orderId) => {
  const snap = await db.collection(COLLECTION).doc(orderId).get();
  if (!snap.exists) throw new Error('Pedido no encontrado');
  return { id: snap.id, ...snap.data() };
};

export async function addGiftCard(orderId, user, rawCode, deps = {}) {
  const { db, findCouponByCode, findGiftCardProducts, today } = { ...defaultDeps(), ...deps };
  const code = normalizeGiftCode(rawCode);
  if (!isGiftCode(code)) throw new Error('El código no es de una gift card');

  const first = await readOrder(db, orderId);
  assertOrderTakesGifts(first, user);
  if ((first.giftCards ?? []).some((g) => g.code === code)) throw new Error('Esa gift card ya está cargada en esta venta');

  const coupon = await findCouponByCode(code);
  const couponError = giftCouponError(coupon, today);
  if (couponError) throw new Error(couponError);
  const amount = giftAmountOf(coupon);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('La gift card tiene un valor inválido: avisá a administración');
  const product = pickGiftProduct(await findGiftCardProducts(), amount);
  if (!product) throw new Error(`No hay SKU de gift card para $${amount}: avisá a administración`);
  const gift = { code, couponId: coupon.id, amount, productId: product.productId, sku: product.sku };

  const orderRef = db.collection(COLLECTION).doc(orderId);
  const giftRef = db.collection(GIFT_COLLECTION).doc(code);
  return db.runTransaction(async (tx) => {
    const [orderSnap, giftSnap] = await Promise.all([tx.get(orderRef), tx.get(giftRef)]);
    if (!orderSnap.exists) throw new Error('Pedido no encontrado');
    const order = { id: orderSnap.id, ...orderSnap.data() };
    assertOrderTakesGifts(order, user);
    if ((order.giftCards ?? []).some((g) => g.code === code)) throw new Error('Esa gift card ya está cargada en esta venta');
    const now = new Date();
    if (giftSnap.exists) {
      const res = giftSnap.data();
      if (res.orderId !== orderId) throw new Error(`Esta gift card está en otra venta (${res.orderNumber ?? res.orderId})`);
      if (res.state !== 'reservado') throw new Error('Esta gift card ya fue usada o está desactivada');
    }
    const giftCards = [...(order.giftCards ?? []), gift];
    tx.set(giftRef, { code, couponId: coupon.id, amount, orderId, orderNumber: order.number ?? null, state: 'reservado', updatedAt: now });
    tx.update(orderRef, { giftCards, updatedAt: now });
    return { ...order, giftCards, updatedAt: now };
  });
}

export async function removeGiftCard(orderId, user, rawCode, deps = {}) {
  const { db } = { ...defaultDeps(), ...deps };
  const code = normalizeGiftCode(rawCode);
  const orderRef = db.collection(COLLECTION).doc(orderId);
  const giftRef = db.collection(GIFT_COLLECTION).doc(code);
  return db.runTransaction(async (tx) => {
    const [orderSnap, giftSnap] = await Promise.all([tx.get(orderRef), tx.get(giftRef)]);
    if (!orderSnap.exists) throw new Error('Pedido no encontrado');
    const order = { id: orderSnap.id, ...orderSnap.data() };
    if (order.localId !== user.localId) throw forbidden();
    assertDraftEditable(order);
    if (!(order.giftCards ?? []).some((g) => g.code === code)) throw new Error('Esa gift card no está cargada en esta venta');
    const res = giftSnap.exists ? giftSnap.data() : null;
    if (res && res.orderId === orderId && res.state !== 'reservado') throw new Error('Esta gift card ya se desactivó: anulá la venta');
    const giftCards = order.giftCards.filter((g) => g.code !== code);
    const now = new Date();
    if (res && res.orderId === orderId) tx.delete(giftRef);
    tx.update(orderRef, { giftCards, updatedAt: now });
    return { ...order, giftCards, updatedAt: now };
  });
}
