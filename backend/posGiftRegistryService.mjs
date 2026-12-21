// posGiftRegistryService.mjs — activar, canjear y listar gift cards físicas.
// Firestore guarda el padrón y el estado; Tiendanube tiene el cupón. Se reclama
// el estado en una transacción antes de tocar Tiendanube y se revierte si falla.
import { getDb } from './firestore.mjs';
import {
  findCouponByCode as tnFindCouponByCode, createCoupon as tnCreateCoupon, updateCoupon as tnUpdateCoupon,
  setCouponValid as tnSetCouponValid, findCouponsByQuery as tnFindCouponsByQuery,
} from './tiendanube.mjs';
import { pesos } from './posFormat.mjs';
import { isAdminRole } from './posAuth.mjs';
import { findGiftCardProducts as odooFindGiftCardProducts } from './posOdoo.mjs';
import { pickGiftProduct } from './posGiftCards.mjs';
import {
  REGISTRY_COLLECTION, SOLD_STATES, STALE_ACTIVATION_MS, normalizeCardNumber, isCardNumber, parseAmount,
  parseEmail, cleanText, couponBody, couponAdoptable, reconcilePatch, publicCard, couponPrefixes,
} from './posGiftRegistry.mjs';

const defaultDeps = () => ({
  db: getDb(),
  findCouponByCode: tnFindCouponByCode,
  createCoupon: tnCreateCoupon,
  updateCoupon: tnUpdateCoupon,
  setCouponValid: tnSetCouponValid,
  findCouponsByQuery: tnFindCouponsByQuery,
  findGiftCardProducts: odooFindGiftCardProducts,
  now: () => new Date(),
});

// SKUs de gift card en Odoo (GFT…), de menor a mayor monto: [{ sku, amount }].
export async function listGiftSkus(deps = {}) {
  const { findGiftCardProducts } = { ...defaultDeps(), ...deps };
  return (await findGiftCardProducts())
    .filter((p) => String(p.default_code || '').startsWith('GFT') && Number(p.lst_price) > 0)
    .map((p) => ({ sku: p.default_code, amount: Math.round(Number(p.lst_price)) }))
    .sort((a, b) => a.amount - b.amount);
}

const toMs = (v) => (v?.toDate ? v.toDate().getTime() : v ? new Date(v).getTime() : 0);
const fmtDate = (v) => (v ? new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', dateStyle: 'short' }).format(new Date(toMs(v))) : '');

function cardNumberOf(raw) {
  const number = normalizeCardNumber(raw);
  if (!isCardNumber(number)) throw new Error('El número de tarjeta tiene que tener 16 dígitos');
  return number;
}

const ref = (db, number) => db.collection(REGISTRY_COLLECTION).doc(number);

async function readCard(db, number) {
  const snap = await ref(db, number).get();
  if (!snap.exists) throw Object.assign(new Error('Esa tarjeta no está en el registro de gift cards'), { status: 404 });
  return snap.data();
}

// El local que queda registrado: caja siempre el suyo; admin el que elija.
const localOf = (user, requested) => (isAdminRole(user.role) ? cleanText(requested, 10) || null : user.localId ?? null);

function notActiveError(card) {
  if (card.state === 'disponible') return 'Esta tarjeta todavía no fue activada';
  if (card.state === 'activando') return 'Esta tarjeta se está activando: probá de nuevo en un minuto';
  if (card.state === 'usada') {
    const where = card.usedChannel === 'web' ? 'en la tienda online' : `en el local${card.usedLocalId ? ` ${card.usedLocalId}` : ''}`;
    return `Esta gift card ya se usó ${where}${card.usedAt ? ` el ${fmtDate(card.usedAt)}` : ''}`;
  }
  return 'Esta tarjeta no está activa';
}

// Aplica lo que diga Tiendanube a una tarjeta activa. Devuelve la tarjeta al día.
async function applyCoupon(db, number, card, coupon, now) {
  const patch = reconcilePatch(card, coupon, now);
  if (!patch) return card;
  await ref(db, number).update(patch);
  return { ...card, ...patch };
}

export async function getCard(rawNumber, deps = {}) {
  const { db, findCouponByCode, now } = { ...defaultDeps(), ...deps };
  const number = cardNumberOf(rawNumber);
  let card = await readCard(db, number);
  if (card.state === 'activa') card = await applyCoupon(db, number, card, await findCouponByCode(number), now());
  return publicCard(number, card);
}

export async function activateCard(rawNumber, input, user, deps = {}) {
  const { db, findCouponByCode, createCoupon, findGiftCardProducts, now } = { ...defaultDeps(), ...deps };
  const number = cardNumberOf(rawNumber);
  const amount = parseAmount(input?.amount);
  const email = parseEmail(input?.email);
  const odooRef = cleanText(input?.odooRef, 40);
  if (odooRef.length < 3) throw new Error('Falta el número de venta de Odoo');
  const localId = localOf(user, input?.localId);

  // El monto tiene que ser el de un SKU de gift en Odoo. Si Odoo no responde,
  // no se frena la venta: se activa sin SKU registrado.
  let sku = null;
  let products = null;
  try { products = await findGiftCardProducts(); } catch { products = null; }
  if (products) {
    const product = pickGiftProduct(products, amount);
    if (!product) throw new Error(`No hay SKU de gift card en Odoo por ${pesos(amount)}: elegí un monto de la lista`);
    sku = product.sku;
  }

  const cardRef = ref(db, number);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    if (!snap.exists) throw Object.assign(new Error('Esa tarjeta no está en el registro de gift cards'), { status: 404 });
    const card = snap.data();
    const stale = card.state === 'activando' && now().getTime() - toMs(card.activatingAt) > STALE_ACTIVATION_MS;
    if (card.state !== 'disponible' && !stale) {
      if (card.state === 'activa') throw Object.assign(new Error(`Esta tarjeta ya está activada por ${pesos(card.amount)}`), { status: 409 });
      throw Object.assign(new Error(notActiveError(card)), { status: 409 });
    }
    tx.update(cardRef, { state: 'activando', activatingAt: now(), activatingBy: user.name ?? null });
  });

  let coupon;
  try {
    const existing = await findCouponByCode(number);
    if (existing) {
      if (!couponAdoptable(existing, amount)) {
        throw Object.assign(new Error('Ya hay un cupón con este número en Tiendanube y no coincide: avisá a administración'), { status: 409 });
      }
      coupon = existing;
    } else {
      coupon = await createCoupon(couponBody(number, amount));
    }
    if (!coupon?.id) throw new Error('Tiendanube no devolvió el cupón creado');
  } catch (err) {
    await cardRef.update({ state: 'disponible', activatingAt: null, activatingBy: null });
    if (err.status) throw err;
    throw Object.assign(new Error(`No se pudo crear el cupón en Tiendanube: ${err.message}`), { status: 502 });
  }

  const patch = {
    state: 'activa', amount, sku, email, odooRef, couponId: coupon.id,
    activatedAt: now(), activatedBy: user.name ?? null, activatedLocalId: localId,
    activatingAt: null, activatingBy: null, warning: null,
  };
  await cardRef.update(patch);
  return publicCard(number, { ...(await readCard(db, number)) });
}

export async function redeemCard(rawNumber, input, user, deps = {}) {
  const { db, findCouponByCode, setCouponValid, now } = { ...defaultDeps(), ...deps };
  const number = cardNumberOf(rawNumber);
  const usedRef = cleanText(input?.usedRef, 40);
  if (usedRef.length < 3) throw new Error('Falta el número de venta de Odoo del canje');
  const localId = localOf(user, input?.localId);

  let card = await readCard(db, number);
  if (card.state !== 'activa') throw Object.assign(new Error(notActiveError(card)), { status: 409 });

  // Antes de canjear, confirmar con Tiendanube que no se usó en la web.
  const coupon = await findCouponByCode(number);
  if (!coupon) throw Object.assign(new Error('No se encontró el cupón en Tiendanube: avisá a administración'), { status: 409 });
  card = await applyCoupon(db, number, card, coupon, now());
  if (card.state !== 'activa') throw Object.assign(new Error(notActiveError(card)), { status: 409 });

  const cardRef = ref(db, number);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    const cur = snap.data();
    if (cur.state !== 'activa') throw Object.assign(new Error(notActiveError(cur)), { status: 409 });
    tx.update(cardRef, {
      state: 'usada', usedChannel: 'local', usedAt: now(), usedBy: user.name ?? null, usedLocalId: localId, usedRef, warning: null,
    });
  });

  try {
    await setCouponValid(coupon.id, false);
  } catch (err) {
    await cardRef.update({ state: 'activa', usedChannel: null, usedAt: null, usedBy: null, usedLocalId: null, usedRef: null });
    throw Object.assign(new Error(`No se pudo desactivar el cupón en Tiendanube, la tarjeta sigue activa: ${err.message}`), { status: 502 });
  }
  return publicCard(number, await readCard(db, number));
}

// Admin: corregir monto o mail de una tarjeta activa (el monto también en Tiendanube).
export async function updateCard(rawNumber, input, user, deps = {}) {
  const { db, findCouponByCode, updateCoupon, findGiftCardProducts, now } = { ...defaultDeps(), ...deps };
  const number = cardNumberOf(rawNumber);
  let card = await readCard(db, number);
  if (card.state !== 'activa') throw Object.assign(new Error('Solo se puede corregir una tarjeta activa'), { status: 409 });
  const patch = {};
  if (input?.email !== undefined) patch.email = parseEmail(input.email);
  if (input?.odooRef !== undefined) {
    patch.odooRef = cleanText(input.odooRef, 40);
    if (patch.odooRef.length < 3) throw new Error('Falta el número de venta de Odoo');
  }
  if (input?.amount !== undefined) {
    const amount = parseAmount(input.amount);
    if (amount !== card.amount) {
      const product = pickGiftProduct(await findGiftCardProducts(), amount);
      if (!product) throw new Error(`No hay SKU de gift card en Odoo por ${pesos(amount)}`);
      patch.sku = product.sku;
      const coupon = await findCouponByCode(number);
      card = await applyCoupon(db, number, card, coupon, now());
      if (card.state !== 'activa') throw Object.assign(new Error(notActiveError(card)), { status: 409 });
      if (!coupon) throw Object.assign(new Error('No se encontró el cupón en Tiendanube'), { status: 409 });
      await updateCoupon(coupon.id, { value: amount.toFixed(2) });
      patch.amount = amount;
    }
  }
  if (!Object.keys(patch).length) return publicCard(number, card);
  await ref(db, number).update({ ...patch, editedAt: now(), editedBy: user.name ?? null });
  return publicCard(number, await readCard(db, number));
}

// Tarjetas vendidas (activas y usadas), con las activas al día contra Tiendanube.
export async function listCards({ state, q } = {}, deps = {}) {
  const { db, findCouponsByQuery, now } = { ...defaultDeps(), ...deps };
  const snap = await db.collection(REGISTRY_COLLECTION).where('state', 'in', SOLD_STATES).get();
  let cards = snap.docs.map((d) => ({ number: d.id, data: d.data() }));

  let syncError = null;
  const active = cards.filter((c) => c.data.state === 'activa');
  if (active.length) {
    try {
      const coupons = new Map();
      for (const prefix of couponPrefixes(active.map((c) => c.number))) {
        for (const c of await findCouponsByQuery(prefix)) coupons.set(String(c.code), c);
      }
      const at = now();
      for (const c of active) c.data = await applyCoupon(db, c.number, c.data, coupons.get(c.number) ?? null, at);
    } catch (err) {
      syncError = `No se pudo consultar Tiendanube: ${err.message}`;
    }
  }

  const counts = { activa: 0, usada: 0 };
  for (const c of cards) if (counts[c.data.state] !== undefined) counts[c.data.state] += 1;
  const total = (k) => cards.filter((c) => c.data.state === k).reduce((s, c) => s + Number(c.data.amount || 0), 0);
  const amounts = { activa: total('activa'), usada: total('usada') };

  if (state) cards = cards.filter((c) => c.data.state === state);
  const needle = String(q ?? '').trim().toLowerCase();
  if (needle) {
    const digits = needle.replace(/\D+/g, '');
    cards = cards.filter((c) => (digits && c.number.includes(digits)) || String(c.data.email ?? '').includes(needle));
  }
  cards.sort((a, b) => Math.max(toMs(b.data.usedAt), toMs(b.data.activatedAt)) - Math.max(toMs(a.data.usedAt), toMs(a.data.activatedAt)));
  return { cards: cards.map((c) => publicCard(c.number, c.data)), counts, amounts, syncError };
}

// Carga el padrón: crea las tarjetas que no existen, no toca las que ya están.
export async function importRegistry(rows, deps = {}) {
  const { db, now } = { ...defaultDeps(), ...deps };
  let created = 0;
  let skipped = 0;
  for (const { number, batch } of rows) {
    const r = ref(db, number);
    const snap = await r.get();
    if (snap.exists) { skipped += 1; continue; }
    await r.set({ state: 'disponible', batch: batch ?? null, importedAt: now() });
    created += 1;
  }
  return { created, skipped };
}
