// Modelo de línea del POS: de dónde sale (origen) y cómo se entrega. Todo
// puro; la E/S vive en posOrders / posStock / posOdoo.
import { ORIGINS } from './posConfig.mjs';
import { listPriceOf, round2 } from './posPricing.mjs';
export { isConfirming, shouldAutoRetry, CONFIRMING_MESSAGE, CONFIRM_CLAIM_MS } from './feriaLines.mjs';

export const DELIVERIES = ['ahora', 'retira_local', 'envio', 'retira_rolon', 'retira_otro_local'];
export const DELIVERY_LABELS = {
  ahora: 'Se lo lleva ahora', retira_local: 'Retira otro día en el local', envio: 'Envío a domicilio',
  retira_rolon: 'Retira en Rolón', retira_otro_local: 'Retira en otro local',
};
export const ORIGIN_LABELS = { stock: 'Stock del local', exhibicion: 'Exhibición', rolon: 'Rolón', web: 'Web' };
// Web está dentro de Rolón: se vende como Rolón (mismas entregas, mismo remito).
export const shipsFromRolon = (origin) => origin === 'rolon' || origin === 'web';
// Mientras el pedido está en estos estados la app reserva su stock. Al
// confirmar, la reserva pasa a Odoo (remito reservado) y la de la app se libera.
export const RESERVING_ORDER_STATUSES = new Set(['carrito', 'pendiente', 'error']);

// Artículo varios (ARTVARIOS): producto genérico de Odoo (consumible, sin
// control de stock) para vender algo que no está en el catálogo. La
// descripción y el precio por unidad con IVA los escribe quien vende; el
// precio hace de basePrice y lleva los descuentos de siempre. Sale siempre
// del stock del local y se lo lleva en el acto; no reserva stock ni se
// vuelve a leer del catálogo de Odoo (`custom: true`).
export const VARIOS_SKU = 'ARTVARIOS';
export const VARIOS_DESCRIPTION_MAX = 120;
export const isCustomLine = (line) => line?.custom === true;
export const isVariosInput = (input) => input?.kind === 'varios';

function variosDescription(description) {
  const text = typeof description === 'string' ? description.trim() : '';
  if (!text) throw new Error('Artículo varios: Escribí qué es');
  if (text.length > VARIOS_DESCRIPTION_MAX) throw new Error(`Artículo varios: la descripción es muy larga (máximo ${VARIOS_DESCRIPTION_MAX} caracteres)`);
  return text;
}

function variosPrice(price) {
  const value = typeof price === 'number' && Number.isFinite(price) ? round2(price) : NaN;
  if (!(value > 0)) throw new Error('Artículo varios: el precio con IVA tiene que ser mayor a 0');
  return value;
}

export function buildVariosLine({ description, price, qty = 1 }, productId, lines, ctx) {
  if (!productId) throw new Error(`El producto ${VARIOS_SKU} (Artículo varios) no está en Odoo`);
  const basePrice = variosPrice(price);
  const line = {
    lineId: nextLineId(lines), productId, sku: VARIOS_SKU, name: variosDescription(description), custom: true, qty,
    fullPrice: basePrice, promoPrice: null, costPrice: null, basePrice,
    origin: 'stock', delivery: 'ahora', pickupLocalId: null, status: 'activo', toManufacture: false,
  };
  const errors = validateLine(line, ctx);
  if (errors.length) throw new Error(errors.join('; '));
  return line;
}

export function validateLine(line, { localId, localeIds }) {
  const errors = [];
  const sku = line.sku ?? 'un producto';
  if (!Number.isInteger(line.qty) || line.qty < 1) errors.push(`${sku}: cantidad inválida`);
  if (!ORIGINS.includes(line.origin)) errors.push(`${sku}: origen inválido`);
  if (!DELIVERIES.includes(line.delivery)) errors.push(`${sku}: forma de entrega inválida`);
  if (errors.length) return errors;
  if (isCustomLine(line)) {
    if (line.origin !== 'stock' || line.delivery !== 'ahora') errors.push(`${sku}: Artículo varios sale del stock del local y se lo lleva ahora`);
    if (line.toManufacture) errors.push(`${sku}: Artículo varios no se puede marcar a fabricar`);
    return errors;
  }
  if (line.delivery === 'ahora' && shipsFromRolon(line.origin)) {
    errors.push(`${sku}: "Se lo lleva ahora" solo sale del local (Stock o Exhibición)`);
  }
  if (line.toManufacture && line.delivery === 'ahora') errors.push(`${sku}: A fabricar no se puede llevar ahora (elegí envío o retiro)`);
  if (line.delivery === 'retira_rolon' && !shipsFromRolon(line.origin)) errors.push(`${sku}: "Retira en Rolón" sale de Rolón`);
  if (line.delivery === 'retira_otro_local') {
    if (!shipsFromRolon(line.origin)) errors.push(`${sku}: "Retira en otro local" sale de Rolón`);
    if (!localeIds.includes(line.pickupLocalId) || line.pickupLocalId === localId) errors.push(`${sku}: elegí en qué otro local retira`);
  }
  return errors;
}

export function nextLineId(lines) {
  const max = lines.reduce((m, l) => Math.max(m, Number(String(l.lineId ?? '').replace('L', '')) || 0), 0);
  return `L${max + 1}`;
}

export const activeLines = (lines) => (lines ?? []).filter((l) => l.status !== 'eliminado');

// Lo que hay que trasladar de web a Rolón antes de crear la venta, por producto.
export function webTransferItems(lines) {
  const byProduct = new Map();
  for (const l of activeLines(lines)) {
    if (l.origin === 'web') byProduct.set(l.productId, (byProduct.get(l.productId) ?? 0) + l.qty);
  }
  return [...byProduct].map(([productId, qty]) => ({ productId, qty }));
}

// Lotes con stock en web por producto, el de más cantidad primero (el
// traslado los va usando en ese orden). Los productos sin lote no van.
export function pickWebLots(quants) {
  const result = new Map();
  for (const q of quants) {
    if (!q.lot_id) continue;
    const productId = q.product_id[0];
    if (!result.has(productId)) result.set(productId, []);
    result.get(productId).push({ lotId: q.lot_id[0], qty: q.quantity });
  }
  for (const lots of result.values()) lots.sort((a, b) => b.qty - a.qty);
  return result;
}

// Vuelve a poner precios a las líneas con la nueva lista (`products`: Map de
// productId → producto del catálogo). Las eliminadas quedan como están.
// Artículo varios conserva el precio escrito a mano con cualquier lista,
// también Directorio (que va al costo): ARTVARIOS no tiene un costo propio
// que sirva y el precio ya lo decidió quien vende.
export function repriceLines(lines, products, pricing) {
  return lines.map((l) => {
    if (l.status === 'eliminado' || isCustomLine(l)) return l;
    const product = products.get(l.productId);
    if (!product) throw new Error(`${l.sku}: no se encontró el precio en Odoo, volvé a intentar`);
    return { ...l, ...priceFields(product, pricing) };
  });
}

// Precios de la línea según la lista del pedido (`pricing`: { priceList,
// decoradoraDiscountPct }). basePrice es lo que se cobra por unidad, con IVA.
export function priceFields(product, pricing = {}) {
  return {
    fullPrice: product.fullPrice, promoPrice: product.promoPrice, costPrice: product.costPrice ?? null,
    basePrice: listPriceOf(product, pricing.priceList, pricing),
  };
}

export function buildLine(product, { qty = 1, origin = 'stock', delivery = 'ahora', pickupLocalId = null, toManufacture = false }, lines, ctx, pricing = {}) {
  if (String(product.sku ?? '').toUpperCase() === VARIOS_SKU) throw new Error('Para vender un Artículo varios usá el botón "Artículo varios"');
  const line = {
    lineId: nextLineId(lines), productId: product.productId, sku: product.sku, name: product.name, qty,
    ...priceFields(product, pricing),
    origin, delivery, pickupLocalId: delivery === 'retira_otro_local' ? pickupLocalId : null, status: 'activo',
    // A fabricar: se entrega a 30 días; va en la nota de Odoo y en los tickets.
    toManufacture: toManufacture === true,
  };
  const errors = validateLine(line, ctx);
  if (errors.length) throw new Error(errors.join('; '));
  return line;
}

export function editLine(line, changes, ctx) {
  if (line.status === 'entregado') throw new Error(`${line.sku} ya se entregó: no se puede cambiar`);
  if (line.status === 'eliminado') throw new Error(`${line.sku} está eliminada`);
  const next = { ...line };
  for (const field of ['qty', 'origin', 'delivery', 'pickupLocalId']) {
    if (changes[field] !== undefined) next[field] = changes[field];
  }
  if (changes.toManufacture !== undefined) next.toManufacture = changes.toManufacture === true;
  // Solo Artículo varios acepta descripción y precio de quien vende.
  if (isCustomLine(line)) {
    if (changes.description !== undefined) next.name = variosDescription(changes.description);
    if (changes.price !== undefined) {
      next.basePrice = variosPrice(changes.price);
      next.fullPrice = next.basePrice;
    }
  }
  if (next.delivery !== 'retira_otro_local') next.pickupLocalId = null;
  const errors = validateLine(next, ctx);
  if (errors.length) throw new Error(errors.join('; '));
  return next;
}

export function needsShipping(lines) {
  return activeLines(lines).some((l) => l.delivery === 'envio');
}

const SHIPPING_REQUIRED = { street: 'la calle', number: 'el número', city: 'la localidad', zip: 'el código postal', phone: 'el teléfono' };

export function validateShipping(shipping) {
  const errors = Object.entries(SHIPPING_REQUIRED)
    .filter(([field]) => typeof shipping?.[field] !== 'string' || !shipping[field].trim())
    .map(([, label]) => `Falta ${label} del envío`);
  const amount = shipping?.amount;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) errors.push('Costo de envío inválido');
  const home = shipping?.homeServiceAmount;
  if (home != null && (typeof home !== 'number' || !Number.isFinite(home) || home < 0)) errors.push('Subida al domicilio inválida');
  return errors;
}

export const reservationKey = (productId, locationId) => `${productId}__${locationId}`;

export function parseReservationKey(key) {
  const [productId, locationId] = key.split('__').map(Number);
  return { productId, locationId };
}

function addDeltas(deltas, state, sign, locate) {
  if (!state || !RESERVING_ORDER_STATUSES.has(state.status)) return;
  for (const line of state.lines ?? []) {
    if (line.status !== 'activo' || isCustomLine(line)) continue;
    const key = reservationKey(line.productId, locate(line.origin));
    deltas.set(key, (deltas.get(key) ?? 0) + sign * line.qty);
  }
}

export function reservationDeltas(before, after, locate) {
  const deltas = new Map();
  addDeltas(deltas, before, -1, locate);
  addDeltas(deltas, after, +1, locate);
  for (const [key, value] of deltas) if (value === 0) deltas.delete(key);
  return deltas;
}

export const formatOrderNumber = (localId, n) => `${localId}-${String(n).padStart(4, '0')}`;
