// Rutas /api/pos: punto de venta de locales. Todo cuelga de un token propio
// (posAuth) distinto al de la feria. Los errores salen como { error }.
import { Router } from 'express';
import {
  requirePosAuth, requirePosRole, generateToken, loginWithPin, loginWithPassword, scopeLocalId,
  assertOrderAccess, assertLineEditAccess, isAdminRole,
} from './posAuth.mjs';
import { listUsers, createUser, updateUser, deleteUser } from './posUsers.mjs';
import {
  getLocales, getSettings, getPaymentMethods, getPaymentMethodsById, saveLocale, saveSettings, savePaymentMethod, localeIdsOf, returnDestinationsOf,
  internalInvoiceJournalIdOf,
} from './posConfig.mjs';
import { searchPurchases, getPurchase, resolvePurchaseLine, manualLine } from './posReturnsService.mjs';
import { customerBalance, listCreditsForAdmin, extendCredit, SALDO_METHOD } from './posCredits.mjs';
import { listPromotions, listActivePromotions, savePromotion } from './posPromotions.mjs';
import { searchCatalog, fetchFreeStock, groupStock, stockLocationIds } from './posCatalog.mjs';
import { readReservationsFor, appReservedFor } from './posStock.mjs';
import * as orders from './posOrders.mjs';
import { addGiftCard, removeGiftCard, annulOrderReleasingGifts } from './posGiftCardsService.mjs';
import * as giftRegistry from './posGiftRegistryService.mjs';
import { claimAndConfirmPos, annulPosOrder, invoicePosOrder, invoicingEnabledFor, payInvoiceAfterRetry, isInternal } from './posConfirm.mjs';
import { findPartnerForLookup, listOdooOptions, listArStates, matchArStateId } from './posOdoo.mjs';
import { lookupArca } from './posArca.mjs';
import * as cash from './posCash.mjs';
import * as cashClose from './posCashClose.mjs';
import { previewSessionMp } from './posMpSessionPreview.mjs';
import { computePosStats, monthsBetween } from './posStats.mjs';
import { fetchProductImage } from './odoo.mjs';
import { getDb } from './firestore.mjs';
import { ensureDailyRate } from './posFx.mjs';
import { statusOf, handle, httpError, validId } from './posHttp.mjs';
import { exportCashSession } from './posCashExport.mjs';
import { createWebReturnsRouter } from './posWebReturnsRoutes.mjs';
import { listMpIssues, assignMpPayment, resolveMpPayment, listMpSurplus, listPendingTransfers, listMpDay } from './posMpAdmin.mjs';
import { mpVerifyEnabled } from './posMpService.mjs';
import { mpRefundsEnabled } from './posRefundPlan.mjs';
import { listRefunds, approveRefund, rejectRefund, markRefundDone } from './posRefundAdmin.mjs';

const router = Router();
const auth = [requirePosAuth];
const sellers = [requirePosAuth, requirePosRole('vendedor', 'caja', 'admin')];
const cajas = [requirePosAuth, requirePosRole('caja', 'admin')];
const admins = [requirePosAuth, requirePosRole('admin')];

// statusOf/handle viven en posHttp (las comparte el router de cambios web).
export { statusOf };

// Límite de intentos fallidos de login por IP (en memoria).
export function createLoginLimiter({ max = 10, windowMs = 10 * 60 * 1000, now = Date.now, sweepAt = 500 } = {}) {
  const entries = new Map();
  const sweep = () => {
    if (entries.size < sweepAt) return;
    for (const [ip, entry] of entries) if (now() - entry.since >= windowMs) entries.delete(ip);
  };
  const live = (ip) => {
    const entry = entries.get(ip);
    if (entry && now() - entry.since >= windowMs) {
      entries.delete(ip);
      return null;
    }
    return entry ?? null;
  };
  return {
    check: (ip) => (live(ip)?.count ?? 0) < max,
    fail(ip) {
      sweep();
      const entry = live(ip);
      if (entry) entry.count += 1;
      else entries.set(ip, { count: 1, since: now() });
    },
    reset: (ip) => { entries.delete(ip); },
    size: () => entries.size,
  };
}

const loginLimiter = createLoginLimiter();

// Cuenta el intento ANTES de esperar la base (si no, ráfagas en paralelo
// pasarían todas el chequeo); el éxito lo borra.
export async function throttledAttempt(limiter, ip, attempt) {
  if (!limiter.check(ip)) throw httpError('Demasiados intentos: esperá unos minutos', 429);
  limiter.fail(ip);
  const user = await attempt();
  if (!user) return null;
  limiter.reset(ip);
  return { token: generateToken(user), user };
}

const throttledLogin = (req, attempt) => throttledAttempt(loginLimiter, req.ip ?? 'unknown', attempt);

// Admin opera sobre el local del pedido (o el que pide); el resto, el suyo.
function actingUser(req, localId) {
  const user = req.posUser;
  return isAdminRole(user.role) ? { ...user, localId } : user;
}

async function orderFor(req) {
  const order = await orders.getOrder(req.params.id);
  assertOrderAccess(order, req.posUser);
  return order;
}

// ---- Login ----
router.post('/auth/pin', handle(async (req) => {
  const result = await throttledLogin(req, () => loginWithPin(req.body?.pin));
  if (!result) throw httpError('PIN incorrecto', 401);
  return result;
}));

router.post('/auth/login', handle(async (req) => {
  const result = await throttledLogin(req, () => loginWithPassword(req.body?.username, req.body?.password));
  if (!result) throw httpError('Usuario o contraseña incorrectos', 401);
  return result;
}));

// ---- Configuración visible para todos ----
export function publicLocale(locale, settings) {
  return {
    id: locale.id, name: locale.name, address: locale.address, invoices: invoicingEnabledFor(locale),
    returnDestinations: returnDestinationsOf(locale, settings).map(({ id, label, default: isDefault }) => ({ id, label, default: isDefault })),
  };
}

// Cotización del dólar del día (la crea si todavía no está); 503 si dolarapi no responde.
// Blue del día, solo como referencia para la caja (la cotización de la venta la carga la caja; no se escribe en Odoo).
router.get('/fx/today', ...cajas, handle(async () => ensureDailyRate({ writeOdooRate: null })));

router.get('/config', ...auth, handle(async () => {
  const [locales, paymentMethods, promotions, settings] = await Promise.all([
    getLocales(), getPaymentMethods(), listActivePromotions(), getSettings(),
  ]);
  return {
    locales: locales.filter((l) => l.active !== false).map((l) => publicLocale(l, settings)),
    paymentMethods: paymentMethods.filter((m) => m.active !== false),
    promotions: promotions.filter((p) => p.kind !== 'cupon').map(({ id, name, kind, type, value, requiresPaymentMethodId }) => ({ id, name, kind, type, value, requiresPaymentMethodId })),
    creditMethod: SALDO_METHOD,
    settings: {
      decoradorTagId: settings.decoradorTagId, directorioTagId: settings.directorioTagId, decoradoraDiscountPct: settings.decoradoraDiscountPct,
      homeServiceDefaultAmount: settings.homeServiceDefaultAmount, returnReasons: settings.returnReasons,
      expenseCategories: settings.cashClose.expenseCategories.map(({ id, label }) => ({ id, label })),
      returnWindowDays: settings.returnWindowDays,
      // Diarios de venta interna: una compra facturada en estos fue "sin factura".
      internalJournalIds: [...new Set([settings.internalInvoiceJournalId, ...locales.map((l) => l.internalInvoiceJournalId)].filter(Boolean))],
      // Verificación de cobros con Mercado Pago (MP_VERIFY=0 la apaga): sin ella, la caja no muestra "Buscar en Mercado Pago".
      mpVerify: mpVerifyEnabled(),
      // Reintegros por Mercado Pago (MP_REFUNDS=0 apaga la aprobación: quedan en el listado).
      mpRefunds: mpRefundsEnabled(),
    },
  };
}));

// ---- Productos ----
router.get('/products/search', ...sellers, handle(async (req) => {
  const q = String(req.query.q ?? '').trim();
  if (q.length < 4) throw httpError('Escribí al menos 4 letras', 400);
  const localId = scopeLocalId(req.posUser, req.query.localId) ?? req.query.localId;
  const [locales, settings] = await Promise.all([getLocales(), getSettings()]);
  const products = await searchCatalog(q, settings);
  const locationIds = stockLocationIds(locales, settings);
  const productIds = products.map((p) => p.productId);
  const [free, reserved] = await Promise.all([fetchFreeStock(productIds, locationIds), readReservationsFor(getDb(), productIds, locationIds)]);
  return products.map((p) => ({
    ...p,
    stock: groupStock({ freeByLoc: free.get(p.productId) ?? new Map(), appReserved: appReservedFor(reserved, p.productId), locales, settings, localId }),
  }));
}));

const images = new Map();
router.get('/products/:templateId/image', async (req, res) => {
  try {
    const id = Number(req.params.templateId);
    if (!id) return res.status(400).end();
    let image = images.get(id);
    if (!image) {
      image = await fetchProductImage(id, 'image_256');
      if (!image || !String(image.contentType).startsWith('image/')) return res.status(404).end();
      images.set(id, image);
      if (images.size > 800) images.delete(images.keys().next().value);
    }
    res.set('Content-Type', image.contentType);
    res.set('Cache-Control', 'public, max-age=86400');
    return res.send(image.buffer);
  } catch {
    return res.status(500).end();
  }
});

// ---- Clientes ----
router.get('/customers/lookup', ...sellers, handle(async (req) => {
  const doc = String(req.query.doc ?? '').replace(/\D/g, '');
  if (doc.length < 7) throw new Error('Escribí el DNI o CUIT completo');
  const odoo = await findPartnerForLookup(doc);
  // ARCA no frena la venta: si falla, se carga a mano.
  let arca = null;
  let arcaError = null;
  if (doc.length === 11 || !odoo) {
    try {
      arca = await lookupArca(doc);
      // Provincia de ARCA como id de Odoo (null si no la reconoce).
      if (arca) arca = { ...arca, stateId: matchArStateId(arca.province, await listArStates()) };
    } catch (err) {
      arcaError = `No se pudo consultar ARCA: ${err.message}`;
    }
  }
  return { odoo, arca, arcaError };
}));

router.get('/customers/states', ...sellers, handle(async () => ({ states: await listArStates() })));

// ---- Carritos ----
router.get('/carts', ...sellers, handle((req) => orders.listMyCarts(req.posUser)));
router.post('/carts', ...sellers, handle(async (req) => {
  let localId = req.posUser.localId;
  if (isAdminRole(req.posUser.role)) {
    localId = req.body?.localId;
    if (!(await getLocales()).some((l) => l.id === localId)) throw new Error('Elegí un local válido');
  }
  return orders.createCart(actingUser(req, localId), req.body?.line ?? {}, req.body?.priceList ?? 'normal');
}));
router.post('/carts/:id/lines', ...sellers, handle(async (req) => {
  await orderFor(req);
  return orders.addCartLine(req.params.id, req.posUser, req.body?.line ?? {});
}));
router.delete('/carts/:id', ...sellers, handle(async (req) => {
  await orderFor(req);
  return orders.discardCart(req.params.id, req.posUser);
}));
router.post('/carts/:id/submit', ...sellers, handle(async (req) => {
  await orderFor(req);
  return orders.submitCart(req.params.id, req.posUser, req.body ?? {});
}));

// ---- Lista de precios (carrito propio o pedido en caja) ----
router.put('/orders/:id/price-list', ...sellers, handle(async (req) => {
  const order = await orderFor(req);
  assertLineEditAccess(order, req.posUser);
  return orders.setPriceList(req.params.id, actingUser(req, order.localId), req.body?.priceList);
}));

// ---- Líneas (carrito propio o pedido en caja) ----
router.post('/orders/:id/lines', ...cajas, handle(async (req) => {
  const order = await orderFor(req);
  return orders.addCartLine(req.params.id, actingUser(req, order.localId), req.body?.line ?? {});
}));
router.patch('/orders/:id/lines/:lineId', ...sellers, handle(async (req) => {
  const order = await orderFor(req);
  assertLineEditAccess(order, req.posUser);
  return orders.updateLine(req.params.id, actingUser(req, order.localId), req.params.lineId, req.body ?? {});
}));
router.delete('/orders/:id/lines/:lineId', ...sellers, handle(async (req) => {
  const order = await orderFor(req);
  assertLineEditAccess(order, req.posUser);
  return orders.removeLine(req.params.id, actingUser(req, order.localId), req.params.lineId);
}));

// ---- Cambios y devoluciones ----
const sinceISO = (settings) => new Date(Date.now() - settings.returnSearchDays * 864e5).toISOString().slice(0, 10);

router.get('/returns/search', ...sellers, handle(async (req) => searchPurchases(req.query.q, { sinceISO: sinceISO(await getSettings()) })));

router.get('/returns/purchases/:source/:id', ...sellers, handle((req) => getPurchase(req.params.source, req.params.id)));

router.get('/returns/manual-product/:productId', ...sellers, handle((req) => manualLine(req.params.productId)));

router.post('/returns/carts', ...sellers, handle(async (req) => {
  let localId = req.posUser.localId;
  if (isAdminRole(req.posUser.role)) {
    localId = req.body?.localId;
    if (!(await getLocales()).some((l) => l.id === localId)) throw new Error('Elegí un local válido');
  }
  const purchaseLine = await resolvePurchaseLine(req.body?.purchase ?? {});
  return orders.createReturnCart(actingUser(req, localId), purchaseLine, req.body?.returnLine ?? {});
}));

router.post('/orders/:id/return-lines', ...sellers, handle(async (req) => {
  const order = await orderFor(req);
  assertLineEditAccess(order, req.posUser);
  const purchaseLine = await resolvePurchaseLine(req.body?.purchase ?? {});
  return orders.addReturnLine(req.params.id, actingUser(req, order.localId), purchaseLine, req.body?.returnLine ?? {});
}));

router.patch('/orders/:id/return-lines/:rlId', ...sellers, handle(async (req) => {
  const order = await orderFor(req);
  assertLineEditAccess(order, req.posUser);
  return orders.updateReturnLine(req.params.id, actingUser(req, order.localId), req.params.rlId, req.body ?? {});
}));

router.delete('/orders/:id/return-lines/:rlId', ...sellers, handle(async (req) => {
  const order = await orderFor(req);
  assertLineEditAccess(order, req.posUser);
  return orders.removeReturnLine(req.params.id, actingUser(req, order.localId), req.params.rlId);
}));

// ---- Saldo a favor ----
router.get('/credits', ...sellers, handle(async (req) => {
  const doc = String(req.query.doc ?? '').replace(/\D/g, '');
  if (doc.length < 7) throw new Error('Escribí el DNI o CUIT completo');
  const { balance, credits } = await customerBalance(doc);
  return { balance, credits: credits.map(({ id, balance: b, expiresAt, localId, orderNumber }) => ({ id, balance: b, expiresAt, localId, orderNumber })) };
}));

// ---- Caja: pedidos ----
router.get('/orders/queue', ...cajas, handle((req) => {
  const localId = scopeLocalId(req.posUser, req.query.localId);
  if (!localId) throw new Error('Elegí el local');
  return orders.listQueue(localId);
}));

// Caja del día: transferencias del local sin acreditar (pendiente, dudosa o no encontrada).
router.get('/orders/mp-pending', ...cajas, handle((req) => {
  const localId = scopeLocalId(req.posUser, req.query.localId);
  if (!localId) throw new Error('Elegí el local');
  return listPendingTransfers(localId);
}));

// { order, preview } de una orden: lo que devuelve GET /orders/:id y las rutas de gift cards.
async function orderWithPreview(order) {
  if (!['pendiente', 'error', 'carrito'].includes(order.status)) return { order, preview: null };
  const [methodsById, promotions] = await Promise.all([getPaymentMethodsById(), listActivePromotions()]);
  let preview;
  try {
    preview = orders.priceOrder(order, { methodsById, promotions, now: Date.now() });
  } catch (err) {
    preview = { error: err.message };
  }
  return { order, preview };
}

router.get('/orders/:id', ...auth, handle(async (req) => orderWithPreview(await orderFor(req))));

router.post('/orders/:id/gift-cards', ...cajas, handle(async (req) => {
  const order = await orderFor(req);
  return orderWithPreview(await addGiftCard(req.params.id, actingUser(req, order.localId), req.body?.code));
}));

router.delete('/orders/:id/gift-cards/:code', ...cajas, handle(async (req) => {
  const order = await orderFor(req);
  return orderWithPreview(await removeGiftCard(req.params.id, actingUser(req, order.localId), req.params.code));
}));

router.patch('/orders/:id', ...cajas, handle(async (req) => {
  const order = await orderFor(req);
  return orders.updateDraft(req.params.id, actingUser(req, order.localId), req.body ?? {});
}));

router.post('/orders/:id/confirm', ...cajas, handle(async (req) => {
  const order = await orderFor(req);
  return claimAndConfirmPos(req.params.id, actingUser(req, order.localId), undefined, {
    acceptPendingTransfer: req.body?.acceptPendingTransfer === true,
  });
}));

// Reintegro de una devolución: medios de la compra del POS y hasta cuánto por cada uno ({ restricted, caps }).
router.get('/orders/:id/refund-options', ...cajas, handle(async (req) => {
  await orderFor(req);
  return orders.refundOptions(req.params.id);
}));

// "Buscar en Mercado Pago": consulta los cobros de Mercado Pago del borrador y lo guarda en `order.mp`.
router.post('/orders/:id/mp-check', ...cajas, handle(async (req) => {
  await orderFor(req);
  return orders.checkDraftMp(req.params.id);
}));

router.post('/orders/:id/invoice', ...cajas, handle(async (req) => {
  const order = await orderFor(req);
  const locale = (await getLocales()).find((l) => l.id === order.localId);
  const internal = isInternal(order);
  if (order.status !== 'confirmado' || !(order.wantsInvoice || internal)) throw new Error('Este pedido no lleva factura');
  if (order.invoiceName) throw new Error(`Ya tiene la factura ${order.invoiceName}`);
  if (!internal && !invoicingEnabledFor(locale)) throw new Error('La facturación de este local no está habilitada');
  const internalJournalId = internal ? internalInvoiceJournalIdOf(locale, await getSettings()) : null;
  if (internal && !internalJournalId) throw new Error('Configurá el diario de ventas internas del local en Admin → Locales');
  const result = await invoicePosOrder(order, locale, undefined, internal ? { journalId: internalJournalId } : undefined);
  if (result.status === 'error') throw httpError(result.error, 502);
  return payInvoiceAfterRetry(order.id);
}));

router.post('/orders/:id/annul', ...cajas, handle(async (req) => {
  const order = await orderFor(req);
  const user = actingUser(req, order.localId);
  const inOdoo = order.odooOrderId || order.odooOrders?.length;
  if (order.status === 'confirmado' || (order.status === 'error' && inOdoo)) return annulPosOrder(order.id, user, req.body?.reason);
  if (!['pendiente', 'error'].includes(order.status) || inOdoo) {
    throw new Error('El pedido ya existe en Odoo: resolvelo en Odoo');
  }
  return annulOrderReleasingGifts(order.id, user.name, req.body?.reason);
}));

router.get('/history', ...cajas, handle(async (req) => {
  const localId = scopeLocalId(req.posUser, req.query.localId);
  const localIds = localId ? [localId] : localeIdsOf(await getLocales());
  const months = String(req.query.months ?? '').split(',').filter((m) => /^\d{4}-\d{2}$/.test(m));
  if (!months.length) throw new Error('Elegí al menos un mes');
  return orders.listOrdersByMonth(localIds, months.slice(0, 6));
}));

// ---- Caja del día ----
const cashLocal = (req) => {
  const localId = scopeLocalId(req.posUser, req.query.localId ?? req.body?.localId);
  if (!localId) throw new Error('Elegí el local');
  return localId;
};
router.get('/cash/current', ...cajas, handle((req) => cash.getCurrentCash(cashLocal(req))));
router.post('/cash/open', ...cajas, handle((req) => cash.openCashSession({ localId: cashLocal(req), openingCash: req.body?.openingCash, openingByBox: req.body?.openingByBox ?? null, user: req.posUser.name })));
router.post('/cash/close', ...cajas, handle((req) => cash.closeCashSession({ localId: cashLocal(req), countedCash: req.body?.countedCash, countedByBox: req.body?.countedByBox ?? null, sentByBox: req.body?.sentByBox ?? null, notes: req.body?.notes, user: req.posUser.name })));
router.post('/cash/movements', ...cajas, handle((req) => cash.addCashMovement(cashLocal(req), req.body ?? {}, req.posUser.name)));
router.post('/cash/movements/:movementId/void', ...cajas, handle((req) => cash.voidOpenCashMovement(cashLocal(req), req.params.movementId, req.posUser.name)));
router.patch('/cash/notes', ...cajas, handle((req) => cash.updateCashNotes(cashLocal(req), req.body?.notes)));
router.get('/cash/sessions', ...cajas, handle((req) => cash.listCashSessions(scopeLocalId(req.posUser, req.query.localId))));
// Detalle de la caja por operación (CSV para Excel): admin cualquier caja, caja las de su local.
router.get('/cash/sessions/:id/export', ...cajas, async (req, res) => {
  try {
    const { filename, csv } = await exportCashSession(req.params.id, req.posUser);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.send(csv);
  } catch (err) {
    const status = statusOf(err);
    if (status >= 500) console.error('[pos]', req.method, req.path, err.message);
    res.status(status).json({ error: err.message });
  }
});
// Cobros etapa 2: cualquier admin aprueba la caja cerrada y el cierre se manda a Odoo.
router.post('/cash/sessions/:id/preview', ...admins, handle((req) => cashClose.previewCashClose(req.params.id, req.body?.decisions)));
router.post('/cash/sessions/:id/approve', ...admins, handle((req) => cashClose.approveCashSession(req.params.id, req.body?.decisions, req.posUser.name)));
router.get('/cash/sessions/:id/mp-preview', ...admins, handle((req) => previewSessionMp(req.params.id)));
router.post('/cash/sessions/:id/approve-mp', ...admins, handle((req) => cashClose.approveCashSessionMp(req.params.id, req.posUser.name)));

// ---- Admin ----
const LOCALE_ID = /^[A-Z]{2,4}$/;
const CONFIG_ID = /^[A-Za-z0-9_-]{1,40}$/;

router.get('/admin/credits', ...admins, handle((req) => listCreditsForAdmin({
  docNumber: req.query.doc ? String(req.query.doc).replace(/\D/g, '') : null, expiredOnly: req.query.expired === '1',
})));
router.post('/admin/credits/:id/extend', ...admins, validId(CONFIG_ID, 'Id de saldo'), handle((req) => extendCredit(req.params.id, req.body ?? {}, req.posUser.name)));

// Mercado Pago: lo que el cruce automático no cerró y los sobrantes del posnet.
router.get('/admin/mp', ...admins, handle((req) => listMpIssues({ localId: req.query.localId ? String(req.query.localId) : null, status: req.query.status ? String(req.query.status) : null })));
router.get('/admin/mp/day', ...admins, handle((req) => listMpDay({ localId: req.query.localId ? String(req.query.localId) : null, date: String(req.query.date ?? '') })));
router.get('/admin/mp/surplus', ...admins, handle((req) => listMpSurplus({ localId: String(req.query.localId ?? ''), date: String(req.query.date ?? '') })));
router.post('/admin/mp/:id/assign', ...admins, validId(CONFIG_ID, 'Id de venta'), handle((req) => assignMpPayment(req.params.id, req.body ?? {}, req.posUser)));
router.post('/admin/mp/:id/resolve', ...admins, validId(CONFIG_ID, 'Id de venta'), handle((req) => resolveMpPayment(req.params.id, req.body ?? {}, req.posUser)));

// Reintegros: administración aprueba (devuelve por Mercado Pago), rechaza o marca hechos los que van a mano.
router.get('/admin/refunds', ...admins, handle((req) => listRefunds({
  status: req.query.status ? String(req.query.status) : null, localId: req.query.localId ? String(req.query.localId) : null,
  from: req.query.from ? String(req.query.from) : null, to: req.query.to ? String(req.query.to) : null,
})));
router.post('/admin/refunds/:id/approve', ...admins, validId(CONFIG_ID, 'Id de devolución'), handle((req) => approveRefund(req.params.id, req.body ?? {}, req.posUser)));
router.post('/admin/refunds/:id/reject', ...admins, validId(CONFIG_ID, 'Id de devolución'), handle((req) => rejectRefund(req.params.id, req.body ?? {}, req.posUser)));
router.post('/admin/refunds/:id/done', ...admins, validId(CONFIG_ID, 'Id de devolución'), handle((req) => markRefundDone(req.params.id, req.body ?? {}, req.posUser)));

router.get('/admin/options', ...admins, handle(() => listOdooOptions()));
router.get('/admin/locales', ...admins, handle(() => getLocales()));
router.put('/admin/locales/:id', ...admins, validId(LOCALE_ID, 'Código de local'), handle(async (req) => { await saveLocale(req.params.id, req.body ?? {}); return getLocales(); }));
router.get('/admin/settings', ...admins, handle(() => getSettings()));
router.put('/admin/settings', ...admins, handle(async (req) => { await saveSettings(req.body ?? {}); return getSettings(); }));
router.get('/admin/payment-methods', ...admins, handle(() => getPaymentMethods()));
router.put('/admin/payment-methods/:id', ...admins, validId(CONFIG_ID, 'Id de medio de pago'), handle(async (req) => { await savePaymentMethod(req.params.id, req.body ?? {}); return getPaymentMethods(); }));
router.get('/admin/promotions', ...admins, handle(() => listPromotions()));
router.post('/admin/promotions', ...admins, handle(async (req) => ({ id: await savePromotion(null, req.body ?? {}) })));
router.put('/admin/promotions/:id', ...admins, validId(CONFIG_ID, 'Id de promoción'), handle(async (req) => ({ id: await savePromotion(req.params.id, req.body ?? {}) })));
router.get('/admin/users', ...admins, handle(() => listUsers()));
router.post('/admin/users', ...admins, handle(async (req) => createUser(req.body ?? {}, req.posUser, localeIdsOf(await getLocales()))));
router.patch('/admin/users/:id', ...admins, handle(async (req) => updateUser(req.params.id, req.body ?? {}, req.posUser, localeIdsOf(await getLocales()))));
router.delete('/admin/users/:id', ...admins, handle((req) => deleteUser(req.params.id, req.posUser)));
router.get('/admin/stats', ...admins, handle(async (req) => {
  const from = new Date(req.query.from);
  const to = new Date(req.query.to);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) throw new Error('Rango de fechas inválido');
  const localIds = req.query.localId ? [req.query.localId] : localeIdsOf(await getLocales());
  const all = await orders.listOrdersByMonth(localIds, monthsBetween(from, to));
  return computePosStats(all, { from: from.getTime(), to: to.getTime() });
}));

// ---- Gift cards físicas (tarjetas impresas → cupón de Tiendanube) ----
router.get('/gift-registry', ...cajas, handle((req) => giftRegistry.listCards({
  state: req.query.state ? String(req.query.state) : null, q: req.query.q ? String(req.query.q) : '',
})));
router.get('/gift-registry/skus', ...cajas, handle(() => giftRegistry.listGiftSkus()));
router.get('/gift-registry/:number', ...cajas, handle((req) => giftRegistry.getCard(req.params.number)));
router.post('/gift-registry/:number/activate', ...cajas, handle((req) => giftRegistry.activateCard(req.params.number, req.body ?? {}, req.posUser)));
router.post('/gift-registry/:number/redeem', ...cajas, handle((req) => giftRegistry.redeemCard(req.params.number, req.body ?? {}, req.posUser)));
router.patch('/gift-registry/:number', ...admins, handle((req) => giftRegistry.updateCard(req.params.number, req.body ?? {}, req.posUser)));

// ---- Cambios y devoluciones web (panel y bot) ----
router.use(createWebReturnsRouter({ admins }));

export default router;
