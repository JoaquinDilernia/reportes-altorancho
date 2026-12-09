// Precios del POS. Todo con IVA (lo que ve el cliente); a Odoo viaja sin IVA
// porque los productos tienen "IVA 21% Ventas" no incluido en el precio.
// Cascada: productos → descuento por medio de pago → subtotal → descuento
// extra sobre el subtotal → + envío + subida al domicilio (sin descuentos).
import { pesos } from './posFormat.mjs';

export const IVA_RATE = 0.21;
export const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
export const withIva = (net) => round2(net * (1 + IVA_RATE));
export const netOfIva = (gross) => round2(gross / (1 + IVA_RATE));

export function basePriceOf({ fullPrice, promoPrice }) {
  if (typeof promoPrice === 'number' && promoPrice > 0 && promoPrice < fullPrice) return promoPrice;
  return fullPrice;
}

// Lista de precios del pedido. Decoradora: el precio de siempre menos un %
// (lista "[DESC5-DEC] Lista Decoradora" de Odoo); suma los descuentos por
// medio de pago. Directorio: al costo del producto + IVA, no se cobra en el
// momento ni se factura. Las dos son solo para clientes con su etiqueta.
export const PRICE_LISTS = ['normal', 'decoradora', 'directorio'];
export const isDirectorio = (order) => order?.priceList === 'directorio';

export function assertPriceList(priceList) {
  if (!PRICE_LISTS.includes(priceList)) throw new Error(`Lista de precios inválida: ${priceList}`);
}

// Precio con IVA de un producto (o línea) según la lista del pedido.
export function listPriceOf(product, priceList, { decoradoraDiscountPct = 5 } = {}) {
  const base = basePriceOf(product);
  if (!priceList || priceList === 'normal') return base;
  if (priceList === 'decoradora') return round2(base * (1 - decoradoraDiscountPct / 100));
  if (priceList === 'directorio') {
    if (!(product.costPrice > 0)) throw new Error(`${product.sku || 'El producto'} no tiene costo cargado en Odoo: no se puede vender a Directorio`);
    return product.costPrice;
  }
  throw new Error(`Lista de precios inválida: ${priceList}`);
}

// La lista exige la etiqueta del cliente en Odoo (Decorador/Arquitecto o Directorio).
export function priceListTagError(priceList, customer, settings) {
  const tagIds = (customer?.tagIds ?? []).map(Number);
  if (priceList === 'decoradora' && !tagIds.includes(Number(settings.decoradorTagId))) {
    return 'La lista Decoradora es solo para clientes con la etiqueta Decorador/Arquitecto en Odoo';
  }
  if (priceList === 'directorio' && !tagIds.includes(Number(settings.directorioTagId))) {
    return 'La lista Directorio es solo para clientes con la etiqueta Directorio en Odoo';
  }
  return null;
}

function methodOf(methodsById, methodId) {
  const method = methodsById.get(methodId);
  if (!method) throw new Error(`Medio de pago inválido: ${methodId}`);
  const pct = method.discountPct;
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw new Error(`Medio de pago mal configurado: ${methodId}`);
  return method;
}

// Pago dividido: manda el medio con menos descuento (50 % transferencia +
// 50 % tarjeta → sin el descuento de transferencia).
export function paymentDiscountPct(payments, methodsById) {
  if (!payments?.length) return 0;
  return Math.min(...payments.map((p) => methodOf(methodsById, p.methodId).discountPct));
}

// Costo de financiación para desempatar medios con el mismo descuento (como
// en la feria): crédito con más cuotas > menos cuotas > GoCuotas > débito > el resto.
function financingRank({ methodId, detailId }) {
  if (methodId === 'credito') return 100 + (Number.parseInt(detailId, 10) || 1);
  if (methodId === 'gocuotas') return 50;
  if (methodId === 'debito') return 10;
  return 0;
}

// Pago dividido: a Odoo va un solo medio, el de mayor costo: primero el de
// menor descuento y, a igual descuento, el de mayor costo de financiación
// (efectivo + débito + crédito 3 cuotas → crédito 3 cuotas).
export function principalPayment(payments, methodsById) {
  if (!payments?.length) throw new Error('Cargá al menos un medio de pago');
  let best = payments[0];
  for (const p of payments) {
    const pct = methodOf(methodsById, p.methodId).discountPct;
    const bestPct = methodOf(methodsById, best.methodId).discountPct;
    if (pct < bestPct || (pct === bestPct && financingRank(p) > financingRank(best))) best = p;
  }
  return { methodId: best.methodId, detailId: best.detailId ?? null };
}

export function extraDiscountAmount(extra, subtotal) {
  if (!extra) return 0;
  if (extra.type === 'pct' && !(Number.isFinite(extra.value) && extra.value > 0 && extra.value <= 100)) {
    throw new Error('Descuento extra inválido');
  }
  if (extra.type === 'amount' && !(Number.isFinite(extra.value) && extra.value >= 0)) {
    throw new Error('Descuento extra inválido');
  }
  if (subtotal <= 0) return 0;
  if (extra.type === 'pct') return round2(subtotal * extra.value / 100);
  if (extra.type === 'amount') return round2(Math.min(extra.value, subtotal));
  throw new Error(`Tipo de descuento inválido: ${extra.type}`);
}

export function computeTotals({
  lines, payments, methodsById, extraDiscount = null, shippingAmount = 0, homeServiceAmount = 0, giftValue = 0,
}) {
  if (giftValue > 0) {
    const g = differenceTotals({ lines, payments, methodsById, extraDiscount, shippingAmount, homeServiceAmount, back: giftValue });
    const { products, paymentPct, paymentDiscount, shipping, homeService } = g.totals;
    if (g.back > products + 0.001) {
      throw new Error(`Las gift cards suman ${pesos(g.back)} y los productos ${pesos(products)} (el envío no se paga con gift card): agregá productos o quitá una gift card`);
    }
    // En Odoo la gift va dentro del % de descuento de línea (2 decimales), junto
    // con el de medio de pago y el extra. Redondeado para arriba: el cliente
    // nunca paga más que la compra menos la gift.
    const off = g.back + paymentDiscount + g.extraAmount;
    const lineDiscountPct = Math.min(100, Math.ceil(Math.round((off / products) * 1e6) / 100) / 100);
    const goods = round2(products * (1 - lineDiscountPct / 100));
    const collect = round2(goods + shipping + homeService);
    const extra = round2(g.extraAmount);
    return {
      products, paymentPct, paymentDiscount, subtotal: round2(products - paymentDiscount),
      extraDiscount: extra, giftRounding: round2(products - paymentDiscount - extra - g.back - goods), shipping, homeService,
      total: round2(collect + g.back), lineDiscountPct, giftValue: g.back, collect,
    };
  }
  const active = (lines ?? []).filter((l) => l.status !== 'eliminado');
  const products = round2(active.reduce((sum, l) => sum + l.qty * l.basePrice, 0));
  const paymentPct = paymentDiscountPct(payments, methodsById);
  const paymentDiscount = round2(products * paymentPct / 100);
  const subtotal = round2(products - paymentDiscount);
  const extraAmount = extraDiscountAmount(extraDiscount, subtotal);
  const ship = shippingAmount ?? 0;
  if (!Number.isFinite(ship) || ship < 0) throw new Error('Costo de envío inválido');
  const shipping = round2(ship);
  const home = homeServiceAmount ?? 0;
  if (!Number.isFinite(home) || home < 0) throw new Error('Subida al domicilio inválida');
  const homeService = round2(home);
  // Un solo % por línea en Odoo que reproduce la cascada. Odoo guarda el
  // descuento de línea con 2 decimales, así que el total de la app se calcula
  // con ese mismo % para que coincida con el de la factura.
  const extraPct = subtotal > 0 ? extraAmount / subtotal : 0;
  const lineDiscountPct = products > 0 ? round2(100 * (1 - (1 - paymentPct / 100) * (1 - extraPct))) : 0;
  const total = round2(round2(products * (1 - lineDiscountPct / 100)) + shipping + homeService);
  const extra = round2(subtotal - (total - shipping - homeService));
  return { products, paymentPct, paymentDiscount, subtotal, extraDiscount: extra, shipping, homeService, total, lineDiscountPct };
}

// Cambio: lo nuevo se factura completo y la NC de lo que vuelve se aplica a
// esa factura. Los descuentos por medio de pago y el extra van solo sobre la
// diferencia que paga el cliente; se traducen a un único % de línea para
// Odoo, así factura nueva − NC = lo que paga.
export function computeExchangeTotals({
  lines, payments, methodsById, extraDiscount = null, shippingAmount = 0, homeServiceAmount = 0, returnValue = 0,
}) {
  const { back, total, totals } = differenceTotals({
    lines, payments, methodsById, extraDiscount, shippingAmount, homeServiceAmount, back: returnValue,
  });
  const net = round2(total - back);
  const { products, ...rest } = totals;
  return { products, returnValue: back, ...rest, net, collect: Math.max(0, net) };
}

// Núcleo compartido por el cambio y las gift cards: los descuentos por medio
// de pago y el extra van solo sobre la diferencia (productos − lo que vuelve).
function differenceTotals({
  lines, payments, methodsById, extraDiscount, shippingAmount, homeServiceAmount, back: rawBack,
}) {
  const active = (lines ?? []).filter((l) => l.status !== 'eliminado');
  const products = round2(active.reduce((sum, l) => sum + l.qty * l.basePrice, 0));
  const back = round2(rawBack ?? 0);
  if (!Number.isFinite(back) || back < 0) throw new Error('Valor de lo que vuelve inválido');
  const difference = round2(Math.max(0, products - back));
  const paymentPct = difference > 0 ? paymentDiscountPct(payments, methodsById) : 0;
  const paymentDiscount = round2(difference * paymentPct / 100);
  const extraAmount = extraDiscountAmount(extraDiscount, round2(difference - paymentDiscount));
  const ship = shippingAmount ?? 0;
  if (!Number.isFinite(ship) || ship < 0) throw new Error('Costo de envío inválido');
  const home = homeServiceAmount ?? 0;
  if (!Number.isFinite(home) || home < 0) throw new Error('Subida al domicilio inválida');
  const shipping = round2(ship);
  const homeService = round2(home);
  const lineDiscountPct = products > 0 ? round2(100 * (paymentDiscount + extraAmount) / products) : 0;
  const goods = round2(products * (1 - lineDiscountPct / 100));
  const total = round2(goods + shipping + homeService);
  return {
    back, total, extraAmount,
    totals: {
      products, paymentPct, paymentDiscount, subtotal: round2(products - paymentDiscount),
      extraDiscount: round2(products - paymentDiscount - goods), shipping, homeService, total, lineDiscountPct,
    },
  };
}

export const collectOf = (totals) => totals?.collect ?? totals?.total ?? 0;
