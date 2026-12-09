import { authenticate, callKw } from './odoo.mjs';

let authenticated = false;

export async function ensureAuth() {
  if (!authenticated) {
    await authenticate();
    authenticated = true;
  }
}

// callKwReadWithRetry reintenta si la sesión expiró, solo para operaciones
// de lectura. Las escrituras (create, action_confirm, etc.) no se reintentan
// automáticamente porque si la primera llamada tuvo éxito pero la respuesta
// se perdió a una desconexión de red, un reintento crearría duplicados.
// El panel Caja ya tiene un botón "Reintentar" manual para pedidos en estado
// 'error', así que es seguro fallar directo en el primer intento.
export async function callKwReadWithRetry(model, method, args = [], kwargs = {}) {
  await ensureAuth();
  try {
    return await callKw(model, method, args, kwargs);
  } catch (err) {
    authenticated = false;
    await ensureAuth();
    return callKw(model, method, args, kwargs);
  }
}

export async function searchProducts(query) {
  const results = await callKwReadWithRetry('product.product', 'search_read', [
    ['|', ['default_code', 'ilike', query], ['name', 'ilike', query]],
  ], { fields: ['id', 'name', 'default_code', 'lst_price'], limit: 20 });
  return results.map(p => ({
    id: p.id, name: p.name, sku: p.default_code ?? '', price: p.lst_price,
  }));
}

export async function getPricelists() {
  const results = await callKwReadWithRetry('product.pricelist', 'search_read', [[]], {
    fields: ['id', 'name'],
  });
  return results.map(p => ({ id: p.id, name: p.name }));
}

export async function findSalesTeamId(teamName) {
  if (!teamName) return null;
  const results = await callKwReadWithRetry('crm.team', 'search_read', [
    [['name', '=', teamName]],
  ], { fields: ['id'], limit: 1 });
  return results[0]?.id ?? null;
}

// Busca por CUIT/DNI (campo "vat" en Odoo) y crea el partner si no existe.
// No se cargan campos de responsabilidad fiscal AR (l10n_ar_*) porque
// dependen de qué localización tenga instalada este Odoo — confirmar
// contra la instancia real antes de necesitar Factura A (ver spec).
// CUIT/CUIL válido: 11 dígitos con dígito verificador correcto (Odoo AR
// rechaza uno mal escrito y la venta no se crearía).
export function isValidCuit(digits) {
  if (!/^\d{11}$/.test(digits)) return false;
  const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const sum = weights.reduce((s, w, i) => s + w * Number(digits[i]), 0);
  const mod = 11 - (sum % 11);
  const check = mod === 11 ? 0 : mod === 10 ? 9 : mod;
  return check === Number(digits[10]);
}

// Tipo de documento para Odoo: 7-8 dígitos → DNI; 11 con CUIT válido →
// CUIT. Otro formato: null (Odoo lo deja como VAT, como antes).
export function docIdentityType(docNumber) {
  const digits = String(docNumber ?? '').replace(/\D/g, '');
  if (/^\d{7,8}$/.test(digits)) return 'dni';
  if (isValidCuit(digits)) return 'cuit';
  return null;
}

// `idTypes`: ids de Odoo { dni, cuit, consumidorFinal } (ver
// findIdentificationTypeIds). Con DNI el cliente es Consumidor Final.
export function buildNewPartnerVals({ name, docNumber, phone, email }, idTypes = {}) {
  const vals = { name };
  if (docNumber) vals.vat = docNumber;
  const type = docIdentityType(docNumber);
  if (type && idTypes[type]) vals.l10n_latam_identification_type_id = idTypes[type];
  if (type === 'dni' && idTypes.consumidorFinal) vals.l10n_ar_afip_responsibility_type_id = idTypes.consumidorFinal;
  // Todos los clientes de la feria con provincia Buenos Aires.
  if (idTypes.state) vals.state_id = idTypes.state;
  if (idTypes.country) vals.country_id = idTypes.country;
  if (phone) vals.phone = phone;
  if (email) vals.email = email;
  return vals;
}

// Al cliente que ya existe en Odoo solo se le completa el teléfono si no
// tenía: no se pisa un dato que otra área ya cargó.
export function partnerPhoneUpdate(existingPhone, phone) {
  return !existingPhone && phone ? { phone } : null;
}

// El email sí se pisa si el vendedor lo cambió: Odoo manda la factura al
// email del cliente, y el vendedor lo acaba de confirmar con él.
export function existingPartnerUpdate(existing, { phone, email }) {
  const update = { ...partnerPhoneUpdate(existing.phone, phone) };
  if (email && email.toLowerCase() !== (existing.email || '').toLowerCase()) update.email = email;
  return Object.keys(update).length ? update : null;
}

// Cliente que ya existe: si no tiene tipo de documento (o quedó "VAT") o le
// falta la responsabilidad AFIP, se completan; sin responsabilidad Odoo no
// puede elegir Factura B y la venta queda sin facturar. Puro.
export function partnerIdentityUpdate(existing, docNumber, idTypes = {}) {
  const update = {};
  // Sin provincia: Buenos Aires (y Argentina si tampoco tiene país).
  if (idTypes.state && !existing.state_id) {
    update.state_id = idTypes.state;
    if (idTypes.country && !existing.country_id) update.country_id = idTypes.country;
  }
  const type = docIdentityType(docNumber);
  if (!type) return update;
  const currentType = existing.l10n_latam_identification_type_id;
  if (idTypes[type] && (!currentType || currentType[1] === 'VAT')) update.l10n_latam_identification_type_id = idTypes[type];
  if (type === 'dni' && idTypes.consumidorFinal && !existing.l10n_ar_afip_responsibility_type_id) {
    update.l10n_ar_afip_responsibility_type_id = idTypes.consumidorFinal;
  }
  return update;
}

export async function findOrCreatePartner({ name, docNumber, phone, email }) {
  if (docNumber) {
    const existing = await callKwReadWithRetry('res.partner', 'search_read', [
      [['vat', '=', docNumber]],
    ], { fields: ['id', 'phone', 'email', 'l10n_latam_identification_type_id', 'l10n_ar_afip_responsibility_type_id', 'state_id', 'country_id'], limit: 1 });
    if (existing[0]) {
      const merged = {
        ...existingPartnerUpdate(existing[0], { phone, email }),
        ...partnerIdentityUpdate(existing[0], docNumber, await findIdentificationTypeIds()),
      };
      const update = Object.keys(merged).length ? merged : null;
      if (update) {
        await ensureAuth();
        await callKw('res.partner', 'write', [[existing[0].id], update]);
      }
      return existing[0].id;
    }
  }
  const idTypes = await findIdentificationTypeIds();
  await ensureAuth();
  const [id] = await callKw('res.partner', 'create', [[buildNewPartnerVals({ name, docNumber, phone, email }, idTypes)]]);
  return id;
}

// Ids de los tipos de documento DNI/CUIT (Argentina) y de la
// responsabilidad "Consumidor Final". Se buscan una vez por proceso; si no
// se encuentran, el cliente se crea como antes (sin tipo).
let idTypesCache = null;
export async function findIdentificationTypeIds() {
  if (idTypesCache) return idTypesCache;
  try {
    const types = await callKwReadWithRetry('l10n_latam.identification.type', 'search_read', [
      [['name', 'in', ['DNI', 'CUIT']], ['country_id.code', '=', 'AR']],
    ], { fields: ['id', 'name'] });
    const [cf] = await callKwReadWithRetry('l10n_ar.afip.responsibility.type', 'search_read', [
      [['name', '=', 'Consumidor Final']],
    ], { fields: ['id'], limit: 1 });
    // Provincia Buenos Aires (código B; la C es Ciudad Autónoma).
    const [state] = await callKwReadWithRetry('res.country.state', 'search_read', [
      [['country_id.code', '=', 'AR'], ['code', '=', 'B']],
    ], { fields: ['id', 'country_id'], limit: 1 });
    idTypesCache = {
      dni: types.find((t) => t.name === 'DNI')?.id ?? null,
      cuit: types.find((t) => t.name === 'CUIT')?.id ?? null,
      consumidorFinal: cf?.id ?? null,
      state: state?.id ?? null,
      country: state?.country_id?.[0] ?? null,
    };
    return idTypesCache;
  } catch (err) {
    console.error('[feriaOdoo] tipos de documento no disponibles:', err.message);
    return {};
  }
}

export function buildSaleOrderPayload({ partnerId, pricelistId, teamId, paymentMethodId, warehouseId, partnerShippingId, clientOrderRef, lines, note }) {
  const payload = {
    partner_id: partnerId,
    pricelist_id: pricelistId,
    // Línea de nota (display_type 'line_note'): solo texto, sin producto ni precio.
    order_line: lines.map(l => (l.displayType ? [0, 0, { display_type: l.displayType, name: l.name }] : [0, 0, {
      product_id: l.productId,
      product_uom_qty: l.qty,
      price_unit: l.unitPrice,
      discount: l.discountPct,
      ...(l.name ? { name: l.name } : {}),
      // Venta interna: sin impuestos (el precio ya trae el IVA).
      ...(Array.isArray(l.taxIds) ? { tax_id: [[6, 0, l.taxIds]] } : {}),
    }])),
  };
  if (teamId) payload.team_id = teamId;
  // payment_method_ids es un many2one (a pesar del sufijo _ids) a
  // payment.method: el campo "Medio de pago" del pedido en este Odoo.
  if (paymentMethodId) payload.payment_method_ids = paymentMethodId;
  // Almacén Feria: el remito sale de ahí (y de sus ubicaciones exhibición /
  // Rolón), no del almacén por defecto.
  if (warehouseId) payload.warehouse_id = warehouseId;
  if (partnerShippingId) payload.partner_shipping_id = partnerShippingId;
  // Número interno de la app (F-0012) en "Referencia del cliente": se ve en
  // el pedido, se busca en la lista de ventas y Odoo lo copia a la factura.
  if (clientOrderRef) payload.client_order_ref = clientOrderRef;
  if (note) payload.note = note;
  return payload;
}

export async function findPaymentMethodId(name) {
  if (!name) return null;
  const results = await callKwReadWithRetry('payment.method', 'search_read', [
    [['name', '=', name]],
  ], { fields: ['id'], limit: 1 });
  return results[0]?.id ?? null;
}

export function buildShippingPartnerVals(parentId, customerName, shipping) {
  return {
    parent_id: parentId,
    type: 'delivery',
    name: customerName,
    street: `${shipping.street} ${shipping.number}`.trim(),
    street2: shipping.floor || false,
    city: shipping.city,
    zip: shipping.zip,
    phone: shipping.phone,
    comment: shipping.notes || false,
  };
}

// Dirección de entrega como contacto hijo del cliente: así el pedido lleva
// su propia dirección sin pisar la dirección principal del cliente en Odoo.
export async function createShippingPartner(parentId, customerName, shipping) {
  await ensureAuth();
  const [id] = await callKw('res.partner', 'create', [[buildShippingPartnerVals(parentId, customerName, shipping)]]);
  return id;
}

// Producto de envío de la feria (ENV002EX): precio fijo, sin descuento por
// medio de pago (ver buildOdooLines).
export const shippingProductSku = () => process.env.ODOO_FERIA_SHIPPING_PRODUCT_SKU || 'ENV002EX';

export function findShippingProductId() {
  return findProductIdBySku(shippingProductSku());
}

// Número del pedido en Odoo (S0xxxx): se muestra al lado del interno.
export async function readOrderName(orderId) {
  const [order] = await callKwReadWithRetry('sale.order', 'read', [[orderId]], { fields: ['name'] });
  return order?.name ?? null;
}

// Ids de sale.order.line en el orden en que se crearon (Odoo los devuelve
// ordenados por secuencia e id, que es el orden de creación).
export async function readOrderLineIds(orderId) {
  const [order] = await callKwReadWithRetry('sale.order', 'read', [[orderId]], { fields: ['order_line'] });
  return order?.order_line ?? [];
}

export async function createSaleOrder(vals) {
  await ensureAuth();
  const [id] = await callKw('sale.order', 'create', [[vals]]);
  return id;
}

export async function confirmSaleOrder(orderId) {
  await ensureAuth();
  await callKw('sale.order', 'action_confirm', [[orderId]]);
}

// Método estándar de Odoo 14+ para facturar un pedido confirmado. Si esta
// instancia usa una automatización propia para Tienda Nube (a confirmar
// durante la implementación — ver spec), puede hacer falta ajustar este
// método al que esa automatización realmente llama.
// Facturación: el mismo asistente "Crear factura" que se usa a mano en
// Odoo (sale.order._create_invoices es privado y no se llama por RPC).
export function invoiceWizardContext(orderId) {
  return { active_model: 'sale.order', active_ids: [orderId], active_id: orderId };
}

// Qué falta para que el pedido quede facturado, según sus facturas en Odoo.
// Una validada gana siempre: nunca se emite una segunda factura.
export function planInvoiceStep(invoices) {
  const posted = invoices.find((i) => i.state === 'posted');
  if (posted) return { action: 'done', invoice: posted };
  const draft = invoices.find((i) => i.state === 'draft');
  if (draft) return { action: 'post', invoiceId: draft.id };
  return { action: 'create' };
}

const INVOICE_FIELDS = ['id', 'name', 'state', 'journal_id', 'l10n_ar_afip_auth_code'];

export async function findOrderInvoices(orderId) {
  const [order] = await callKwReadWithRetry('sale.order', 'read', [[orderId]], { fields: ['invoice_ids'] });
  if (!order?.invoice_ids?.length) return [];
  const moves = await callKwReadWithRetry('account.move', 'read', [order.invoice_ids], { fields: [...INVOICE_FIELDS, 'move_type'] });
  return moves.filter((m) => m.move_type === 'out_invoice');
}

export async function createInvoiceFromOrder(orderId) {
  await ensureAuth();
  const context = invoiceWizardContext(orderId);
  const [wizardId] = await callKw('sale.advance.payment.inv', 'create', [[{
    advance_payment_method: 'delivered', sale_order_ids: [[6, 0, [orderId]]],
  }]], { context });
  await callKw('sale.advance.payment.inv', 'create_invoices', [[wizardId]], { context });
}

// Valida la factura en el diario de la feria. Con factura electrónica, Odoo
// pide el CAE a AFIP en el mismo paso: si AFIP rechaza, tira error y la
// factura queda en borrador para reintentar.
export async function postInvoice(invoiceId, journalId) {
  await ensureAuth();
  const [move] = await callKw('account.move', 'read', [[invoiceId]], { fields: ['journal_id', 'state'] });
  if (move.state === 'draft' && move.journal_id?.[0] !== journalId) {
    await callKw('account.move', 'write', [[invoiceId], { journal_id: journalId }]);
  }
  // Un borrador creado cuando el cliente no tenía responsabilidad AFIP quedó
  // sin tipo de documento ("El diario requiere un tipo de documento"): se
  // toma el primero que Odoo ofrece ahora (Factura B para consumidor final).
  const [doc] = await callKw('account.move', 'read', [[invoiceId]], {
    fields: ['state', 'l10n_latam_document_type_id', 'l10n_latam_available_document_type_ids'],
  });
  if (doc.state === 'draft' && !doc.l10n_latam_document_type_id && doc.l10n_latam_available_document_type_ids?.length) {
    await callKw('account.move', 'write', [[invoiceId], { l10n_latam_document_type_id: doc.l10n_latam_available_document_type_ids[0] }]);
  }
  await callKw('account.move', 'action_post', [[invoiceId]]);
  const [posted] = await callKw('account.move', 'read', [[invoiceId]], { fields: INVOICE_FIELDS });
  return posted;
}

// Busca un partner existente por CUIT/DNI para autocompletar datos en el
// panel Vendedor. A diferencia de findOrCreatePartner, esta función NO crea
// nada — devuelve null si no existe, para que el panel deje los campos
// vacíos y el vendedor los cargue a mano (mínimo: nombre + DNI).
export async function findPartnerByDoc(docNumber) {
  if (!docNumber) return null;
  const results = await callKwReadWithRetry('res.partner', 'search_read', [
    [['vat', '=', docNumber]],
  ], { fields: ['id', 'name', 'vat', 'email', 'phone', 'street', 'city'], limit: 1 });
  return results[0] ?? null;
}

export async function findPricelistId(name) {
  if (!name) return null;
  const results = await callKwReadWithRetry('product.pricelist', 'search_read', [
    [['name', '=', name]],
  ], { fields: ['id'], limit: 1 });
  return results[0]?.id ?? null;
}

// Resuelve el product_id real de Odoo por SKU (default_code) recién al
// confirmar la venta — la búsqueda que hace el vendedor ya no pega contra
// Odoo (ver feriaProducts.mjs), así que este es el único punto del flujo
// que necesita el id real para poder armar el sale.order.
//
// Se usa '=ilike' y no '=': los SKU en Firestore quedan siempre en
// mayúsculas (import y lookup los normalizan), pero los default_code de
// Odoo pueden estar en mayúsculas/minúsculas mezcladas. Con '=' un
// producto real no se encontraría justo al confirmar, en la caja, con el
// cliente ya habiendo pagado. '=ilike' es igualdad exacta sin distinguir
// mayúsculas (no agrega comodines por su cuenta).
export async function findProductIdBySku(sku) {
  const results = await callKwReadWithRetry('product.product', 'search_read', [
    [['default_code', '=ilike', sku]],
  ], { fields: ['id'], limit: 1 });
  return results[0]?.id ?? null;
}

export { getDb } from './firestore.mjs';

// Cuáles de estos sale.order quedaron cancelados en Odoo.
export async function findCancelledOrderIds(orderIds) {
  if (!orderIds.length) return [];
  const results = await callKwReadWithRetry('sale.order', 'search_read', [
    [['id', 'in', orderIds], ['state', '=', 'cancel']],
  ], { fields: ['id'] });
  return results.map((r) => r.id);
}

// Cancela el pedido en Odoo (y sus remitos no hechos). disable_cancel_warning
// evita el asistente de "¿seguro?" que la API no puede contestar.
export async function cancelSaleOrder(orderId) {
  await ensureAuth();
  const result = await callKw('sale.order', 'action_cancel', [[orderId]], {
    context: { lang: 'es_AR', disable_cancel_warning: true },
  });
  if (result !== true && result?.res_model) {
    throw new Error(`Odoo pidió confirmación manual (${result.res_model}) para cancelar el pedido`);
  }
}

// ¿Salió algo de este pedido? (movimientos de entrega ya hechos en Odoo).
export async function hasDeliveredMoves(orderId) {
  const count = await callKwReadWithRetry('stock.move', 'search_count', [
    [['sale_line_id.order_id', '=', orderId], ['state', '=', 'done']],
  ]);
  return count > 0;
}
