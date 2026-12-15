// Costo de cada producto en Odoo (standard_price, sin IVA), por SKU.
// - getNetCostBySku: sin IVA, para comparar con las ventas del reporte (todo
//   sin IVA, desde Firestore).
// - getCostBySku: con IVA, para comparar con precios de Tienda Nube (que
//   incluyen IVA), como hace el recorrido de un pedido en Ventas.
import { callKwReadWithRetry } from './feriaOdoo.mjs';
import { withIva } from './posPricing.mjs';

const CACHE_MS = 6 * 3600 * 1000;
let cache = null;

export function costMapFromProducts(products, { iva = true } = {}) {
  const out = new Map();
  for (const p of products) {
    const sku = (p.default_code || '').trim();
    if (!sku || !(p.standard_price > 0)) continue;
    // Si el SKU se repite (variantes archivadas), gana el costo más alto: no inflar el margen.
    const cost = iva ? withIva(p.standard_price) : p.standard_price;
    out.set(sku, Math.max(out.get(sku) ?? 0, cost));
  }
  return out;
}

function getProducts() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.promise;
  const promise = callKwReadWithRetry('product.product', 'search_read', [[['default_code', '!=', false]]], {
    fields: ['default_code', 'standard_price'],
    context: { active_test: false },
  });
  cache = { at: Date.now(), promise };
  promise.catch(() => { cache = null; });
  return promise;
}

export function getCostBySku() {
  return getProducts().then((products) => costMapFromProducts(products));
}

export function getNetCostBySku() {
  return getProducts().then((products) => costMapFromProducts(products, { iva: false }));
}
