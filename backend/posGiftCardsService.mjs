// posGiftCardsService.mjs — cargar y quitar gift cards (cupones de Tiendanube) en una orden de caja.
// Tiendanube y Odoo se consultan fuera de la transacción; adentro se relee la orden y la reserva.
import { getDb } from './firestore.mjs';
import { findCouponByCode as tnFindCouponByCode, setCouponValid as tnSetCouponValid } from './tiendanube.mjs';
import { findGiftCardProducts as odooFindGiftCardProducts } from './posOdoo.mjs';
import { pesos } from './posFormat.mjs';
import { isDirectorio } from './posPricing.mjs';
import { assertDraftEditable, COLLECTION, markOrderAnnulled, setOrderWarning } from './posOrders.mjs';
import { releaseMpLinks } from './posMpService.mjs';
import { normalizeGiftCode, isGiftCode, giftCouponError, giftAmountOf, pickGiftProduct } from './posGiftCards.mjs';

export const GIFT_COLLECTION = 'pos_gift_cards';

const forbidden = () => Object.assign(new Error('No tenés acceso a ese local'), { status: 403 });

// Fecha de hoy en Argentina, YYYY-MM-DD.
export const todayAr = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());

const defaultDeps = () => ({
  db: getDb(), findCouponByCode: tnFindCouponByCode, findGiftCardProducts: odooFindGiftCardProducts, today: todayAr(),
  setCouponValid: tnSetCouponValid,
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
  if (!product) throw new Error(`No hay SKU de gift card para ${pesos(amount)}: avisá a administración`);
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
  const { db, setCouponValid } = { ...defaultDeps(), ...deps };
  const code = normalizeGiftCode(rawCode);
  const orderRef = db.collection(COLLECTION).doc(orderId);
  const giftRef = db.collection(GIFT_COLLECTION).doc(code);
  // Una orden en error sin Odoo sigue editable y sus gifts pueden estar ya
  // desactivadas en Tiendanube: se reactivan (fuera de la transacción) antes de sacarlas.
  const first = await readOrder(db, orderId);
  if (first.localId !== user.localId) throw forbidden();
  assertDraftEditable(first);
  const firstRes = (await giftRef.get()).data?.() ?? null;
  const gift = (first.giftCards ?? []).find((g) => g.code === code);
  let reactivated = false;
  if (gift && firstRes && firstRes.orderId === orderId && firstRes.state === 'desactivado') {
    try {
      await setCouponValid(gift.couponId, true);
    } catch (err) {
      throw new Error(`No se pudo reactivar ${code} en Tiendanube: ${err.message}. Probá de nuevo`);
    }
    reactivated = true;
  }
  try {
  return await db.runTransaction(async (tx) => {
    const [orderSnap, giftSnap] = await Promise.all([tx.get(orderRef), tx.get(giftRef)]);
    if (!orderSnap.exists) throw new Error('Pedido no encontrado');
    const order = { id: orderSnap.id, ...orderSnap.data() };
    if (order.localId !== user.localId) throw forbidden();
    assertDraftEditable(order);
    if (!(order.giftCards ?? []).some((g) => g.code === code)) throw new Error('Esa gift card no está cargada en esta venta');
    const res = giftSnap.exists ? giftSnap.data() : null;
    if (res && res.orderId === orderId && res.state === 'usado') throw new Error('Esta gift card ya se desactivó: anulá la venta');
    const giftCards = order.giftCards.filter((g) => g.code !== code);
    const now = new Date();
    if (res && res.orderId === orderId) tx.delete(giftRef);
    tx.update(orderRef, { giftCards, updatedAt: now });
    return { ...order, giftCards, updatedAt: now };
  });
  } catch (err) {
    // La reserva puede quedar 'reservado' o 'desactivado': el cupón no puede quedar válido en Tiendanube.
    if (reactivated) {
      try { await setCouponValid(gift.couponId, false); } catch (e) {
        console.warn(`[giftcards] no se pudo volver a desactivar ${code}: ${e.message}`);
      }
    }
    throw err;
  }
}

// ---- Confirmación ----

// Antes de crear nada en Odoo: cada gift de la orden se desactiva en
// Tiendanube (así no se puede usar en la tienda) y su reserva pasa a
// `desactivado`. Reintentable: las que ya quedaron desactivadas para esta
// orden en un intento anterior se vuelven a desactivar (PUT idempotente) sin revalidar. Si
// algo falla, se reactivan solo las desactivadas en ESTE intento y la venta no
// se confirma.
export async function deactivateGiftCards(order, deps = {}) {
  const { db, findCouponByCode, setCouponValid, today } = { ...defaultDeps(), ...deps };
  const done = [];
  for (const gift of order.giftCards ?? []) {
    const ref = db.collection(GIFT_COLLECTION).doc(gift.code);
    try {
      const snap = await ref.get();
      const res = snap.exists ? snap.data() : null;
      if (!res) throw new Error('no está reservada para esta venta');
      if (res.orderId !== order.id) throw new Error(`está reservada en otra venta (${res.orderNumber ?? res.orderId})`);
      // Ya desactivada en un intento anterior: se repite el PUT (idempotente) por si
      // un removeGiftCard la reactivó y falló después; no se revalida ni entra al rollback.
      if (res.state === 'desactivado') {
        // valid:false es lo esperado; lo que no puede haber pasado es que se haya usado en la web.
        const cur = await findCouponByCode(gift.code);
        if (!cur || String(cur.id) !== String(gift.couponId)) throw new Error('el cupón no coincide con el cargado: sacala y volvé a cargarla');
        if (cur.max_uses != null && cur.max_uses !== '' && Number(cur.used ?? 0) >= Number(cur.max_uses)) {
          throw new Error(`La gift card ${gift.code} ya se usó en otra compra: quitala de la venta`);
        }
        await setCouponValid(gift.couponId, false);
        continue;
      }
      if (res.state !== 'reservado') throw new Error('ya figura como usada');
      const coupon = await findCouponByCode(gift.code);
      const couponError = giftCouponError(coupon, today);
      if (couponError) throw new Error(couponError);
      if (String(coupon.id) !== String(gift.couponId)) throw new Error('el cupón no coincide con el cargado: sacala y volvé a cargarla');
      if (Math.abs(giftAmountOf(coupon) - Number(gift.amount)) >= 0.01) throw new Error('el valor cambió: sacala y volvé a cargarla');
      // Se anota antes del PUT: si la respuesta se pierde, igual se intenta reactivar.
      done.push({ gift, ref });
      await setCouponValid(gift.couponId, false);
      await ref.update({ state: 'desactivado', updatedAt: new Date() });
    } catch (err) {
      await reactivate(done, setCouponValid);
      throw new Error(`No se pudo desactivar la gift card ${gift.code} en Tiendanube: ${err.message}. La venta no se confirmó`);
    }
  }
}

// Deshace las desactivaciones de un intento. Si la reactivación falla, la
// reserva queda `desactivado` (es como está en Tiendanube) y el reintento la saltea.
async function reactivate(done, setCouponValid) {
  for (const { gift, ref } of done) {
    try {
      await setCouponValid(gift.couponId, true);
      await ref.update({ state: 'reservado', updatedAt: new Date() });
    } catch (err) {
      console.warn(`[giftcards] no se pudo reactivar ${gift.code}: ${err.message}`);
    }
  }
}

// Venta confirmada en Odoo: las reservas de la orden pasan a `usado`.
export async function markGiftCardsUsed(order, deps = {}) {
  const { db } = { ...defaultDeps(), ...deps };
  for (const gift of order.giftCards ?? []) {
    const ref = db.collection(GIFT_COLLECTION).doc(gift.code);
    const snap = await ref.get();
    if (!snap.exists || snap.data().orderId !== order.id) continue;
    await ref.update({ state: 'usado', updatedAt: new Date() });
  }
}

// ---- Anulación ----

// La venta se anuló (la transacción ya hizo commit): cada reserva de la orden
// se libera. Las desactivadas/usadas se reactivan en Tiendanube primero; si eso
// falla la reserva queda y se devuelve un aviso. Nunca tira.
export async function releaseGiftCards(order, deps = {}) {
  const warnings = [];
  try {
    const { db, setCouponValid } = { ...defaultDeps(), ...deps };
    for (const gift of order.giftCards ?? []) {
      try {
        const ref = db.collection(GIFT_COLLECTION).doc(gift.code);
        const snap = await ref.get();
        if (!snap.exists) continue;
        const res = snap.data();
        if (res.orderId !== order.id) continue;
        if (res.state === 'desactivado' || res.state === 'usado') {
          try {
            await setCouponValid(gift.couponId, true);
          } catch (err) {
            console.warn(`[giftcards] no se pudo reactivar ${gift.code}: ${err.message}`);
            warnings.push(`No se pudo reactivar ${gift.code} en Tiendanube: reactivala a mano`);
            continue;
          }
        }
        await ref.delete();
      } catch (err) {
        console.warn(`[giftcards] no se pudo liberar ${gift.code}: ${err.message}`);
        warnings.push(`No se pudo liberar ${gift.code}: revisala a mano`);
      }
    }
  } catch (err) {
    console.warn(`[giftcards] release falló: ${err.message}`);
    warnings.push('No se pudieron liberar las gift cards: revisalas a mano');
  }
  return { warnings };
}

// Anula la orden en la app y libera sus gift cards; los avisos quedan en la orden.
export async function annulOrderReleasingGifts(id, user, reason, deps = {}) {
  const annul = deps.markOrderAnnulled ?? markOrderAnnulled;
  const release = deps.releaseGiftCards ?? releaseGiftCards;
  const saveWarning = deps.setOrderWarning ?? setOrderWarning;
  let annulled = await annul(id, user, reason);
  // Cobros de Mercado Pago: sus pagos ligados quedan libres (nunca tira).
  if (annulled.mp || annulled.mpOpen) {
    await (deps.releaseMpLinks ?? releaseMpLinks)(annulled, deps.db);
    annulled = { ...annulled, mpOpen: false };
  }
  if (!(annulled.giftCards ?? []).length) return annulled;
  const { warnings } = await release(annulled, Object.fromEntries(["db", "setCouponValid"].filter((k) => deps[k]).map((k) => [k, deps[k]])));
  if (!warnings.length) return annulled;
  const warning = [annulled.warning, ...warnings].filter(Boolean).join(' · ');
  try { await saveWarning(id, warning); } catch (err) { console.warn(`[giftcards] no se pudo guardar el aviso: ${err.message}`); }
  return { ...annulled, warning };
}
