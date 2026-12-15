// Confirmar una venta del POS en Odoo: un sale.order por depósito de origen
// (local / Rolón, spike S1b), todos con el equipo del local vendedor y el
// número interno como referencia. Reintentable POR GRUPO: cada pedido creado
// se guarda antes de crear el siguiente, y un reintento reusa los que ya
// existen. Lo que falla después de confirmar (Exhibición, entrega en el acto,
// factura) no deshace la venta: queda un aviso para resolverlo.
import {
  getLocale, getLocales, getSettings, getPaymentMethodsById, originLocationId, resolveOdooPaymentName, paymentJournalId,
  internalInvoiceJournalIdOf, isInternalJournal, isUsdMethod, usdJournalId, USD_METHOD_ID, TRANSFER_METHOD_ID,
} from './posConfig.mjs';
import { principalPayment, isDirectorio, round2 } from './posPricing.mjs';
import { shouldAutoRetry, isConfirming, CONFIRMING_MESSAGE, webTransferItems } from './posLines.mjs';
import * as orders from './posOrders.mjs';
import * as odoo from './posOdoo.mjs';
import { validateTwoStep } from './posDelivery.mjs';
import { withOrderLock } from './feriaDelivery.mjs';
import { getDb } from './firestore.mjs';
import { confirmReturnOrder, defaultReturnDeps, applyCreditNotesStep } from './posReturnsConfirm.mjs';
import { listCustomerCredits } from './posCredits.mjs';
import { paymentsOf, addSessionMovementOnce } from './posCash.mjs';
import { todayArg } from './posReturnsOdoo.mjs';
import { deactivateGiftCards, markGiftCardsUsed, annulOrderReleasingGifts } from './posGiftCardsService.mjs';
import { receiveGiftStock } from './posGiftStock.mjs';
import { hasUnverifiedTransfer, markPickingWarningOn, mpVerifyEnabled } from './posMpService.mjs';

const RETRY_EVERY_MS = 3 * 60 * 1000;

export const isInternal = (order) => order?.invoiceMode === 'internal';
const RETRY_USER = 'Reintento automático';

export function invoicingEnabledFor(locale) {
  return process.env.POS_INVOICING_ENABLED === 'true' && Boolean(locale?.invoiceJournalId);
}

// Asigna los ids de sale.order.line por posición (Odoo los devuelve en el
// orden de creación; las de envío y subida al domicilio, si las hay, van al final).
export function pairOdooLineIds(lines, odooLineIds) {
  const active = lines.filter((l) => l.status !== 'eliminado');
  if (odooLineIds.length < active.length) {
    throw new Error(`Odoo devolvió ${odooLineIds.length} líneas y el pedido tiene ${active.length}`);
  }
  const byLine = new Map(active.map((l, i) => [l.lineId, odooLineIds[i]]));
  return lines.map((l) => (byLine.has(l.lineId) ? { ...l, odooLineId: byLine.get(l.lineId) } : l));
}

const odooIdsOf = (order) => (order.odooOrders?.length
  ? order.odooOrders.map((o) => o.odooOrderId)
  : [order.odooOrderId]).filter(Boolean);

// ---- Factura única para todos los pedidos de la venta ----

const invoiceDeps = () => ({
  findOrderInvoices: odoo.findOrderInvoices, createInvoiceForOrders: odoo.createInvoiceForOrders,
  postInvoice: odoo.postInvoice, markOrderInvoiced: orders.markOrderInvoiced, setInvoiceError: orders.setInvoiceError,
});

// Facturas de venta de cualquiera de los pedidos (sin repetir): una factura
// validada en cualquiera gana siempre y nunca se emite una segunda.
async function invoicesOf(orderIds, deps) {
  const byId = new Map();
  for (const id of orderIds) for (const inv of await deps.findOrderInvoices(id)) byId.set(inv.id, inv);
  return [...byId.values()];
}

// Factura la venta ya confirmada en el diario del local vendedor (el borrador
// toma un diario por defecto; postInvoice lo corrige antes de publicar).
// Nunca tira: el error queda en el pedido y se reintenta desde caja.
// `journalId`: otro diario que el fiscal del local (venta interna: VINTE).
export function invoicePosOrder(order, locale, deps = invoiceDeps(), { journalId = locale.invoiceJournalId } = {}) {
  const orderIds = odooIdsOf(order);
  return withOrderLock(orderIds[0], async () => {
    try {
      let step = odoo.planInvoiceStep(await invoicesOf(orderIds, deps));
      if (step.action === 'create') {
        await deps.createInvoiceForOrders(orderIds);
        step = odoo.planInvoiceStep(await invoicesOf(orderIds, deps));
        if (step.action === 'create') throw new Error('Odoo no creó la factura');
      }
      const invoice = step.action === 'done' ? step.invoice : await deps.postInvoice(step.invoiceId, journalId);
      const saved = { invoiceId: invoice.id, invoiceName: invoice.name };
      await deps.markOrderInvoiced(order.id, saved);
      return { status: 'invoiced', ...saved };
    } catch (err) {
      const error = `La venta está confirmada pero no se pudo facturar: ${err.message}`;
      try {
        await deps.setInvoiceError(order.id, error);
      } catch (saveErr) {
        console.error('[pos] no se pudo guardar el error de facturación:', saveErr.message);
      }
      return { status: 'error', error };
    }
  });
}

// ---- Confirmación ----

function defaultDeps() {
  return {
    // Primero: las claves de la Fase 1 de abajo ganan (son las mismas funciones).
    ...defaultReturnDeps(),
    invoicingEnabled: invoicingEnabledFor,
    creditNoteIdsOf: async (order) => {
      if (!order.creditAllocation?.length) return [];
      const credits = await listCustomerCredits(order.customer.docNumber);
      const used = new Set(order.creditAllocation.map((a) => a.creditId));
      return credits.filter((c) => used.has(c.id)).flatMap((c) => c.creditNoteIds ?? []);
    },
    findOrCreatePosPartner: odoo.findOrCreatePosPartner, findPaymentMethodId: odoo.findPaymentMethodId,
    findProductIdBySku: odoo.findProductIdBySku, createChildPartner: odoo.createChildPartner, findChildPartner: odoo.findChildPartner,
    createSaleOrder: odoo.createSaleOrder, saveOdooOrders: orders.saveOdooOrders,
    webLotsFor: odoo.webLotsFor, markVirtualTransfer: odoo.markVirtualTransfer, saveWebTransfer: orders.saveWebTransfer,
    readOrderLineIds: odoo.readOrderLineIds, saveOdooLineIds: orders.saveOdooLineIds,
    findSaleOrdersByRef: odoo.findSaleOrdersByRef, readOrderStates: odoo.readOrderStates,
    confirmSaleOrder: odoo.confirmSaleOrder,
    markOrderConfirmed: orders.markOrderConfirmed, getOrder: orders.getOrder,
    alignFirstLegMoves: odoo.alignFirstLegMoves, validateTwoStep, writePickingNotes: odoo.writePickingNotes,
    setPickingWarning: odoo.setPickingWarning, markPickingWarningOn: (orderId) => markPickingWarningOn(orderId),
    markLinesDelivered: orders.markLinesDelivered, setOrderWarning: orders.setOrderWarning,
    clearPostConfirmPending: orders.clearPostConfirmPending,
    invoice: (order, locale, options) => invoicePosOrder(order, locale, undefined, options),
    readInvoiceResidual: odoo.readInvoiceResidual, registerInvoicePayment: odoo.registerInvoicePayment,
    findDirectPaymentMethodLineId: odoo.findDirectPaymentMethodLineId, addSessionMovementOnce,
    // Cobro en dólares: cotización de Odoo, vuelto en pesos y cuenta de diferencias de cambio.
    readOdooUsdRate: (date) => odoo.readOdooUsdRate(date), writeOdooUsdRate: (date, rate) => odoo.writeOdooUsdRate(date, rate),
    registerChangePayment: (vals) => odoo.registerChangePayment(vals), findAccountIdsByCode: (codes) => odoo.findAccountIdsByCode(codes),
    saveOdooPayments: orders.saveOdooPayments, saveOdooRefund: orders.saveOdooRefund,
    claimOrderForConfirm: orders.claimOrderForConfirm, checkMpForOrder: (id) => orders.checkMpForOrder(id), markOrderError: orders.markOrderError, loadCtx,
    deactivateGiftCards: (order) => deactivateGiftCards(order), markGiftCardsUsed: (order) => markGiftCardsUsed(order),
    receiveGiftStock: (odooOrderId, productIds) => receiveGiftStock(odooOrderId, productIds),
  };
}

// Contacto de entrega del pedido de un grupo: envío → dirección del cliente;
// retiro → "Retira en Local X"; todo "ahora" → ninguno (el propio cliente, se manda igual para que Odoo no
// elija un contacto de entrega viejo).
// Reusa el contacto hijo del cliente si ya existe con los mismos datos.
async function childPartnerFor(vals, keys, deps) {
  return (await deps.findChildPartner(vals, keys)) ?? deps.createChildPartner(vals);
}

async function shippingPartnerFor(groupLines, order, partnerId, ctx, deps) {
  const kind = odoo.shippingPartnerKindFor(groupLines);
  if (kind === 'envio') {
    return childPartnerFor(odoo.buildShippingPartnerVals(partnerId, order.customer.name, order.shipping),
      ['name', 'street', 'street2', 'city', 'zip'], deps);
  }
  if (kind !== 'pickup') return null;
  const pickup = groupLines.find((l) => odoo.pickupLabelFor(l, ctx.locale, ctx.locales));
  const label = odoo.pickupLabelFor(pickup, ctx.locale, ctx.locales);
  const address = pickup.delivery === 'retira_otro_local'
    ? ctx.locales.find((l) => l.id === pickup.pickupLocalId)?.address
    : pickup.delivery === 'retira_local' ? ctx.locale.address : '';
  return childPartnerFor(odoo.buildPickupPartnerVals(partnerId, order.customer.name, label, address), ['name', 'street'], deps);
}

// Lista de precios del sale.order según la del pedido (los precios de línea
// van fijos desde la app; la lista queda para reportes en Odoo).
export function odooPricelistId(order, settings) {
  const byList = { decoradora: settings.decoradoraPricelistId, directorio: settings.directorioPricelistId };
  return byList[order.priceList] || settings.orderPricelistId || undefined;
}

// El medio de Odoo nunca es "saldo": manda el principal de los pagos reales;
// si se pagó todo con saldo, el medio configurado en Ajustes.
async function paymentMethodIdFor(order, ctx, deps) {
  const real = order.payments.filter((p) => p.methodId !== 'saldo');
  let odooPaymentName;
  if (real.length) {
    const principal = principalPayment(real, ctx.methodsById);
    odooPaymentName = resolveOdooPaymentName(ctx.methodsById.get(principal.methodId), principal.detailId);
  } else {
    odooPaymentName = ctx.settings.creditOdooPaymentName;
    if (!odooPaymentName) throw new Error('Configurá en Ajustes el medio de Odoo para ventas pagadas con saldo a favor');
  }
  const paymentMethodId = await deps.findPaymentMethodId(odooPaymentName);
  if (!paymentMethodId) throw new Error(`Medio de pago no encontrado en Odoo: "${odooPaymentName}"`);
  return paymentMethodId;
}

// 0. Stock web: el local no descuenta directo de EC/Stock. Antes de crear
// nada se traslada a RL/Stock (mismo depósito físico, se valida solo) y la
// línea sale de Rolón. Reintentable: se busca por origen antes de crear otro.
// Si no queda validado, no se confirma nada. Odoo exige motivo y bultos para
// validar: es un traslado sin cajas (mismo depósito físico).
export const WEB_TRANSFER_REASON = 'reasignacion_venta'; // "Reasignación de stock para venta desde local"

export async function moveWebStockToRolon(order, ctx, deps) {
  const items = webTransferItems(order.lines);
  if (!items.length || order.webTransfer?.state === 'done') return order.webTransfer ?? null;
  const origin = `${order.number} web a Rolón`;
  let picking = await deps.findPickingByOrigin(origin);
  if (picking?.state !== 'done') {
    picking ??= await deps.createInternalTransfer({
      pickingTypeId: ctx.settings.webTransferPickingTypeId, fromLocationId: ctx.settings.web.locationId,
      toLocationId: ctx.settings.rolon.locationId, items, origin,
    });
    await deps.markVirtualTransfer(picking.id, WEB_TRANSFER_REASON);
    const lots = await deps.webLotsFor(items.map((i) => i.productId), ctx.settings.web.locationId);
    picking = await deps.validatePicking(picking.id, lots);
    if (picking.state !== 'done') throw new Error(`El traslado ${picking.name} de web a Rolón no quedó validado: validalo en Odoo y reintentá`);
  }
  const saved = { id: picking.id, name: picking.name, state: picking.state };
  await deps.saveWebTransfer(order.id, saved);
  return saved;
}

// Los pedidos de Odoo de la venta. Puro. Las gift cards ya están en el % de
// descuento de línea de totals; van además como línea GFT en −1 a $0.
export const planOrdersFor = (order, ctx, { shippingProductId = null, homeServiceProductId = null } = {}) => odoo.planOdooOrders({
  lines: order.lines, totals: order.totals, locale: ctx.locale, settings: ctx.settings, shippingProductId, homeServiceProductId,
  internal: isInternal(order), giftCards: order.giftCards,
});

export async function confirmPosOrder(order, user, ctx, deps = defaultDeps()) {
  const odooOrders = (order.odooOrders ?? []).map((o) => ({ ...o }));
  // Un pedido en Odoo sin el detalle por grupo no se sabe a qué grupo
  // corresponde: crear otro podría duplicar la venta.
  if (order.odooOrderId && !odooOrders.length) {
    throw new Error(`El pedido ya existe en Odoo (id ${order.odooOrderId}) sin detalle por depósito: resolvelo en Odoo`);
  }
  const existingFor = (group) => odooOrders.find((o) => o.group === group && o.odooOrderId);

  await moveWebStockToRolon(order, ctx, deps);
  const partnerId = await deps.findOrCreatePosPartner(order.customer);
  const pending = planOrdersFor(order, ctx)
    .filter((g) => !existingFor(g.group));
  let paymentMethodId = null;
  let shippingProductId = null;
  let homeServiceProductId = null;
  if (pending.length) {
    // Un cambio con neto <= 0 no tiene pagos: el pedido va sin medio de pago
    // (buildSaleOrderPayload omite payment_method_ids si es null).
    // Directorio tampoco: no se cobra en el momento.
    paymentMethodId = !isDirectorio(order) && (order.payments.length || ctx.settings.creditOdooPaymentName)
      ? await paymentMethodIdFor(order, ctx, deps) : null;
    if (order.totals.shipping > 0) {
      shippingProductId = await deps.findProductIdBySku(ctx.settings.shippingProductSku);
      if (!shippingProductId) throw new Error(`Producto de envío no encontrado en Odoo: ${ctx.settings.shippingProductSku}`);
    }
    if (order.totals.homeService > 0) {
      homeServiceProductId = await deps.findProductIdBySku(ctx.settings.homeServiceSku);
      if (!homeServiceProductId) throw new Error(`Producto de subida al domicilio no encontrado en Odoo: ${ctx.settings.homeServiceSku}`);
    }
  }
  const plan = planOrdersFor(order, ctx, { shippingProductId, homeServiceProductId });

  // 1. Un pedido por grupo, en orden; cada uno se guarda ANTES de seguir.
  // Antes de crear se busca en Odoo (solo lectura) por referencia + depósito
  // + equipo: si un intento anterior lo creó pero la respuesta se perdió (o
  // falló el guardado en la app), se adopta ese en vez de crear otro.
  for (const group of plan) {
    if (existingFor(group.group)) continue;
    const found = await deps.findSaleOrdersByRef({ clientOrderRef: order.number, warehouseId: group.warehouseId, teamId: ctx.locale.teamId });
    if (found.length > 1) {
      throw new Error(`Hay ${found.length} pedidos en Odoo para ${order.number} en el mismo depósito (${found.map((o) => o.name).join(', ')}): cancelá los que sobran en Odoo y reintentá`);
    }
    let odooOrderId = found[0]?.id;
    if (!odooOrderId) {
      const partnerShippingId = await shippingPartnerFor(group.lines, order, partnerId, ctx, deps);
      const vals = odoo.buildSaleOrderPayload({
        partnerId, pricelistId: odooPricelistId(order, ctx.settings), teamId: ctx.locale.teamId, paymentMethodId,
        warehouseId: group.warehouseId, partnerShippingId: partnerShippingId ?? partnerId, clientOrderRef: order.number, lines: group.odooLines,
        note: odoo.orderNoteFor(group.lines, order, ctx.locale, ctx.locales),
      });
      if (!vals.pricelist_id) delete vals.pricelist_id;
      odooOrderId = await deps.createSaleOrder(vals);
    }
    odooOrders.push({ group: group.group, odooOrderId, odooOrderName: null });
    await deps.saveOdooOrders(order.id, odooOrders.map((o) => ({ ...o })));
  }

  // 2. Ids de línea de Odoo, por grupo.
  let lines = order.lines;
  let paired = false;
  for (const group of plan) {
    const groupLines = lines.filter((l) => group.lines.some((g) => g.lineId === l.lineId));
    if (!groupLines.some((l) => !l.odooLineId)) continue;
    const groupPaired = pairOdooLineIds(groupLines, await deps.readOrderLineIds(existingFor(group.group).odooOrderId));
    const byLine = new Map(groupPaired.map((l) => [l.lineId, l.odooLineId]));
    lines = lines.map((l) => (byLine.has(l.lineId) ? { ...l, odooLineId: byLine.get(l.lineId) } : l));
    paired = true;
  }
  if (paired) await deps.saveOdooLineIds(order.id, lines);

  // 3. Confirmar los que siguen en presupuesto. action_confirm falla sobre un
  // pedido bloqueado/cancelado y re-confirmar pisa la fecha: se mira el estado.
  const states = new Map((await deps.readOrderStates(odooOrders.map((o) => o.odooOrderId))).map((s) => [s.id, s]));
  for (const o of odooOrders) {
    const state = states.get(o.odooOrderId);
    if (!state) throw new Error(`El pedido ${o.odooOrderId} no existe en Odoo: resolvelo en Odoo`);
    if (state.state === 'cancel') throw new Error(`El pedido ${state.name} está cancelado en Odoo: resolvelo en Odoo`);
  }
  for (const o of odooOrders) {
    const state = states.get(o.odooOrderId);
    if (['draft', 'sent'].includes(state.state)) await deps.confirmSaleOrder(o.odooOrderId);
    o.odooOrderName = state.name;
  }
  // markOrderConfirmed deja postConfirmPending: true hasta que terminen los
  // pasos de después (si el proceso se corta, el próximo reclamo los corre).
  await deps.markOrderConfirmed(order.id, { odooOrders: odooOrders.map((o) => ({ ...o })), user });
  // Gift cards: la reserva pasa a usada. Si falla, la venta igual queda (el cupón ya está desactivado).
  if (order.giftCards?.length) {
    try {
      await deps.markGiftCardsUsed(order);
    } catch (err) {
      console.warn(`[pos] ${order.number}: no se pudieron marcar como usadas las gift cards: ${err.message}`);
    }
  }
  await runPostConfirmSteps({ ...order, lines, odooOrders, odooOrderId: odooOrders[0].odooOrderId }, user, ctx, deps);
  return deps.getOrder(order.id);
}

// Pasos después de confirmar (Exhibición, entrega en el acto, factura). Son
// reintentables: el re-apuntado se vuelve a planificar, lo ya entregado no se
// repite y la factura no se duplica. Los errores quedan como aviso.
export async function runPostConfirmSteps(order, user, ctx, deps = defaultDeps()) {
  const { lines, odooOrders } = order;
  const localOrderId = odooOrders.find((o) => o.group === 'local')?.odooOrderId ?? null;
  const { local } = odoo.splitByOrigin(lines);
  const warnings = [];

  // 3b. Nota de entrega en los remitos (Odoo no la copia del pedido). Reescribirla es inofensivo.
  if (deps.writePickingNotes) {
    const byGroup = odoo.splitByOrigin(lines);
    for (const o of odooOrders) {
      const note = odoo.orderNoteFor(byGroup[o.group] ?? [], order, ctx.locale, ctx.locales);
      if (!note) continue;
      try {
        await deps.writePickingNotes(o.odooOrderId, note);
      } catch (err) {
        warnings.push(`No se pudo escribir la nota de entrega en los remitos de ${o.odooOrderName ?? o.odooOrderId} (${err.message}): agregala en Odoo`);
      }
    }
  }

  // 3c. Transferencia sin acreditar: aviso a logística en los remitos (después
  // de la nota de entrega, que la reescribe). La tarea de Mercado Pago lo saca:
  // primero se anota en la venta (pickingWarningOn) para que lo saque seguro.
  if (deps.setPickingWarning && mpVerifyEnabled() && hasUnverifiedTransfer(order.mp)) {
    const names = odooOrders.map((o) => o.odooOrderName).filter(Boolean);
    try {
      if (deps.markPickingWarningOn) await deps.markPickingWarningOn(order.id);
      await deps.setPickingWarning(names, true);
    } catch (err) {
      warnings.push(`No se pudo poner "${odoo.PICKING_WARNING}" en los remitos de ${names.join(', ')} (${err.message}): agregalo en Odoo`);
    }
  }

  // 4. Exhibición: el PICK tiene que salir de la exhibición, no del Stock.
  const exhibicion = local.filter((l) => l.origin === 'exhibicion');
  let exhibicionAligned = true;
  if (localOrderId && exhibicion.length) {
    try {
      await deps.alignFirstLegMoves(exhibicion.map((l) => ({
        odooLineId: l.odooLineId, locationId: originLocationId(ctx.locale, ctx.settings, l.origin),
      })));
    } catch (err) {
      exhibicionAligned = false;
      warnings.push(`No se pudo apuntar el PICK a Exhibición (${err.message}): corregilo en Odoo`);
    }
  }

  // 5. "Se lo lleva ahora": PICK y OUT validados en el acto. Si Exhibición no
  // quedó apuntada, esas líneas no se validan (saldrían del Stock).
  let ahora = local.filter((l) => l.delivery === 'ahora' && l.status === 'activo');
  if (!exhibicionAligned) {
    const skipped = ahora.filter((l) => l.origin === 'exhibicion');
    if (skipped.length) {
      warnings.push(`${skipped.map((l) => l.sku).join(', ')} no se validó en el acto porque el PICK no quedó en Exhibición: validá PICK y OUT en Odoo`);
      ahora = ahora.filter((l) => l.origin !== 'exhibicion');
    }
  }
  if (localOrderId && ahora.length) {
    try {
      await deps.validateTwoStep(localOrderId, ahora.map((l) => ({
        odooLineId: l.odooLineId, qty: l.qty, locationId: originLocationId(ctx.locale, ctx.settings, l.origin),
      })));
      await deps.markLinesDelivered(order.id, ahora.map((l) => l.lineId), user);
    } catch (err) {
      warnings.push(`Venta confirmada, pero no se pudo validar la entrega en el acto (${err.message}): validá PICK y OUT en Odoo`);
    }
  }
  // Gift cards: la línea GFT en −1 las devuelve al stock del local (primer pedido). Reintentable.
  const giftProductIds = [...new Set((order.giftCards ?? []).map((g) => g.productId).filter(Boolean))];
  const giftOrderId = odooOrders[0]?.odooOrderId;
  if (giftProductIds.length && giftOrderId && deps.receiveGiftStock) {
    try {
      await deps.receiveGiftStock(giftOrderId, giftProductIds);
    } catch (err) {
      warnings.push(`No se pudo ingresar la gift card al stock (${err.message}): validá la devolución en Odoo`);
    }
  }
  if (warnings.length) await deps.setOrderWarning(order.id, warnings.join(' · '));

  // 6. Factura (nunca tira) y 7. aplicación de NC de lo que vuelve / saldos usados.
  let invoiceId = order.invoiceId ?? null;
  // Fiscal: con la facturación del local habilitada. Interna (diario de venta interna del local): no va a ARCA, siempre.
  const internalJournalId = isInternal(order) ? internalInvoiceJournalIdOf(ctx.locale, ctx.settings) : null;
  const fiscal = order.wantsInvoice && !isInternal(order) && invoicingEnabledFor(ctx.locale);
  if (!order.invoiceName && (fiscal || internalJournalId)) {
    const result = await deps.invoice(order, ctx.locale, internalJournalId ? { journalId: internalJournalId } : undefined);
    if (result?.status === 'invoiced') invoiceId = result.invoiceId;
  }
  if (invoiceId && deps.creditNoteIdsOf) {
    // Nunca tira: cualquier error queda como aviso y igual se cierra el pendiente.
    let ncWarnings;
    try {
      const own = Object.values(order.returnSteps?.creditNotes ?? {}).filter((n) => n.state === 'posted').map((n) => n.id);
      ncWarnings = await applyCreditNotesStep(order, invoiceId, { own, saldo: await deps.creditNoteIdsOf(order) }, deps);
    } catch (err) {
      ncWarnings = [`No se pudieron aplicar las notas de crédito a la factura (${err.message}): aplicalas en Odoo`];
    }
    if (ncWarnings.length) {
      warnings.push(...ncWarnings);
      try {
        await deps.setOrderWarning(order.id, warnings.join(' · '));
      } catch (err) {
        console.error('[pos] no se pudo guardar el aviso de notas de crédito:', err.message);
      }
    }
  }
  // 7b. Cambio de una compra sin factura que se factura: la plata de la compra
  // original está en la caja sin factura y ahora respalda una venta facturada.
  if (invoiceId && deps.addSessionMovementOnce && order.cashSessionId) {
    const amount = cambioTransferAmount(order, ctx);
    if (amount > 0) {
      try {
        await deps.addSessionMovementOnce(order.cashSessionId, {
          id: `cambio-${order.id}`, type: 'traspaso', direction: 'a_fiscal', amount,
          concept: `Cambio ${order.number}: compra sin factura pasada a factura`, at: new Date(), by: user,
        });
      } catch (err) {
        warnings.push(`No se pudo registrar el movimiento de caja sin factura a con factura (${err.message}): cargalo a mano en la caja`);
        try {
          await deps.setOrderWarning(order.id, warnings.join(' · '));
        } catch (e) {
          console.error('[pos] no se pudo guardar el aviso del movimiento entre cajas:', e.message);
        }
      }
    }
  }
  // 8. Cobro registrado en la factura (queda paga). Después de las NC: lo
  // abierto ya es solo lo que se cobró.
  if (invoiceId && deps.registerInvoicePayment) {
    const payWarnings = await payInvoiceStep(order, invoiceId, ctx, deps);
    if (payWarnings.length) {
      try {
        await deps.setOrderWarning(order.id, [...warnings, ...payWarnings].join(' · '));
      } catch (err) {
        console.error('[pos] no se pudo guardar el aviso del cobro:', err.message);
      }
    }
  }
  // 9. Cambio que devuelve plata en efectivo: lo que queda abierto de las NC
  // (ya aplicadas a la factura nueva) se paga desde la caja.
  if (deps.saveOdooRefund) {
    const refundWarnings = await refundCashStep(order, ctx, deps);
    if (refundWarnings.length) {
      warnings.push(...refundWarnings);
      try {
        await deps.setOrderWarning(order.id, warnings.join(' · '));
      } catch (err) {
        console.error('[pos] no se pudo guardar el aviso del reintegro:', err.message);
      }
    }
  }
  await deps.clearPostConfirmPending(order.id);
}

// Cambio que se confirma con factura y devuelve algo comprado sin factura: lo
// que vuelve de compras sin factura, hasta lo que se aplica a la factura nueva
// (total = lo que vuelve + el neto). Aprobado por administración el 02/12. Puro.
export function cambioTransferAmount(order, { locales, settings }) {
  if (!order.wantsInvoice || isInternal(order)) return 0;
  const internalValue = round2((order.returnLines ?? [])
    .filter((l) => l.invoiceId && isInternalJournal(l.invoiceJournalId, locales, settings))
    .reduce((s, l) => s + l.qty * l.unitValue, 0));
  if (internalValue <= 0) return 0;
  const invoiceTotal = round2((order.totals?.returnValue ?? 0) + (order.totals?.net ?? 0));
  return round2(Math.max(0, Math.min(internalValue, invoiceTotal)));
}

// Cobros a registrar en la factura: uno por medio real (el saldo a favor ya
// está en la NC aplicada), con el diario de Odoo del medio. Efectivo USD: en
// dólares (`amount` en USD, `pesos` lo aplicado), al diario de dólares según
// el modo, con el vuelto en pesos (`change`), siempre al final: así cierra la
// factura con la diferencia de cambio aunque el cajero lo haya cargado primero. Puro.
// Transferencias: puede haber varias, cada una con su clave `transferencia:#n`
// (n = 1, 2… en el orden de la venta) y su nombre ("Transferencia 2"), así el
// memo es único en la venta.
export function planInvoicePayments(order, methodsById, locale, settings) {
  let transfers = 0;
  const numbered = paymentsOf(order).map((p) => ({ ...p, n: p.methodId === TRANSFER_METHOD_ID ? ++transfers : null }));
  const plan = numbered.filter((p) => p.methodId !== 'saldo' && p.amount > 0).map(({ n, ...p }) => {
    const method = methodsById.get(p.methodId);
    if (isUsdMethod(method) || p.methodId === USD_METHOD_ID) {
      const raw = (order.payments ?? []).find((x) => x.methodId === p.methodId) ?? {};
      return {
        key: `${p.methodId}:`, label: method?.label ?? p.methodId,
        journalId: settings?.usdJournals ? usdJournalId(order, settings) : null, currencyId: odoo.USD_CURRENCY_ID,
        amount: round2(raw.usd ?? 0), pesos: round2(p.amount), change: raw.change ?? 0,
      };
    }
    const label = method?.label ?? p.methodId;
    return {
      key: n ? `${p.methodId}:#${n}` : `${p.methodId}:${p.detailId ?? ''}`, label: n > 1 ? `${label} ${n}` : label,
      // Venta interna: todo a la Caja Interna del local.
      journalId: isInternal(order) ? locale?.internalCashJournalId ?? null : paymentJournalId(method, locale), amount: round2(p.amount),
      ...(p.operationNumber ? { operationNumber: p.operationNumber } : {}),
    };
  });
  return [...plan.filter((p) => !p.currencyId), ...plan.filter((p) => p.currencyId)];
}

// Registra los cobros que falten (`odooPayments` del pedido: un reintento no
// los repite). Nunca pasa de lo abierto de la factura; el último cubre una
// diferencia de redondeo de hasta $ 1. Nunca tira: devuelve avisos.
// Memo del pago en Odoo: venta, medio y, si hay, n° de operación de Mercado
// Pago (para encontrarlo contra la línea "Cobro <n°>" del extracto).
const paymentMemo = (order, p) => `${order.number} · ${p.label}${p.operationNumber ? ` · op ${p.operationNumber}` : ''}`;

// Cobro directo a la caja (sin Recibos pendientes). Si una caja del local no lo
// tiene configurado en Odoo, o no se pudo leer, el cobro se registra como antes
// y se avisa. Nunca tira.
async function directLineFor(p, locale, deps, warnings) {
  if (!deps.findDirectPaymentMethodLineId) return null;
  let id = null;
  try {
    id = await deps.findDirectPaymentMethodLineId(p.journalId);
  } catch {
    id = null;
  }
  const box = p.journalId === locale?.internalCashJournalId ? 'sin factura' : p.journalId === locale?.cashJournalId ? 'con factura' : null;
  if (!id && box) warnings.push(`${p.label}: la caja ${box} del local en Odoo (diario ${p.journalId}) no tiene cobro directo; el cobro quedó en Recibos pendientes`);
  return id;
}

// ---- Cobro en dólares ----
const usdDateText = (date) => (/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') ? date.split('-').reverse().join('/') : String(date));
const usdManualWarning = (p, fx) => `${p.label}: la cotización de Odoo del ${usdDateText(fx?.date)} no es la de la venta (${fx?.rate}): registrá el cobro en dólares a mano${p.change > 0 ? ` y el vuelto de ${pesosText(p.change)}` : ''}`;

// ¿Odoo tiene para el día de la venta la misma cotización? Si no tiene ninguna,
// la escribe. Nunca tira.
async function odooRateMatches(fx, deps) {
  if (!fx?.date || !fx?.rate) return false;
  try {
    let rate = await deps.readOdooUsdRate(fx.date);
    if (rate == null) {
      await deps.writeOdooUsdRate(fx.date, fx.rate);
      rate = fx.rate;
    }
    return Math.abs(Number(rate) - fx.rate) < 0.005;
  } catch {
    return false;
  }
}

// Cuenta de Diferencias de cambio (Ajustes) → id en Odoo, o null.
async function fxWriteoffAccountId(ctx, deps) {
  const code = ctx.settings?.fxWriteoffAccountCode;
  if (!code || !deps.findAccountIdsByCode) return null;
  return (await deps.findAccountIdsByCode([code]))[code] ?? null;
}

// Cobro USD en el diario de dólares (fecha y cotización de la venta) y, si hubo,
// el vuelto en pesos desde la caja de pesos del modo. `state` = { residual, done }
// (lo abierto en pesos y lo ya registrado —un reintento no repite nada—). Va
// último: los cobros en pesos ya están registrados.
async function payUsdStep(order, invoiceId, p, state, ctx, deps, warnings) {
  const fx = order.fx;
  const date = fx?.date ?? todayArg();
  if (!state.done[p.key] && p.amount < 0.01) return;
  // Factura ya cerrada sin el cobro USD guardado (llegó a Odoo y se cortó antes
  // de guardarlo): no se repite, pero el vuelto sigue (se busca antes de crearlo).
  if (!state.done[p.key] && state.residual < 0.01 && !(p.change > 0)) return;
  if (!state.done[p.key] && state.residual >= 0.01) {
    if (!p.journalId) {
      warnings.push(`${p.label} no tiene diario de cobro en Ajustes → diarios de dólares: registrá el cobro en Odoo`);
      return;
    }
    if (!(await odooRateMatches(fx, deps))) {
      warnings.push(usdManualWarning(p, fx));
      return;
    }
    // Lo que queda en pesos después del cobro (negativo: sobra).
    const left = round2(state.residual - p.amount * fx.rate);
    let writeoff = null;
    // La diferencia de cambio cierra la factura (los cobros en pesos ya se registraron).
    if (!(p.change > 0) && Math.abs(left) >= 0.01 && Math.abs(left) <= round2(fx.rate * 0.01)) {
      const accountId = await fxWriteoffAccountId(ctx, deps);
      if (accountId) writeoff = { accountId, label: 'Diferencia de cambio USD' };
      else warnings.push(`${p.label}: no se encontró en Odoo la cuenta de diferencias de cambio (${ctx.settings?.fxWriteoffAccountCode}): la diferencia de ${pesosText(Math.abs(left))} quedó abierta en la factura`);
    }
    const paymentMethodLineId = await directLineFor(p, ctx.locale, deps, warnings);
    const paymentId = await deps.registerInvoicePayment(invoiceId, {
      journalId: p.journalId, currencyId: p.currencyId, amount: p.amount, date, memo: paymentMemo(order, p), paymentMethodLineId, writeoff,
    });
    state.done[p.key] = { journalId: p.journalId, currencyId: p.currencyId, amount: p.amount, pesos: p.pesos, paymentId: paymentId ?? null };
    await deps.saveOdooPayments(order.id, state.done);
    state.residual = writeoff ? 0 : Math.max(0, left);
  }
  if (!(p.change > 0) || state.done.vuelto) return;
  const box = isInternal(order) ? 'internal' : 'fiscal';
  const journalId = box === 'internal' ? ctx.locale?.internalCashJournalId : ctx.locale?.cashJournalId;
  if (!journalId) {
    warnings.push(`Vuelto en pesos: el local no tiene la ${BOX_LABEL[box]} configurada: cargá el vuelto de ${pesosText(p.change)} a mano en Odoo`);
    return;
  }
  let lineId = null;
  try {
    lineId = await deps.findDirectPaymentMethodLineId(journalId, 'outbound');
  } catch {
    lineId = null;
  }
  if (!lineId) warnings.push(`Vuelto en pesos: la ${BOX_LABEL[box]} del local en Odoo (diario ${journalId}) no tiene pago directo; quedó en Pagos pendientes`);
  const changeId = await deps.registerChangePayment({
    partnerId: null, journalId, amount: p.change, date, memo: `${order.number} · Vuelto en pesos`, paymentMethodLineId: lineId, invoiceId,
  });
  state.done.vuelto = { journalId, amount: p.change, paymentId: changeId };
  await deps.saveOdooPayments(order.id, state.done);
}

// Ventas anteriores a las varias transferencias guardaron el cobro como
// `transferencia:`: es el de `transferencia:#1` (no se repite).
const LEGACY_TRANSFER_KEY = `${TRANSFER_METHOD_ID}:`;
// Cobro de Odoo de una clave de `odooPayments`, con ese alias. Lo usan también
// la verificación y la conciliación de Mercado Pago.
export const odooPaymentOf = (done, key) => done?.[key]
  ?? (key === `${TRANSFER_METHOD_ID}:#1` ? done?.[LEGACY_TRANSFER_KEY] : undefined);
const isPaid = (done, key) => !!odooPaymentOf(done, key);

export async function payInvoiceStep(order, invoiceId, ctx, deps) {
  const warnings = [];
  const done = { ...(order.odooPayments ?? {}) };
  try {
    const plan = planInvoicePayments(order, ctx.methodsById, ctx.locale, ctx.settings)
      .filter((p) => !isPaid(done, p.key) || (p.currencyId && p.change > 0 && !done.vuelto));
    if (!plan.length) return warnings;
    let residual = round2(await deps.readInvoiceResidual(invoiceId));
    for (const [i, p] of plan.entries()) {
      if (p.currencyId) {
        const state = { residual, done };
        await payUsdStep(order, invoiceId, p, state, ctx, deps, warnings);
        residual = round2(state.residual);
        continue;
      }
      if (residual < 0.01) break;
      if (!p.journalId) {
        warnings.push(`${p.label} no tiene diario de cobro en Admin → Medios de pago: registrá el cobro en Odoo`);
        continue;
      }
      const last = i === plan.length - 1;
      const amount = last && Math.abs(residual - p.amount) <= 1 ? residual : Math.min(p.amount, residual);
      const paymentMethodLineId = await directLineFor(p, ctx.locale, deps, warnings);
      const paymentId = await deps.registerInvoicePayment(invoiceId, { journalId: p.journalId, amount, date: todayArg(), memo: paymentMemo(order, p), paymentMethodLineId });
      done[p.key] = { journalId: p.journalId, amount, paymentId: paymentId ?? null };
      await deps.saveOdooPayments(order.id, done);
      residual = round2(residual - amount);
    }
  } catch (err) {
    warnings.push(`No se pudo registrar el cobro en Odoo (${err.message}): registralo a mano en la factura`);
  }
  return warnings;
}

// Reintegro en efectivo (aprobado 02/12): sale de la caja según la compra.
// Todo lo que vuelve con ticket de venta interna → caja sin factura; con
// factura, mezcla o sin ticket → caja con factura. Puro.
export function refundBoxOf(order, { locales, settings }) {
  const ticketed = (order.returnLines ?? []).filter((l) => l.invoiceId);
  return ticketed.length && ticketed.every((l) => isInternalJournal(l.invoiceJournalId, locales, settings)) ? 'internal' : 'fiscal';
}

const cashRefundOf = (order) => round2((order.refund?.cashBack ?? []).filter((r) => r.methodId === 'efectivo').reduce((s, r) => s + r.amount, 0));
const pesosText = (n) => `$ ${Number(n).toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
const BOX_LABEL = { internal: 'caja sin factura', fiscal: 'caja con factura' };

// Paga en Odoo las NC de la devolución con la plata que sale de la caja (pago
// saliente directo, sin Pagos pendientes), hasta lo devuelto en efectivo y lo
// abierto de cada NC (un reintento no repite). Lo que no tiene NC queda para
// cargar a mano. Guarda la caja primero: el resumen de la caja la usa aunque
// Odoo falle. Nunca tira: devuelve avisos.
export async function refundCashStep(order, ctx, deps) {
  const amount = cashRefundOf(order);
  if (amount <= 0) return [];
  const box = order.odooRefund?.box ?? refundBoxOf(order, ctx);
  const state = { box, payments: { ...(order.odooRefund?.payments ?? {}) }, unregistered: order.odooRefund?.unregistered ?? amount };
  const warnings = [];
  try {
    await deps.saveOdooRefund(order.id, state);
    const journalId = box === 'internal' ? ctx.locale?.internalCashJournalId : ctx.locale?.cashJournalId;
    if (!journalId) throw new Error(`el local no tiene la ${BOX_LABEL[box]} configurada`);
    const paid = () => round2(Object.values(state.payments).reduce((s, n) => s + n, 0));
    const ncIds = Object.values(order.returnSteps?.creditNotes ?? {}).filter((n) => n.state === 'posted').map((n) => n.id);
    if (amount - paid() >= 0.01 && ncIds.length) {
      const residuals = await deps.readMoveResiduals(ncIds);
      let lineId = null;
      try {
        lineId = await deps.findDirectPaymentMethodLineId(journalId, 'outbound');
      } catch {
        lineId = null;
      }
      if (!lineId) warnings.push(`Reintegro: la ${BOX_LABEL[box]} del local en Odoo (diario ${journalId}) no tiene pago directo; quedó en Pagos pendientes`);
      for (const ncId of ncIds) {
        const left = round2(amount - paid());
        const pay = round2(Math.min(left, residuals.get(ncId)?.residual ?? 0));
        if (pay < 0.01) continue;
        await deps.registerInvoicePayment(ncId, { journalId, amount: pay, date: todayArg(), memo: `${order.number} · Reintegro en efectivo`, paymentMethodLineId: lineId });
        state.payments[ncId] = round2((state.payments[ncId] ?? 0) + pay);
        state.unregistered = round2(amount - paid());
        await deps.saveOdooRefund(order.id, state);
      }
    }
    state.unregistered = round2(amount - paid());
    await deps.saveOdooRefund(order.id, state);
    if (state.unregistered >= 0.01) warnings.push(`Reintegro en efectivo: ${pesosText(state.unregistered)} sin nota de crédito para pagar en Odoo: cargalo a mano (sale de la ${BOX_LABEL[box]})`);
  } catch (err) {
    warnings.push(`No se pudo registrar el reintegro en efectivo en Odoo (${err?.message ?? err}): cargalo a mano (sale de la ${BOX_LABEL[box]})`);
  }
  return warnings;
}

// "Reintentar factura" en caja: después de facturar, registra el cobro.
export async function payInvoiceAfterRetry(orderId, deps = defaultDeps()) {
  const order = await orders.getOrder(orderId);
  if (!order.invoiceId) return order;
  const warnings = await payInvoiceStep(order, order.invoiceId, await loadCtx(order.localId), deps);
  if (warnings.length) await deps.setOrderWarning(order.id, [order.warning, ...warnings].filter(Boolean).join(' · '));
  return orders.getOrder(orderId);
}

async function loadCtx(localId) {
  const [locale, locales, settings, methodsById] = await Promise.all([
    getLocale(localId), getLocales(), getSettings(), getPaymentMethodsById(),
  ]);
  return { locale, locales, settings, methodsById };
}

// `acceptPendingTransfer`: la caja confirma igual con una transferencia que
// todavía no aparece en Mercado Pago (queda pendiente de acreditación).
export async function claimAndConfirmPos(orderId, user, deps = defaultDeps(), { acceptPendingTransfer = false } = {}) {
  let claim;
  try {
    // Mercado Pago se consulta antes de la transacción del reclamo (que solo valida y liga).
    const mp = deps.checkMpForOrder && mpVerifyEnabled() ? (await deps.checkMpForOrder(orderId)).results : undefined;
    claim = await deps.claimOrderForConfirm(orderId, user, { mp, acceptPendingTransfer });
  } catch (err) {
    err.stage = 'claim';
    throw err;
  }
  const { order } = claim;
  if (claim.alreadyConfirmed) {
    // Confirmada, pero el proceso se cortó antes de terminar los pasos de
    // después (Exhibición / entrega en el acto / factura): se completan.
    if (!order.postConfirmPending) return order;
    try {
      await runPostConfirmSteps(order, user.name, await deps.loadCtx(order.localId), deps);
      return await deps.getOrder(order.id);
    } catch (err) {
      err.stage = 'post';
      throw err;
    }
  }
  // Gift cards: se desactivan en Tiendanube antes de crear nada en Odoo. Si
  // algo falla, la orden queda en error y no se crea nada.
  let ctx = null;
  if (order.giftCards?.length) {
    try {
      ctx = await deps.loadCtx(order.localId);
      await deps.deactivateGiftCards(order);
    } catch (err) {
      try {
        await deps.markOrderError(order.id, err.message);
      } catch (markErr) {
        console.error('[pos] no se pudo marcar el pedido como error:', markErr.message);
      }
      err.stage = 'giftcards';
      throw err;
    }
  }
  try {
    ctx ??= await deps.loadCtx(order.localId);
    if (order.returnLines?.length) {
      return await confirmReturnOrder(order, user.name, ctx, { ...deps, confirmPosOrder: (o, u, c) => confirmPosOrder(o, u, c, deps), refundCashStep: deps.saveOdooRefund ? refundCashStep : null });
    }
    return await confirmPosOrder(order, user.name, ctx, deps);
  } catch (err) {
    try {
      await deps.markOrderError(order.id, err.message);
    } catch (markErr) {
      console.error('[pos] no se pudo marcar el pedido como error:', markErr.message);
    }
    err.stage = 'odoo';
    throw err;
  }
}

export async function retryFailedPosOrders(now = Date.now()) {
  const locales = await getLocales();
  const snap = await getDb().collection(orders.COLLECTION).where('queueKey', 'in', locales.map((l) => `${l.id}_error`)).get();
  const due = snap.docs.filter((d) => shouldAutoRetry(d.data(), now));
  let confirmed = 0;
  for (const doc of due) {
    try {
      const localId = doc.data().localId;
      // Con la caja del local cerrada no se confirma: no se gastan intentos.
      const pointer = await orders.cashPointerRef(getDb(), localId).get();
      if (!pointer.data()?.openSessionId) continue;
      if (!(await orders.recordAutoRetry(doc.id))) continue;
      await claimAndConfirmPos(doc.id, { id: 'auto', name: RETRY_USER, role: 'caja', localId });
      confirmed += 1;
    } catch (err) {
      console.error(`[posRetry] ${doc.id} sigue sin confirmar (${err.stage ?? 'error'}): ${err.message}`);
    }
  }
  return { due: due.length, confirmed };
}

export function startPosAutoRetry() {
  const run = () => retryFailedPosOrders().catch((err) => console.error('[posRetry] error:', err.message));
  setInterval(run, RETRY_EVERY_MS);
}

// ---- Anulación ----

export const annulDeps = () => ({
  getOrder: orders.getOrder, hasDeliveredMoves: odoo.hasDeliveredMoves, hasDoneTransfers: odoo.hasDoneTransfers,
  findOrderInvoices: odoo.findOrderInvoices, readOrderStates: odoo.readOrderStates,
  cancelSaleOrder: odoo.cancelSaleOrder, markOrderAnnulled: annulOrderReleasingGifts,
});

// Anular una venta confirmada sin factura y sin nada movido. Con factura hace
// falta nota de crédito (Fase 2): se deriva a facturación. Se revisan TODOS
// los pedidos de Odoo antes de cancelar alguno.
export async function annulPosOrder(orderId, user, reason, deps = annulDeps()) {
  const order = await deps.getOrder(orderId);
  if (order.localId !== user.localId) throw Object.assign(new Error('No tenés acceso a ese local'), { status: 403 });
  if (order.returnLines?.length) throw new Error('Un cambio o devolución confirmado no se anula desde la app: resolvelo en Odoo');
  const odooIds = odooIdsOf(order);
  // Un pedido en error que ya tiene pedidos en Odoo también se anula (cancelándolos).
  if (!['confirmado', 'error'].includes(order.status) || !odooIds.length) throw new Error('Solo se anulan ventas confirmadas');
  if (order.invoiceName) throw new Error(`La venta tiene la factura ${order.invoiceName}: la anulación con nota de crédito la hace facturación`);
  return withOrderLock(odooIds[0], async () => {
    // Relectura dentro del lock: una confirmación o reintento en curso podría
    // haber creado/confirmado pedidos después de la primera lectura.
    const fresh = await deps.getOrder(orderId);
    if (isConfirming(fresh)) throw new Error(CONFIRMING_MESSAGE);
    if (!['confirmado', 'error'].includes(fresh.status)) throw new Error('Solo se anulan ventas confirmadas');
    if (fresh.invoiceName) throw new Error(`La venta tiene la factura ${fresh.invoiceName}: la anulación con nota de crédito la hace facturación`);
    const odooIds = odooIdsOf(fresh);
    // La factura puede estar validada en Odoo aunque la app no la haya guardado.
    const posted = (await invoicesOf(odooIds, deps)).find((i) => i.state === 'posted');
    if (posted) throw new Error(`La venta tiene la factura ${posted.name} en Odoo: la anulación con nota de crédito la hace facturación`);
    let moved = fresh.lines.some((l) => l.status === 'entregado');
    for (const id of odooIds) {
      if (moved) break;
      // hasDeliveredMoves ve el OUT; hasDoneTransfers además un PICK validado.
      moved = (await deps.hasDeliveredMoves(id)) || (await deps.hasDoneTransfers(id));
    }
    if (moved) throw new Error('Parte del pedido ya se entregó o se preparó: la devolución se hace en Odoo');
    // Los ya cancelados (un intento anterior que falló a mitad) se saltean.
    const states = await deps.readOrderStates(odooIds);
    const cancelled = [];
    for (const { id, name, state } of states) {
      if (state === 'cancel') continue;
      try {
        await deps.cancelSaleOrder(id);
        cancelled.push(name);
      } catch (err) {
        if (!cancelled.length) throw err;
        throw new Error(`Anulación incompleta: ya se cancelaron en Odoo: ${cancelled.join(', ')}; falló ${name} (${err.message}). Reintentá la anulación`);
      }
    }
    return deps.markOrderAnnulled(orderId, user.name, reason);
  });
}
