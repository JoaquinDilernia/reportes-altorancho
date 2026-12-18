// Pedidos del POS. El vendedor arma un carrito (ya numerado y reservando
// stock) y lo manda a caja; caja lo completa (pago, descuento, factura) y lo
// confirma. Queries de un solo campo: queueKey (local+estado) y monthKey
// (local+mes), sin índices compuestos.
// Una venta con líneas de varios depósitos de origen se parte en un pedido de
// Odoo por origen (local / Rolón): `odooOrders` lista todos.
import { getDb } from './firestore.mjs';
import {
  getLocale, getLocales, getSettings, getPaymentMethodsById, originLocationId, localeIdsOf, resolveOdooPaymentName,
  returnDestinationsOf, isInternalJournal, isUsdMethod, TRANSFER_METHOD_ID,
} from './posConfig.mjs';
import { fxDateOf, settleUsdPayments } from './posFx.mjs';
import { httpError } from './posHttp.mjs';
import {
  computeTotals, computeExchangeTotals, collectOf, round2, assertPriceList, isDirectorio, priceListTagError,
} from './posPricing.mjs';
import {
  buildReturnLine, editReturnLine, validateReturnLine, returnTotal, orderKind, validateRefund, hasLateReturn,
  DEFAULT_RETURN_WINDOW_DAYS,
} from './posReturns.mjs';
import { consumeCreditsInTx, restoreCreditsInTx, createCreditInTx, buildCredit } from './posCredits.mjs';
import { resolveExtraDiscount, listActivePromotions } from './posPromotions.mjs';
import { getCatalogProducts, fetchFreeStock, stockLocationIds } from './posCatalog.mjs';
import {
  buildLine, editLine, reservationDeltas, needsShipping, validateShipping, formatOrderNumber, isConfirming,
  CONFIRMING_MESSAGE, activeLines, shipsFromRolon, isCustomLine, isVariosInput, buildVariosLine, repriceLines,
} from './posLines.mjs';
import { readReservations, checkAvailability, writeReservations } from './posStock.mjs';
import { isValidCuit } from './feriaOdoo.mjs';
import { findVariosProductId } from './posOdoo.mjs';
import { giftTotal } from './posGiftCards.mjs';
import {
  mpPaymentsOf, mpLinkIdsOf, planMpConfirm, checkOrderMp, loadUsedMpIds, defaultMpClient, MP_LINKS,
  mpVerifyEnabled, MP_VERIFY_OFF, CONFIRM_MP_BUDGET_MS,
} from './posMpService.mjs';
import { PURCHASE_REFUNDS, refundCaps, validateRefundMethods, planRefunds } from './posRefundPlan.mjs';

export const COLLECTION = 'pos_orders';
const COUNTERS = 'pos_counters';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const CASH_CLOSED_MESSAGE = 'La caja del local está cerrada: abrila en "Caja del día" para confirmar ventas';
const ALREADY_IN_ODOO = 'El pedido ya existe en Odoo: reintentá confirmar o resolvelo en Odoo';

const pesos = (n) => `$ ${n.toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
const toDate = (v) => (v?.toDate ? v.toDate() : new Date(v));

// Mes en hora de Argentina (UTC-3, sin horario de verano).
function argMonth(date) {
  const d = new Date(toDate(date).getTime() - 3 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function orderKeys({ localId, status, createdAt }) {
  return { queueKey: `${localId}_${status}`, monthKey: `${localId}_${argMonth(createdAt)}` };
}

// Líneas activas separadas por depósito de origen: un pedido de Odoo por grupo.
export function orderGroups(lines) {
  const active = activeLines(lines);
  return { local: active.filter((l) => !shipsFromRolon(l.origin)), rolon: active.filter((l) => shipsFromRolon(l.origin)) };
}

export const joinOdooNames = (odooOrders) => (odooOrders ?? []).map((o) => o.odooOrderName).filter(Boolean).join(' + ');

// Responsable inscripto o monotributista con CUIT: Factura A. Ahí la
// provincia es la del domicilio fiscal que da ARCA.
export const isFacturaA = (c) => String(c?.docNumber ?? '').replace(/\D/g, '').length === 11
  && ['responsable_inscripto', 'monotributo'].includes(c?.afipResponsibility);

export function validateCustomer(c, { wantsInvoice }) {
  const errors = [];
  if (!c?.name?.trim()) errors.push('Falta el nombre del cliente');
  const digits = String(c?.docNumber ?? '').replace(/\D/g, '');
  if (!digits) errors.push('Falta el DNI/CUIT del cliente');
  const phone = String(c?.phone ?? '').replace(/\D/g, '');
  if (!phone) errors.push('Falta el teléfono del cliente');
  else if (phone.length < 8) errors.push('Teléfono inválido: tiene que tener al menos 8 números');
  const email = c?.email?.trim() ?? '';
  if (!email) errors.push('Falta el email del cliente');
  else if (!EMAIL_PATTERN.test(email)) errors.push('Email inválido');
  if (wantsInvoice && digits.length === 11) {
    if (!isValidCuit(digits)) errors.push('El CUIT no es válido');
    else if (!c.afipResponsibility) errors.push('Para facturar a un CUIT falta la condición de IVA (buscalo en ARCA)');
  }
  if (!c?.stateId) errors.push('Falta la provincia del cliente');
  else if (wantsInvoice && isFacturaA(c) && c.arcaStateId && Number(c.stateId) !== Number(c.arcaStateId)) {
    errors.push('Para Factura A la provincia tiene que ser la de ARCA');
  }
  return errors;
}

export function validatePayments(payments, methodsById) {
  if (!Array.isArray(payments) || !payments.length) throw new Error('Cargá al menos un medio de pago');
  const seen = new Set();
  return payments.map(({ methodId, detailId = null, amount = null, operationNumber = null, usd = null, rate = null }) => {
    const method = methodsById.get(methodId);
    if (!method || method.active === false) throw new Error(`Medio de pago inválido: ${methodId}`);
    resolveOdooPaymentName(method, detailId); // tira si falta el detalle (cuotas)
    const key = `${methodId}:${detailId ?? ''}`;
    // Transferencia: puede repetirse (el cliente transfiere en partes).
    if (seen.has(key) && methodId !== TRANSFER_METHOD_ID) throw new Error(`${method.label} está repetido: sumá los montos en uno solo`);
    seen.add(key);
    const op = operationNumberFor(method, operationNumber);
    const withOp = (p) => (op ? { ...p, operationNumber: op } : p);
    // Efectivo USD: la caja carga los dólares y la cotización; los pesos los calcula el servidor al confirmar.
    if (isUsdMethod(method)) return withOp({ methodId, detailId, amount: null, usd: usdAmountOf(usd), rate: usdRateOf(rate) });
    if (payments.length === 1) return withOp({ methodId, detailId, amount: null });
    const n = typeof amount === 'string' && amount.trim() !== '' ? Number(amount) : amount;
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) throw new Error(`Monto inválido para ${method.label}`);
    return withOp({ methodId, detailId, amount: round2(n) });
  });
}

// Cotización del dólar que carga la caja: pesos por dólar, a centavos. Acepta
// "1665,50" o "1.665,50" (como se escribe en la caja).
const MAX_USD_RATE = 1_000_000;
export function usdRateOf(raw) {
  let n = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    n = s === '' ? null : Number(s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s);
  }
  if (n == null || n === 0) throw new Error('Cargá la cotización del dólar');
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > MAX_USD_RATE) throw new Error('Cotización del dólar inválida');
  return round2(n);
}

// Dólares entregados en Efectivo USD: obligatorios y a centavos.
function usdAmountOf(raw) {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) throw new Error('Monto en dólares inválido para Efectivo USD');
  return round2(n);
}

// N° de operación de Mercado Pago (ticket del posnet o comprobante de la
// transferencia): solo dígitos. El medio dice si se pide (`operation`).
const MAX_OPERATION_DIGITS = 20;
function operationNumberFor(method, raw) {
  if (!method.operation) return null;
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length > MAX_OPERATION_DIGITS) throw new Error(`N° de operación inválido para ${method.label}`);
  return digits;
}

// Al confirmar: el medio que lo pide como obligatorio tiene que tener el n°.
// (Al elegir el medio todavía no está: la caja lo escribe después.)
export function missingOperationError(payments, methodsById) {
  const missing = (payments ?? []).find((p) => methodsById.get(p.methodId)?.operation === 'required' && !p.operationNumber);
  return missing ? `Falta el n° de operación de ${methodsById.get(missing.methodId).label}` : null;
}

export function assertPaymentsMatchTotal(payments, total) {
  if (payments.length < 2) return;
  const paid = round2(payments.reduce((sum, p) => sum + p.amount, 0));
  if (Math.abs(paid - total) >= 0.01) {
    throw new Error(`Los pagos suman ${pesos(paid)} y el total es ${pesos(total)}: corregí los montos del pago dividido`);
  }
}

// Directorio: sin medio de pago ni descuentos, y no se cobra (collect 0).
// Con lista Decoradora no corren las promos automáticas: el % ya está en el precio.
export function priceOrder(order, { methodsById, promotions, now }) {
  const directorio = isDirectorio(order);
  const payments = directorio ? [] : order.payments ?? [];
  const ctx = {
    paymentMethodIds: payments.map((p) => p.methodId),
    customerTagIds: order.customer?.tagIds ?? [],
    now,
  };
  const eligible = (order.priceList ?? 'normal') === 'normal' ? promotions : promotions.filter((p) => p.kind !== 'auto');
  const extraDiscount = directorio ? null : resolveExtraDiscount(eligible, order.discountChoice ?? {}, ctx);
  const args = {
    lines: order.lines, payments, methodsById, extraDiscount,
    shippingAmount: needsShipping(order.lines) ? (order.shipping?.amount ?? 0) : 0,
    homeServiceAmount: needsShipping(order.lines) ? (order.shipping?.homeServiceAmount ?? 0) : 0,
    giftValue: giftTotal(order.giftCards ?? []),
  };
  const totals = order.returnLines?.length
    ? computeExchangeTotals({ ...args, returnValue: returnTotal(order.returnLines) })
    : computeTotals(args);
  return { extraDiscount, totals: directorio ? { ...totals, collect: 0 } : totals };
}

// ---- Ventas en dólares ----
const USD_NO_GIFT_OR_EXCHANGE = 'Una venta en dólares no admite gift card ni cambio';
const NO_RATE_CONFIRM = 'No hay cotización del dólar de hoy: no se puede confirmar una venta en dólares';

export const hasUsdPayment = (payments, methodsById) => (payments ?? []).some((p) => isUsdMethod(methodsById.get(p.methodId)));

function assertUsdSale(order) {
  if (giftTotal(order.giftCards ?? []) > 0 || (order.returnLines ?? []).length) throw new Error(USD_NO_GIFT_OR_EXCHANGE);
}

// Cotización para confirmar el pedido: solo si paga en Efectivo USD. La carga
// la caja en el pago (decisión 18/12/2026; antes se traía sola del blue).
// Pedido ya en Odoo: reusa la guardada (sus precios ya quedaron). Pedido en
// error reintentado con el cobro USD ya fijado con la cotización guardada: también.
export async function orderFx(order, { methodsById, now = Date.now() }) {
  if (order.odooOrderId && order.totals) return order.fx ?? null;
  if (isDirectorio(order) || !hasUsdPayment(order.payments, methodsById)) return null;
  assertUsdSale(order);
  const usdPayment = (order.payments ?? []).find((p) => isUsdMethod(methodsById.get(p.methodId)));
  const settled = order.status === 'error' && order.fx?.rate && usdPayment?.rate === order.fx.rate;
  if (settled) return order.fx;
  let rate;
  try {
    rate = usdRateOf(usdPayment?.rate);
  } catch (err) {
    throw httpError(err.message, 400);
  }
  return { rate, source: 'manual', date: fxDateOf(now) };
}

// Pedido que ya existe en Odoo: los precios quedaron fijos, no se recalculan.
// `fx`: cotización del día (orderFx), obligatoria si se paga en Efectivo USD.
export function claimPricing(order, { methodsById, promotions, now, fx = null }) {
  if (order.odooOrderId && order.totals) {
    return { payments: order.payments, extraDiscount: order.extraDiscount ?? null, totals: order.totals };
  }
  const exchange = Boolean(order.returnLines?.length);
  // Directorio no se cobra en el momento: no lleva medio de pago.
  if (isDirectorio(order)) {
    const { extraDiscount, totals } = priceOrder(order, { methodsById, promotions, now });
    return { payments: [], extraDiscount, totals };
  }
  const usd = hasUsdPayment(order.payments, methodsById);
  if (usd) assertUsdSale(order);
  // Cambio/devolución sin nada para cobrar: no lleva medio de pago.
  if (exchange) {
    const draft = priceOrder({ ...order, payments: [] }, { methodsById, promotions, now });
    if (collectOf(draft.totals) === 0) return { payments: [], extraDiscount: draft.extraDiscount, totals: draft.totals };
  }
  // Gift cards que cubren toda la compra: no lleva medio de pago.
  if (giftTotal(order.giftCards ?? []) > 0) {
    const draft = priceOrder({ ...order, payments: [] }, { methodsById, promotions, now });
    if (collectOf(draft.totals) === 0) return { payments: [], extraDiscount: draft.extraDiscount, totals: draft.totals };
  }
  const payments = validatePayments(order.payments, methodsById);
  const { extraDiscount, totals } = priceOrder({ ...order, payments }, { methodsById, promotions, now });
  if (usd) {
    if (!fx?.rate) throw httpError(NO_RATE_CONFIRM, 503);
    return { payments: settleUsdPayments(payments, { rate: fx.rate, due: collectOf(totals) }), extraDiscount, totals };
  }
  assertPaymentsMatchTotal(payments, collectOf(totals));
  return { payments, extraDiscount, totals };
}

export function returnCtx(locale, settings) {
  return {
    destinationIds: returnDestinationsOf(locale, settings).map((d) => d.id), reasons: settings.returnReasons,
    windowDays: settings.returnWindowDays ?? DEFAULT_RETURN_WINDOW_DAYS,
  };
}

// Comprobante de la venta: 'fiscal' (factura ARCA), 'internal' (factura interna
// en el diario de venta interna del local, precio con IVA y sin impuestos) o
// 'none'. Directorio siempre interna (queda a cobrar). Un cambio sin factura
// también lleva factura interna: ahí se aplica la NC interna de lo que vuelve
// (compensa la cuenta corriente del cliente). Devolución sola: nada.
export function invoiceModeOf(order) {
  if (isDirectorio(order)) return 'internal';
  if (order.wantsInvoice) return 'fiscal';
  return activeLines(order.lines).length ? 'internal' : 'none';
}

// Cambio de una compra con factura: lo nuevo se factura (no puede ir sin
// factura). Sin factura y pagando con tarjeta o transferencia ya lo frena
// noInvoicePaymentError.
export function exchangeInvoiceError(order, wantsInvoice, { locales, settings }) {
  if (wantsInvoice || !activeLines(order.lines).length) return null;
  const fiscal = (order.returnLines ?? []).some((l) => l.invoiceId && !isInternalJournal(l.invoiceJournalId, locales, settings));
  return fiscal ? 'La compra original tiene factura: el cambio se confirma con factura' : null;
}

// Sin factura (venta interna o cambio sin factura) se cobra solo en efectivo.
export const NO_INVOICE_METHODS = ['efectivo', 'efectivo_usd'];
export function noInvoicePaymentError(payments, wantsInvoice) {
  if (wantsInvoice || !(payments ?? []).some((p) => !NO_INVOICE_METHODS.includes(p.methodId))) return null;
  return 'Sin factura se cobra solo en efectivo: cambiá el medio de pago o confirmá con factura';
}

// Decoradora y Directorio: solo ventas (sin lo que vuelve) y para clientes con su etiqueta.
export function priceListErrors(order, settings) {
  const priceList = order.priceList ?? 'normal';
  if (priceList === 'normal') return [];
  const errors = [];
  if ((order.returnLines ?? []).length) errors.push('Los cambios y devoluciones van con lista Normal');
  const tagError = priceListTagError(priceList, order.customer, settings);
  if (tagError) errors.push(tagError);
  return errors;
}

// Gift cards: solo en ventas con factura, sin Directorio ni cambios. `invoiceMode`
// es el que va a usar el reclamo (ya con el override de Directorio).
export function giftCardErrors(order, invoiceMode) {
  if (!giftTotal(order.giftCards ?? [])) return [];
  if (isDirectorio(order)) return ['Las ventas a Directorio no admiten gift card'];
  if ((order.returnLines ?? []).length) return ['Un cambio no admite gift card'];
  if (invoiceMode === 'internal') return ['Con gift card la venta se confirma con factura'];
  return [];
}

// La NC y el saldo son del cliente de la compra original (spec §5.3).
export function assertHolder(order) {
  const doc = String(order.customer?.docNumber ?? '').replace(/\D/g, '');
  const others = (order.returnLines ?? []).filter((l) => l.partnerVat && l.partnerVat !== doc);
  if (others.length && !String(order.holderChangeReason ?? '').trim()) {
    throw new Error('La compra es de otro cliente: escribí el motivo del cambio de titular');
  }
}

// Con saldo ya descontado (reclamo previo que falló) el pago no se toca: la
// asignación guardada se desviaría de lo que se cobra.
export function assertPaymentsEditable(order, patch) {
  if (patch.payments !== undefined && order.creditAllocation?.length) {
    throw new Error('El saldo a favor de este pedido ya se descontó: para cambiar el pago anulá el pedido y armalo de nuevo');
  }
}

// Con el plan de devolución guardado (la confirmación ya empezó) lo que vuelve
// no se toca: los remitos seguirían el plan viejo y la NC las líneas nuevas.
export function assertReturnLinesEditable(order) {
  if (order.returnSteps?.plan) {
    throw new Error('Esta devolución ya empezó a cargarse en Odoo: para cambiar lo que vuelve anulá el pedido y armalo de nuevo');
  }
}

// ¿Hay algún documento de la devolución creado en Odoo? (el plan solo no cuenta)
export function hasReturnDocsInOdoo(returnSteps) {
  return ['pickings', 'transfers', 'creditNotes'].some((k) => Object.keys(returnSteps?.[k] ?? {}).length > 0);
}

export function saldoAmount(payments, totals) {
  const saldo = (payments ?? []).find((p) => p.methodId === 'saldo');
  if (!saldo) return 0;
  return payments.length === 1 || saldo.amount == null ? collectOf(totals) : saldo.amount;
}

// Con saldo ya descontado (reclamo previo que falló) lo que se paga con saldo
// tiene que seguir igual a lo descontado: si el total cambió (precios, promos),
// la asignación guardada ya no corresponde.
export function assertCreditAllocationMatches(creditAllocation, saldo) {
  if (!creditAllocation?.length) return;
  const allocated = round2(creditAllocation.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  if (Math.abs(allocated - round2(saldo)) > 0.01 + 1e-9) {
    throw new Error('El total cambió después de descontar el saldo a favor: anulá el pedido y armalo de nuevo');
  }
}

// Saldo a devolver al anular: lo descontado, esté o no confirmado el pedido
// (confirmado solo se anula una venta común; los cambios se rechazan antes).
export const creditsToRestore = (order) => (order.creditAllocation?.length ? order.creditAllocation : null);

export function assertCustomerShape(c) {
  const ok = c && typeof c === 'object' && !Array.isArray(c)
    && ['docNumber', 'name', 'phone', 'email'].every((k) => typeof c[k] === 'string')
    && ['street', 'city', 'zip'].every((k) => c[k] == null || typeof c[k] === 'string');
  if (!ok) throw new Error('Datos del cliente inválidos');
}

export function assertCartEditable(order, user) {
  if (order.sellerId !== user.id) throw new Error('Este carrito es de otro vendedor');
  if (order.status === 'descartado') throw new Error('Este carrito se vació');
  if (order.status !== 'carrito') throw new Error(`El pedido ${order.number} ya se mandó a caja`);
}

export function assertDraftEditable(order) {
  if (!['pendiente', 'error'].includes(order.status)) throw new Error('La venta ya se confirmó: no se puede cambiar desde acá');
  if (order.odooOrderId) throw new Error(ALREADY_IN_ODOO);
  if (isConfirming(order)) throw new Error(CONFIRMING_MESSAGE);
}

// ---- Firestore ----

const withId = (snap) => ({ id: snap.id, ...snap.data() });
const counterRef = (db, localId) => db.collection(COUNTERS).doc(`orders_${localId}`);
export const cashPointerRef = (db, localId) => db.collection(COUNTERS).doc(`cash_${localId}`);
const forbidden = () => Object.assign(new Error('No tenés acceso a ese local'), { status: 403 });

async function lineCtx(localId) {
  const [locale, locales, settings] = await Promise.all([getLocale(localId), getLocales(), getSettings()]);
  return {
    locale, settings, locales,
    validation: { localId, localeIds: localeIdsOf(locales) },
    locate: (origin) => originLocationId(locale, settings, origin),
  };
}

// Stock libre de Odoo de los productos tocados (HTTP lento: afuera de la
// transacción; las reservas se leen adentro). Artículo varios no controla stock.
async function stockFor(lines, ctx) {
  const productIds = lines.filter((l) => !isCustomLine(l)).map((l) => l.productId);
  if (!productIds.length) return new Map();
  return fetchFreeStock(productIds, stockLocationIds(ctx.locales, ctx.settings));
}

// Lee las reservas de las claves del delta DENTRO de la transacción, valida
// disponibilidad y devuelve la función que las escribe (después de todas las lecturas).
async function reserveInTx(tx, db, ctx, freeStock, before, after) {
  const deltas = reservationDeltas(before, after, ctx.locate);
  const reserved = await readReservations(db, [...deltas.keys()], tx);
  const skuById = new Map([...(before?.lines ?? []), ...(after?.lines ?? [])].map((l) => [l.productId, l.sku]));
  const errors = checkAvailability(freeStock, reserved, deltas, skuById);
  if (errors.length) throw new Error(`Sin stock suficiente — ${errors.join('; ')}`);
  return () => writeReservations(tx, db, reserved, deltas);
}

async function productFor(productId, ctx) {
  const product = (await getCatalogProducts([productId], ctx.settings)).get(productId);
  if (!product) throw new Error('Producto no encontrado en Odoo');
  return product;
}

const pricingOf = (order, settings) => ({ priceList: order.priceList ?? 'normal', decoradoraDiscountPct: settings.decoradoraDiscountPct });

// Arma la línea nueva: Artículo varios (descripción y precio a mano, validados
// en buildVariosLine) o un producto del catálogo (precio siempre de Odoo).
// Devuelve una función para volver a armarla dentro de la transacción con
// las líneas de ese momento.
async function lineBuilderFor(lineInput, ctx) {
  if (isVariosInput(lineInput)) {
    const productId = await findVariosProductId();
    return (lines, validation) => buildVariosLine(lineInput, productId, lines, validation);
  }
  const product = await productFor(lineInput.productId, ctx);
  return (lines, validation, order) => buildLine(product, lineInput, lines, validation, pricingOf(order, ctx.settings));
}

export async function createCart(user, lineInput, priceList = 'normal') {
  assertPriceList(priceList);
  const ctx = await lineCtx(user.localId);
  const line = (await lineBuilderFor(lineInput, ctx))([], ctx.validation, { priceList });
  const freeStock = await stockFor([line], ctx);
  const db = getDb();
  const ref = db.collection(COLLECTION).doc();
  const now = new Date();
  const order = {
    localId: user.localId, sellerId: user.id, sellerName: user.name, status: 'carrito', lines: [line], priceList,
    kind: 'venta', returnLines: [], refund: null, creditAllocation: null, holderChangeReason: '', returnSteps: {},
    customer: null, shipping: null, payments: [], discountChoice: null, extraDiscount: null, totals: null,
    wantsInvoice: false, notes: '', odooOrders: [], odooOrderId: null, createdAt: now, updatedAt: now,
  };
  Object.assign(order, orderKeys(order));
  await db.runTransaction(async (tx) => {
    const counter = await tx.get(counterRef(db, user.localId));
    const commit = await reserveInTx(tx, db, ctx, freeStock, null, order);
    const next = (counter.exists ? counter.data().next : 0) + 1;
    order.number = formatOrderNumber(user.localId, next);
    commit();
    tx.set(counterRef(db, user.localId), { next });
    tx.set(ref, order);
  });
  return { id: ref.id, ...order };
}

// Cambia líneas de un carrito (vendedor/caja dueño) o de un pedido en caja
// (pendiente/error) y ajusta las reservas en la misma transacción.
async function changeLines(orderId, user, change, touched = []) {
  const db = getDb();
  const ref = db.collection(COLLECTION).doc(orderId);
  const firstSnap = await ref.get();
  if (!firstSnap.exists) throw new Error('Pedido no encontrado');
  const first = withId(firstSnap);
  const ctx = await lineCtx(first.localId);
  const freeStock = touched.length ? await stockFor(touched, ctx) : new Map();
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('Pedido no encontrado');
    const order = withId(snap);
    if (order.status === 'carrito') assertCartEditable(order, user);
    else {
      if (order.localId !== user.localId) throw forbidden();
      assertDraftEditable(order);
    }
    let lines = change(order.lines, ctx, order);
    // En carrito la línea sacada desaparece; en caja queda 'eliminado'.
    if (order.status === 'carrito') lines = lines.filter((l) => l.status !== 'eliminado');
    const commit = await reserveInTx(tx, db, ctx, freeStock, order, { ...order, lines });
    commit();
    const update = { lines, updatedAt: new Date() };
    tx.update(ref, update);
    return { ...order, ...update };
  });
}

export async function addCartLine(orderId, user, lineInput) {
  const order = await getOrder(orderId);
  const ctx = await lineCtx(order.localId);
  const build = await lineBuilderFor(lineInput, ctx);
  const probe = build([], ctx.validation, order);
  return changeLines(orderId, user, (lines, c, current) => [...lines, build(lines, c.validation, current)], [probe]);
}

// Cambia la lista de precios de un carrito o de un pedido en caja: vuelve a
// leer los precios de Odoo y recalcula todas las líneas (Artículo varios
// conserva su precio escrito a mano: ver repriceLines). Directorio no lleva
// pago, descuento elegido ni factura.
export async function setPriceList(orderId, user, priceList) {
  assertPriceList(priceList);
  const first = await getOrder(orderId);
  const ctx = await lineCtx(first.localId);
  const products = await getCatalogProducts(activeLines(first.lines).filter((l) => !isCustomLine(l)).map((l) => l.productId), ctx.settings);
  const db = getDb();
  const ref = db.collection(COLLECTION).doc(orderId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('Pedido no encontrado');
    const order = withId(snap);
    if (order.status === 'carrito') assertCartEditable(order, user);
    else {
      if (order.localId !== user.localId) throw forbidden();
      assertDraftEditable(order);
    }
    if (priceList !== 'normal' && (order.returnLines ?? []).length) throw new Error('Los cambios y devoluciones van con lista Normal');
    const pricing = pricingOf({ priceList }, ctx.settings);
    const lines = repriceLines(order.lines, products, pricing);
    const update = { priceList, lines, updatedAt: new Date() };
    if (priceList === 'directorio') {
      if (giftTotal(order.giftCards ?? []) > 0) throw new Error('Quitá las gift cards antes de pasar a Directorio');
      assertPaymentsEditable(order, { payments: [] });
      Object.assign(update, { payments: [], discountChoice: null, wantsInvoice: false });
    }
    tx.update(ref, update);
    return { ...order, ...update };
  });
}

export async function updateLine(orderId, user, lineId, changes) {
  const order = await getOrder(orderId);
  const current = order.lines.find((l) => l.lineId === lineId);
  if (!current) throw new Error('Línea no encontrada');
  return changeLines(orderId, user, (lines, c) => lines.map((l) => (l.lineId === lineId ? editLine(l, changes, c.validation) : l)), [current]);
}

// Marca la línea como eliminada (changeLines la saca del todo si es carrito).
export function removeLine(orderId, user, lineId) {
  return changeLines(orderId, user, (lines, _ctx, order) => {
    const target = lines.find((l) => l.lineId === lineId && l.status === 'activo');
    if (!target) throw new Error('Línea no encontrada');
    const others = lines.some((l) => l.lineId !== lineId && l.status === 'activo');
    if (!others && !(order.returnLines ?? []).length) {
      throw new Error('No se puede sacar la última línea: vaciá el carrito o anulá el pedido');
    }
    return lines.map((l) => (l.lineId === lineId ? { ...l, status: 'eliminado' } : l));
  });
}

export async function discardCart(orderId, user) {
  const db = getDb();
  const ref = db.collection(COLLECTION).doc(orderId);
  const ctx = await lineCtx((await getOrder(orderId)).localId);
  return db.runTransaction(async (tx) => {
    const order = withId(await tx.get(ref));
    assertCartEditable(order, user);
    const after = { ...order, status: 'descartado' };
    const commit = await reserveInTx(tx, db, ctx, new Map(), order, after);
    commit();
    const update = { status: 'descartado', ...orderKeys(after), discardedAt: new Date(), updatedAt: new Date() };
    tx.update(ref, update);
    return { ...order, ...update };
  });
}

// ---- Lo que vuelve (cambio / devolución) ----
// No reserva stock: entra a Odoo recién al confirmar. `purchaseLine` siempre
// viene de posReturnsService (leída en el servidor).

async function returnLineCtx(localId) {
  const [locale, settings] = await Promise.all([getLocale(localId), getSettings()]);
  return returnCtx(locale, settings);
}

export async function createReturnCart(user, purchaseLine, input) {
  const ctx = await returnLineCtx(user.localId);
  const returnLine = buildReturnLine(purchaseLine, input, [], ctx);
  const db = getDb();
  const ref = db.collection(COLLECTION).doc();
  const now = new Date();
  const order = {
    localId: user.localId, sellerId: user.id, sellerName: user.name, status: 'carrito', lines: [], returnLines: [returnLine],
    priceList: 'normal', lateReturn: Boolean(returnLine.late), kind: 'devolucion', refund: null, creditAllocation: null, holderChangeReason: '', returnSteps: {},
    customer: null, shipping: null, payments: [], discountChoice: null, extraDiscount: null, totals: null,
    wantsInvoice: false, notes: '', odooOrders: [], odooOrderId: null, createdAt: now, updatedAt: now,
  };
  Object.assign(order, orderKeys(order));
  await db.runTransaction(async (tx) => {
    const counter = await tx.get(counterRef(db, user.localId));
    const next = (counter.exists ? counter.data().next : 0) + 1;
    order.number = formatOrderNumber(user.localId, next);
    tx.set(counterRef(db, user.localId), { next });
    tx.set(ref, order);
  });
  return { id: ref.id, ...order };
}

async function changeReturnLines(orderId, user, change) {
  const db = getDb();
  const ref = db.collection(COLLECTION).doc(orderId);
  const first = await getOrder(orderId);
  const ctx = await returnLineCtx(first.localId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('Pedido no encontrado');
    const order = withId(snap);
    if (order.status === 'carrito') assertCartEditable(order, user);
    else {
      if (order.localId !== user.localId) throw forbidden();
      assertDraftEditable(order);
    }
    assertReturnLinesEditable(order);
    if ((order.priceList ?? 'normal') !== 'normal') throw new Error('Los cambios y devoluciones van con lista Normal: cambiá la lista antes');
    const returnLines = change(order.returnLines ?? [], ctx, order);
    const update = { returnLines, lateReturn: hasLateReturn(returnLines), kind: orderKind({ lines: order.lines, returnLines }), updatedAt: new Date() };
    tx.update(ref, update);
    return { ...order, ...update };
  });
}

export const addReturnLine = (orderId, user, purchaseLine, input) =>
  changeReturnLines(orderId, user, (current, ctx) => [...current, buildReturnLine(purchaseLine, input, current, ctx)]);

export const updateReturnLine = (orderId, user, rlId, changes) =>
  changeReturnLines(orderId, user, (current, ctx) => {
    if (!current.some((l) => l.rlId === rlId)) throw new Error('Línea no encontrada');
    return current.map((l) => (l.rlId === rlId ? editReturnLine(l, changes, ctx) : l));
  });

export const removeReturnLine = (orderId, user, rlId) =>
  changeReturnLines(orderId, user, (current, _ctx, order) => {
    if (!current.some((l) => l.rlId === rlId)) throw new Error('Línea no encontrada');
    const next = current.filter((l) => l.rlId !== rlId);
    if (!next.length && !activeLines(order.lines).length) throw new Error('No se puede sacar la última línea: vaciá el carrito o anulá el pedido');
    return next;
  });

export async function searchAppPurchases({ doc = null, number = null }) {
  if (!doc && !number) return [];
  const col = getDb().collection(COLLECTION);
  const snap = number ? await col.where('number', '==', number).get() : await col.where('customer.docNumber', '==', doc).get();
  return snap.docs.map(withId)
    // Directorio (al costo, sin factura) no se cambia ni se devuelve desde la app.
    .filter((o) => o.status === 'confirmado' && activeLines(o.lines).length && o.odooOrders?.length && !isDirectorio(o))
    .sort((a, b) => toDate(b.createdAt) - toDate(a.createdAt)).slice(0, 30);
}

export async function listMyCarts(user) {
  const snap = await getDb().collection(COLLECTION).where('queueKey', '==', `${user.localId}_carrito`).get();
  return snap.docs.map(withId).filter((o) => o.status === 'carrito' && o.sellerId === user.id)
    .sort((a, b) => toDate(a.createdAt) - toDate(b.createdAt));
}

const cleanCustomer = (c) => ({
  docNumber: String(c.docNumber).replace(/\D/g, ''), name: c.name.trim(), phone: c.phone.trim(), email: c.email.trim(),
  street: c.street?.trim() || '', city: c.city?.trim() || '', zip: c.zip?.trim() || '',
  afipResponsibility: c.afipResponsibility ?? null, fromArca: Boolean(c.fromArca),
  stateId: Number(c.stateId) || null, arcaStateId: Number(c.arcaStateId) || null,
  odooPartnerId: c.odooPartnerId ?? null, tagIds: Array.isArray(c.tagIds) ? c.tagIds.map(Number) : [],
});

// Motivo del cambio de titular que manda el vendedor: solo con algo que vuelve.
export function cleanHolderReason(reason, returnLines) {
  if (!(returnLines ?? []).length || reason == null) return '';
  return String(reason).trim().slice(0, 200);
}

export async function submitCart(orderId, user, { customer, shipping, holderChangeReason }) {
  const settings = await getSettings();
  const db = getDb();
  const ref = db.collection(COLLECTION).doc(orderId);
  return db.runTransaction(async (tx) => {
    const order = withId(await tx.get(ref));
    assertCartEditable(order, user);
    const errors = validateCustomer(customer, { wantsInvoice: false });
    errors.push(...priceListErrors({ ...order, customer }, settings));
    const withShipping = needsShipping(order.lines);
    if (withShipping) errors.push(...validateShipping(shipping));
    if (!activeLines(order.lines).length && !(order.returnLines ?? []).length) errors.push('El pedido no tiene productos');
    if (errors.length) throw new Error(errors.join('; '));
    const next = {
      kind: orderKind({ lines: order.lines, returnLines: order.returnLines }),
      status: 'pendiente', customer: cleanCustomer(customer), shipping: withShipping ? shipping : null,
      sentAt: new Date(), updatedAt: new Date(),
    };
    const reason = cleanHolderReason(holderChangeReason, order.returnLines);
    if (reason) next.holderChangeReason = reason;
    Object.assign(next, orderKeys({ ...order, ...next }));
    tx.update(ref, next);
    return { ...order, ...next };
  });
}

export const getOrder = (id) => getOrderFrom(getDb(), id);

async function getOrderFrom(db, id) {
  const snap = await db.collection(COLLECTION).doc(id).get();
  if (!snap.exists) throw new Error('Pedido no encontrado');
  return withId(snap);
}

export async function listQueue(localId) {
  const snap = await getDb().collection(COLLECTION)
    .where('queueKey', 'in', [`${localId}_pendiente`, `${localId}_error`]).get();
  return snap.docs.map(withId).sort((a, b) => toDate(a.sentAt ?? a.createdAt) - toDate(b.sentAt ?? b.createdAt));
}

// Caja completa el pedido antes de confirmar. `patch` puede traer:
// customer, shipping, payments, discountChoice, wantsInvoice, notes.
// `deps` ({ db, getPaymentMethodsById }) se inyecta en los tests.
export async function updateDraft(orderId, user, patch, deps = {}) {
  const methodsById = await (deps.getPaymentMethodsById ?? getPaymentMethodsById)();
  const db = deps.db ?? getDb();
  const ref = db.collection(COLLECTION).doc(orderId);
  const saved = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('Pedido no encontrado');
    const order = withId(snap);
    if (order.localId !== user.localId) throw forbidden();
    if (patch.notes !== undefined && Object.keys(patch).length === 1 && order.status === 'confirmado') {
      const update = { notes: String(patch.notes).slice(0, 1000), updatedAt: new Date() };
      tx.update(ref, update);
      return { ...order, ...update };
    }
    assertDraftEditable(order);
    assertPaymentsEditable(order, patch);
    const update = { updatedAt: new Date() };
    if (patch.customer !== undefined) {
      assertCustomerShape(patch.customer);
      update.customer = cleanCustomer(patch.customer);
    }
    if (patch.shipping !== undefined) update.shipping = patch.shipping;
    if (patch.payments !== undefined) {
      update.payments = validatePayments(patch.payments, methodsById);
      // Otros cobros: lo consultado en Mercado Pago ya no vale, ni la
      // transferencia aceptada como pendiente; los pagos ligados se sueltan abajo.
      update.mp = null;
      update.mpOpen = false;
      update.mpPendingAccepted = false;
    }
    if (patch.discountChoice !== undefined) update.discountChoice = patch.discountChoice;
    if (patch.wantsInvoice !== undefined) {
      if (patch.wantsInvoice && isDirectorio(order)) throw new Error('Las ventas a Directorio no se facturan');
      update.wantsInvoice = Boolean(patch.wantsInvoice);
    }
    if (patch.notes !== undefined) update.notes = String(patch.notes).slice(0, 1000);
    if (patch.refund !== undefined) update.refund = patch.refund === null ? null : {
      cashBack: Array.isArray(patch.refund.cashBack) ? patch.refund.cashBack.map(({ methodId, amount }) => ({ methodId: String(methodId), amount: Number(amount) })) : [],
      credit: Number(patch.refund.credit ?? 0),
    };
    if (patch.holderChangeReason !== undefined) update.holderChangeReason = String(patch.holderChangeReason).trim().slice(0, 200);
    tx.update(ref, update);
    return { ...order, ...update };
  });
  if (patch.payments !== undefined) await releaseDraftMpLinks(db, orderId);
  return saved;
}

// Cambió el pago de un borrador que ya había ligado pagos de Mercado Pago (una
// confirmación que falló): se sueltan para otra venta. Nunca tira.
async function releaseDraftMpLinks(db, orderId) {
  try {
    const snap = await db.collection(MP_LINKS).where('orderId', '==', orderId).get();
    await Promise.all(snap.docs.map((d) => db.collection(MP_LINKS).doc(d.id).delete()));
  } catch (err) {
    console.warn(`[mp] no se pudieron soltar los pagos de Mercado Pago de ${orderId}: ${err.message}`);
  }
}

// Reclama el pedido para confirmarlo: valida todo, fija precios y totales, y
// lo ata a la caja abierta del local. Si ya está confirmado, lo devuelve.
// `mp`: cobros de Mercado Pago ya consultados (checkOrderMp, antes de la
// transacción); acá solo se validan y se ligan. `deps` se inyecta en los tests.
export async function claimOrderForConfirm(orderId, user, { mp: mpResults, acceptPendingTransfer = false } = {}, deps = {}) {
  const d = { getPaymentMethodsById, listActivePromotions, getLocale, getSettings, getLocales, ...deps };
  const [methodsById, promotions, locale, settings, locales] = await Promise.all([
    d.getPaymentMethodsById(), d.listActivePromotions(), d.getLocale(user.localId), d.getSettings(), d.getLocales(),
  ]);
  const db = d.db ?? getDb();
  // Venta en dólares: la cotización se pide fuera de la transacción (puede ir a dolarapi y Odoo).
  const fx = await orderFx(await getOrderFrom(db, orderId), { methodsById });
  const ref = db.collection(COLLECTION).doc(orderId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('Pedido no encontrado');
    const order = withId(snap);
    if (order.localId !== user.localId) throw forbidden();
    if (order.status === 'confirmado') return { order, alreadyConfirmed: true };
    if (!['pendiente', 'error'].includes(order.status)) throw new Error('Este pedido no se puede confirmar');
    if (isConfirming(order)) throw new Error(CONFIRMING_MESSAGE);
    const pointer = await tx.get(cashPointerRef(db, order.localId));
    const cashSessionId = pointer.data()?.openSessionId;
    if (!cashSessionId) throw new Error(CASH_CLOSED_MESSAGE);
    const directorio = isDirectorio(order);
    const wantsInvoice = directorio ? false : Boolean(order.wantsInvoice);
    const errors = validateCustomer(order.customer, { wantsInvoice });
    errors.push(...priceListErrors(order, settings));
    errors.push(...giftCardErrors(order, invoiceModeOf({ ...order, wantsInvoice })));
    if (needsShipping(order.lines)) errors.push(...validateShipping(order.shipping));
    const exchange = Boolean(order.returnLines?.length);
    if (!activeLines(order.lines).length && !exchange) errors.push('El pedido no tiene productos');
    if (exchange) {
      const ctx = returnCtx(locale, settings);
      for (const l of order.returnLines) errors.push(...validateReturnLine(l, ctx));
    }
    if (errors.length) throw new Error(errors.join('; '));
    const { payments, extraDiscount, totals } = claimPricing(order, { methodsById, promotions, now: Date.now(), fx });
    const cashOnly = order.odooOrderId ? null : noInvoicePaymentError(payments, wantsInvoice);
    if (cashOnly) throw new Error(cashOnly);
    const missingOperation = order.odooOrderId ? null : missingOperationError(payments, methodsById);
    if (missingOperation) throw new Error(missingOperation);
    const exchangeInvoice = order.odooOrderId ? null : exchangeInvoiceError(order, wantsInvoice, { locales, settings });
    if (exchangeInvoice) throw new Error(exchangeInvoice);
    let refund = null;
    let creditCommit = null;
    let creditAllocation = order.creditAllocation ?? null;
    if (exchange) {
      assertHolder(order);
      refund = validateRefund(order.refund, totals.net, methodsById);
    }
    // Reintegro por el mismo medio: lecturas (compras del POS y lo ya reintegrado) antes de cualquier escritura.
    const refundPlan = exchange || order.refundReserved || order.mpRefunds ? await planOrderRefunds(order, refund, methodsById, (r) => tx.get(r), db) : null;
    const saldo = saldoAmount(payments, totals);
    assertCreditAllocationMatches(creditAllocation, saldo);
    if (saldo > 0 && !creditAllocation?.length) {
      const consumed = await consumeCreditsInTx(tx, db, {
        docNumber: order.customer.docNumber, amount: saldo, orderId: order.id, orderNumber: order.number, user: user.name, nowMs: Date.now(),
      });
      creditAllocation = consumed.allocation;
      creditCommit = consumed.commit;
    }
    // Cobros de Mercado Pago: lecturas de los links antes de cualquier escritura.
    // Con la verificación apagada (MP_VERIFY=0) no se cruza ni se frena nada.
    const verifyMp = mpVerifyEnabled();
    const mpEntries = verifyMp ? mpPaymentsOf({ ...order, payments, totals }, methodsById) : [];
    let mpPlan = null;
    if (verifyMp && (mpEntries.length || order.mp)) {
      const linkSnaps = await Promise.all(mpLinkIdsOf(order, mpResults).map((id) => tx.get(db.collection(MP_LINKS).doc(id))));
      const owners = new Map(linkSnaps.filter((s) => s.exists).map((s) => [s.id, s.data().orderId]));
      mpPlan = planMpConfirm(order, mpEntries, mpResults, {
        owners, acceptPendingTransfer: acceptPendingTransfer || order.mpPendingAccepted === true, enforce: !order.odooOrderId,
      });
    }
    if (creditCommit) creditCommit();
    if (mpPlan) {
      for (const { paymentId, key } of mpPlan.link) tx.set(db.collection(MP_LINKS).doc(paymentId), { orderId: order.id, key, createdAt: new Date() });
      for (const paymentId of mpPlan.unlink) tx.delete(db.collection(MP_LINKS).doc(paymentId));
    }
    if (refundPlan) {
      for (const [purchaseId, byKey] of Object.entries(refundPlan.index)) {
        tx.set(db.collection(PURCHASE_REFUNDS).doc(purchaseId), { byKey, updatedAt: new Date() }, { merge: true });
      }
    }
    const update = {
      confirmingSince: new Date(), cashSessionId, payments, extraDiscount, totals, refund, creditAllocation,
      fx: hasUsdPayment(payments, methodsById) ? fx : null,
      kind: orderKind(order), wantsInvoice, priceList: order.priceList ?? 'normal', lateReturn: hasLateReturn(order.returnLines),
      // Ya en Odoo (reintento): el modo no cambia; los de antes no tenían venta interna.
      invoiceMode: order.odooOrderId ? (order.invoiceMode ?? (wantsInvoice ? 'fiscal' : 'none')) : invoiceModeOf({ ...order, wantsInvoice }),
      ...(mpPlan ? { mp: mpPlan.mp, mpOpen: mpPlan.mpOpen, mpPendingAccepted: mpPlan.mpPendingAccepted } : {}),
      ...(refundPlan ? refundPlan.update : {}),
      updatedAt: new Date(),
    };
    tx.update(ref, update);
    return { order: { ...order, ...update }, alreadyConfirmed: false };
  });
}

// ---- Reintegro por el mismo medio ----
const MP_REFUND_CLOSED = ['conciliado', 'hecho'];
const MP_REFUND_UNTOUCHED = ['por_aprobar', 'a_mano'];

// Compras del POS de la devolución y lo ya reintegrado de cada una. `getDoc`
// es tx.get dentro de la transacción y ref.get fuera. Una compra que falta
// tira: sin ella el reparto saldría torcido.
async function readRefundContext(order, getDoc, db) {
  const ids = [...new Set((order.returnLines ?? []).filter((l) => l.source === 'app').map((l) => String(l.purchaseId)))];
  const purchasesById = new Map();
  const refundedByPurchase = {};
  await Promise.all(ids.map(async (id) => {
    const [purchase, refunded] = await Promise.all([
      getDoc(db.collection(COLLECTION).doc(id)), getDoc(db.collection(PURCHASE_REFUNDS).doc(id)),
    ]);
    if (!purchase.exists) throw new Error(`No se encontró la compra ${id}`);
    purchasesById.set(id, withId(purchase));
    refundedByPurchase[id] = refunded.exists ? { ...(refunded.data().byKey ?? {}) } : {};
  }));
  // Compras que este pedido reservó antes y ya no están en lo que vuelve: solo su índice (para soltarlo).
  const stale = Object.keys(order.refundReserved ?? {}).filter((id) => !ids.includes(id));
  await Promise.all(stale.map(async (id) => {
    const refunded = await getDoc(db.collection(PURCHASE_REFUNDS).doc(id));
    refundedByPurchase[id] = refunded.exists ? { ...(refunded.data().byKey ?? {}) } : {};
  }));
  return { purchasesById, refundedByPurchase };
}

// Lo ya reintegrado sin lo que reservó este mismo pedido en un reclamo anterior (reintento).
function withoutOwnReservation(refundedByPurchase, reserved) {
  const out = {};
  for (const [id, byKey] of Object.entries(refundedByPurchase)) {
    out[id] = { ...byKey };
    for (const [k, v] of Object.entries(reserved?.[id] ?? {})) out[id][k] = Math.max(0, round2((out[id][k] ?? 0) - v));
  }
  return out;
}

// Anular un pedido con reintegro: lee el índice (antes de escribir) y devuelve
// el commit que resta lo reservado y saca los reintegros por aprobar. Si alguno
// ya salió hacia Mercado Pago no se anula.
async function releaseRefundReservationInTx(tx, db, order) {
  const entries = Object.values(order.mpRefunds ?? {});
  if (entries.some((r) => !MP_REFUND_UNTOUCHED.includes(r.status))) {
    throw new Error('El reintegro ya se está devolviendo por Mercado Pago: no se puede anular');
  }
  const reserved = order.refundReserved ?? {};
  const ids = Object.keys(reserved);
  if (!ids.length && !order.mpRefunds) return null;
  const snaps = await Promise.all(ids.map((pid) => tx.get(db.collection(PURCHASE_REFUNDS).doc(pid))));
  return () => {
    snaps.forEach((snap, i) => {
      if (!snap.exists) return;
      const current = { [ids[i]]: { ...(snap.data().byKey ?? {}) } };
      const byKey = withoutOwnReservation(current, reserved)[ids[i]];
      tx.set(db.collection(PURCHASE_REFUNDS).doc(ids[i]), { byKey, updatedAt: new Date() }, { merge: true });
    });
    return { mpRefunds: null, mpRefundOpen: false, refundReserved: null };
  };
}

// GET /orders/:id/refund-options: topes por medio para la pantalla de caja.
export async function refundOptions(orderId, deps = {}) {
  const db = deps.db ?? getDb();
  const order = await getOrderFrom(db, orderId);
  if (!order.returnLines?.length) return { restricted: false, caps: {} };
  const methodsById = await (deps.getPaymentMethodsById ?? getPaymentMethodsById)();
  const { purchasesById, refundedByPurchase } = await readRefundContext(order, (r) => r.get(), db);
  return refundCaps(order.returnLines, purchasesById, methodsById, withoutOwnReservation(refundedByPurchase, order.refundReserved));
}

// Valida que el reintegro vaya por el mismo medio y arma `mpRefunds` (lo de
// Mercado Pago queda por aprobar) y el índice de lo reintegrado por compra.
// Devuelve null si no hay nada que reservar. Solo lecturas: escribe quien llama.
async function planOrderRefunds(order, refund, methodsById, getDoc, db) {
  // Algún reintegro ya salió hacia Mercado Pago: no se rearma (el monto no se edita).
  if (Object.values(order.mpRefunds ?? {}).some((r) => !MP_REFUND_UNTOUCHED.includes(r.status))) return null;
  const hasCashBack = Boolean(refund?.cashBack?.length);
  if (!hasCashBack && !order.refundReserved && !order.mpRefunds) return null;
  const read = await readRefundContext(order, getDoc, db);
  const refundedByPurchase = withoutOwnReservation(read.refundedByPurchase, order.refundReserved);
  validateRefundMethods(refund, refundCaps(order.returnLines, read.purchasesById, methodsById, refundedByPurchase), methodsById);
  const { mpRefunds, refundedDelta } = hasCashBack
    ? planRefunds({ order, refund, purchasesById: read.purchasesById, methodsById, refundedByPurchase })
    : { mpRefunds: {}, refundedDelta: {} };
  // Índice: lo de los demás pedidos más lo de este (también suelta lo que este ya no usa).
  const index = {};
  for (const id of new Set([...Object.keys(refundedDelta), ...Object.keys(order.refundReserved ?? {})])) {
    const byKey = { ...(refundedByPurchase[id] ?? {}) };
    for (const [k, v] of Object.entries(refundedDelta[id] ?? {})) byKey[k] = round2((byKey[k] ?? 0) + v);
    index[id] = byKey;
  }
  const hasMp = Object.keys(mpRefunds).length > 0;
  const update = { refundReserved: Object.keys(refundedDelta).length ? refundedDelta : null };
  if (hasMp) Object.assign(update, { mpRefunds, mpRefundOpen: Object.values(mpRefunds).some((r) => !MP_REFUND_CLOSED.includes(r.status)) });
  else if (order.mpRefunds) Object.assign(update, { mpRefunds: null, mpRefundOpen: false });
  return { index, update };
}

// ---- Mercado Pago en caja ----
const OPEN_DRAFT = ['pendiente', 'error'];

// Montos con los que se va a confirmar (pago único: lo que se cobra hoy). Si
// no se puede calcular (falta algo), los guardados: el reclamo dirá qué falta.
function pricedForMp(order, { methodsById, promotions, now }) {
  if (!OPEN_DRAFT.includes(order.status)) return order;
  try {
    const { payments, totals } = claimPricing(order, { methodsById, promotions, now: now.getTime(), fx: order.fx ?? null });
    return { ...order, payments, totals };
  } catch {
    return order;
  }
}

// Consulta en Mercado Pago los cobros de la venta (antes de la transacción de
// confirmar, y "Buscar en Mercado Pago" en caja). No escribe. Nunca tira por
// Mercado Pago (tiene `budgetMs`, 8 s, para todo: pasado eso, pendiente).
// Venta ya confirmada o anulada: devuelve lo guardado.
export async function checkMpForOrder(orderId, deps = {}) {
  const { mp = defaultMpClient(), now = new Date(), db = getDb(), budgetMs = CONFIRM_MP_BUDGET_MS } = deps;
  const order = await getOrderFrom(db, orderId);
  if (!OPEN_DRAFT.includes(order.status)) return { order, results: order.mp ?? {} };
  const d = { getPaymentMethodsById, listActivePromotions, getLocale, ...deps };
  const [methodsById, promotions, locale] = await Promise.all([d.getPaymentMethodsById(), d.listActivePromotions(), d.getLocale(order.localId)]);
  const results = await checkOrderMp(pricedForMp(order, { methodsById, promotions, now }), {
    mp, locale, methodsById, now, budgetMs, usedIds: (ids) => loadUsedMpIds(db, { ids, exceptOrderId: order.id }),
  });
  return { order, results };
}

// POST /orders/:id/mp-check: consulta y guarda `mp` en el borrador (sin ligar
// pagos: eso pasa al confirmar). Devuelve { mp }.
export async function checkDraftMp(orderId, deps = {}) {
  if (!mpVerifyEnabled()) throw httpError(MP_VERIFY_OFF, 409);
  const db = deps.db ?? getDb();
  const { order, results } = await checkMpForOrder(orderId, { ...deps, db });
  if (!OPEN_DRAFT.includes(order.status)) return { mp: results };
  const ref = db.collection(COLLECTION).doc(orderId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    // Si mientras tanto se confirmó o cambió el pago, no se pisa.
    const now = snap.exists ? withId(snap) : null;
    if (!now || !OPEN_DRAFT.includes(now.status) || isConfirming(now) || JSON.stringify(now.payments ?? []) !== JSON.stringify(order.payments ?? [])) return;
    tx.update(ref, { mp: results, updatedAt: new Date() });
  });
  return { mp: results };
}

async function patchOrder(id, update) {
  await getDb().collection(COLLECTION).doc(id).update({ ...update, updatedAt: new Date() });
}

// `odooOrderId` siempre refleja el primer pedido de Odoo (lo usa assertDraftEditable).
export const saveOdooOrders = (id, odooOrders) => patchOrder(id, { odooOrders, odooOrderId: odooOrders[0]?.odooOrderId ?? null });
export const saveOdooLineIds = (id, lines) => patchOrder(id, { lines });
export const saveWebTransfer = (id, webTransfer) => patchOrder(id, { webTransfer });
export const setOrderWarning = (id, warning) => patchOrder(id, { warning });
export const markOrderInvoiced = (id, { invoiceId, invoiceName }) => patchOrder(id, { invoiceId, invoiceName, invoiceError: null });
export const setInvoiceError = (id, invoiceError) => patchOrder(id, { invoiceError });
export const saveReturnSteps = (id, returnSteps) => patchOrder(id, { returnSteps });
export const saveAppliedCreditNotes = (id, appliedCreditNoteIds) => patchOrder(id, { appliedCreditNoteIds });
// Cobros ya registrados en la factura de Odoo, por medio (`methodId:detailId`).
export const saveOdooPayments = (id, odooPayments) => patchOrder(id, { odooPayments });
// Reintegro en efectivo registrado en Odoo: caja de la que sale, pagos por NC y lo que quedó sin registrar.
export const saveOdooRefund = (id, odooRefund) => patchOrder(id, { odooRefund });
// Pasos después de confirmar (Exhibición, entrega en el acto, factura) terminados.
export const clearPostConfirmPending = (id) => patchOrder(id, { postConfirmPending: false });

// Solo marca error si el pedido sigue en caja; si ya se confirmó no hace nada.
export async function markOrderError(id, errorDetail) {
  const db = getDb();
  const ref = db.collection(COLLECTION).doc(id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('Pedido no encontrado');
    const order = withId(snap);
    if (!['pendiente', 'error'].includes(order.status)) return false;
    tx.update(ref, { status: 'error', errorDetail, confirmingSince: null, ...orderKeys({ ...order, status: 'error' }), updatedAt: new Date() });
    return true;
  });
}

// NC que respaldan un saldo a favor: solo las publicadas (una en borrador no
// existe en ARCA y no se puede aplicar a la factura donde se use el saldo).
export const postedCreditNoteIds = (returnSteps) => Object.values(returnSteps?.creditNotes ?? {})
  .filter((n) => n.state === 'posted' && n.id).map((n) => n.id);

// Confirmado en Odoo: la reserva pasa a Odoo y la de la app se libera.
export async function markOrderConfirmed(id, { odooOrders, user }) {
  const db = getDb();
  const ref = db.collection(COLLECTION).doc(id);
  const ctx = await lineCtx((await getOrder(id)).localId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('Pedido no encontrado');
    const order = withId(snap);
    if (order.status === 'confirmado') return order;
    if (!['pendiente', 'error'].includes(order.status)) throw new Error('Este pedido no se puede confirmar');
    const after = { ...order, status: 'confirmado' };
    const commit = await reserveInTx(tx, db, ctx, new Map(), order, after);
    commit();
    const update = {
      status: 'confirmado', odooOrders, odooOrderId: odooOrders[0]?.odooOrderId ?? null, odooOrderName: joinOdooNames(odooOrders),
      confirmingSince: null, errorDetail: null, confirmedAt: new Date(), confirmedBy: user, postConfirmPending: true,
      ...orderKeys(after), updatedAt: new Date(),
    };
    if (order.refund?.credit > 0) {
      createCreditInTx(tx, db, order.id, buildCredit({
        order, amount: order.refund.credit, days: ctx.settings.creditValidityDays, nowMs: Date.now(), user,
        creditNoteIds: postedCreditNoteIds(order.returnSteps),
      }));
    }
    tx.update(ref, update);
    return { ...order, ...update };
  });
}

export async function markLinesDelivered(id, lineIds, user) {
  const order = await getOrder(id);
  const now = new Date();
  const lines = order.lines.map((l) => (lineIds.includes(l.lineId) ? { ...l, status: 'entregado', deliveredAt: now, deliveredBy: user } : l));
  await patchOrder(id, { lines });
}

// Anulación en la app (Odoo ya se canceló): libera reservas si quedaban.
// Con reintegro reservado lo suelta del índice de la compra (si ninguno salió hacia Mercado Pago).
// `deps` (db, lineCtx) se inyecta en los tests.
export async function markOrderAnnulled(id, user, reason, deps = {}) {
  const db = deps.db ?? getDb();
  const ref = db.collection(COLLECTION).doc(id);
  const ctx = await (deps.lineCtx ?? lineCtx)((await getOrderFrom(db, id)).localId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('Pedido no encontrado');
    const order = withId(snap);
    if (!['pendiente', 'error', 'confirmado'].includes(order.status)) throw new Error('Este pedido no se puede anular');
    if (hasReturnDocsInOdoo(order.returnSteps)) throw new Error('Parte de la devolución ya está en Odoo: resolvelo en Odoo');
    const releaseRefund = await releaseRefundReservationInTx(tx, db, order);
    const after = { ...order, status: 'anulado' };
    const toRestore = creditsToRestore(order);
    const restore = toRestore
      ? await restoreCreditsInTx(tx, db, toRestore, { orderId: order.id, orderNumber: order.number, user })
      : null;
    const commit = await reserveInTx(tx, db, ctx, new Map(), order, after);
    commit();
    if (restore) restore();
    const refundUpdate = releaseRefund ? releaseRefund() : {};
    const update = { ...refundUpdate, creditAllocation: null, status: 'anulado', annulledAt: new Date(), annulledBy: user, annulReason: reason ?? '', ...orderKeys(after), updatedAt: new Date() };
    tx.update(ref, update);
    return { ...order, ...update };
  });
}

export async function recordAutoRetry(id) {
  const db = getDb();
  const ref = db.collection(COLLECTION).doc(id);
  return db.runTransaction(async (tx) => {
    const order = withId(await tx.get(ref));
    if (order.status !== 'error') return false;
    tx.update(ref, { autoRetryCount: (order.autoRetryCount ?? 0) + 1, lastAutoRetryAt: new Date() });
    return true;
  });
}

// Historial: `months` = ['2026-10', ...]; Firestore admite hasta 30 valores en 'in'.
export async function listOrdersByMonth(localIds, months) {
  const keys = localIds.flatMap((l) => months.map((m) => `${l}_${m}`));
  const result = [];
  for (let i = 0; i < keys.length; i += 30) {
    const snap = await getDb().collection(COLLECTION).where('monthKey', 'in', keys.slice(i, i + 30)).get();
    result.push(...snap.docs.map(withId));
  }
  return result.filter((o) => o.status !== 'carrito' && o.status !== 'descartado')
    .sort((a, b) => toDate(b.createdAt) - toDate(a.createdAt));
}
