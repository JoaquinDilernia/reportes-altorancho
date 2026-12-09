// posGiftStock.mjs — la línea de gift card (SKU GFT en −1) hace que la gift
// vuelva al stock del local, como en el POS de Odoo. Odoo arma dos traslados:
// Clientes → Salida (devolución) y Salida → Stock. Se validan en ese orden.
import { defaultOdoo } from './posOdoo.mjs';
import { validatePicking } from './posReturnsOdoo.mjs';

const CUSTOMERS = 5;
const m2oId = (v) => (Array.isArray(v) ? v[0] : v || null);

export async function receiveGiftStock(odooOrderId, productIds, odoo = defaultOdoo) {
  if (!productIds.length) return [];
  const [so] = await odoo.read('sale.order', 'read', [[odooOrderId]], { fields: ['procurement_group_id'] });
  const groupId = m2oId(so?.procurement_group_id);
  if (!groupId) return [];
  const moves = await odoo.read('stock.move', 'search_read', [[
    ['group_id', '=', groupId], ['product_id', 'in', productIds], ['state', 'not in', ['done', 'cancel']],
  ]], { fields: ['id', 'picking_id', 'location_id'] });
  const ordered = [...moves].sort((a, b) => (m2oId(a.location_id) === CUSTOMERS ? 0 : 1) - (m2oId(b.location_id) === CUSTOMERS ? 0 : 1));
  const pickingIds = [...new Set(ordered.map((m) => m2oId(m.picking_id)).filter(Boolean))];
  const done = [];
  for (const pickingId of pickingIds) {
    // Solo traslados que tienen únicamente gift cards: validatePicking completa todas sus líneas.
    const all = await odoo.read('stock.move', 'search_read', [[['picking_id', '=', pickingId], ['state', '!=', 'cancel']]], { fields: ['product_id'] });
    if (all.some((m) => !productIds.includes(m2oId(m.product_id)))) {
      throw new Error(`El traslado ${pickingId} mezcla la gift card con otros productos: validalo en Odoo`);
    }
    done.push(await validatePicking(pickingId, new Map(), odoo));
  }
  return done;
}
