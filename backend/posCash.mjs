// Caja del día de cada local: se abre con el fondo, registra gastos,
// retiros e ingresos en dólares, y se cierra contando el efectivo. Cada
// venta queda atada a la caja en la que se confirmó (cashSessionId).
import crypto from 'node:crypto';
import { getDb } from './firestore.mjs';
import { cashPointerRef, COLLECTION as ORDERS } from './posOrders.mjs';
import { isConfirming } from './posLines.mjs';
import { parseAmount, cleanNotes, voidCashMovement } from './feriaCash.mjs';
import { round2, collectOf } from './posPricing.mjs';
import { getSettings, USD_METHOD_ID } from './posConfig.mjs';

const SESSIONS = 'pos_cash_sessions';
export const CASH_METHOD_ID = 'efectivo';
const MOVEMENT_TYPES = { gasto: 'Gasto', retiro: 'Retiro', ingreso_usd: 'Ingreso en dólares', traspaso: 'Movimiento entre cajas' };
// Cajas del local: con factura (fiscal) y sin factura (internal).
export const CASH_BOXES = ['fiscal', 'internal'];
const OUTFLOW_TYPES = ['gasto', 'retiro'];
// Movimiento entre la caja con factura y la sin factura del local: la plata
// sigue en el mismo cajón (no cambia el efectivo esperado).
export const TRANSFER_DIRECTIONS = {
  a_interna: 'De caja con factura a caja sin factura',
  a_fiscal: 'De caja sin factura a caja con factura',
};

// El n° de operación (Mercado Pago) viaja solo si se cargó.
const withOperation = (payment, source) => (source.operationNumber ? { ...payment, operationNumber: source.operationNumber } : payment);

export function paymentsOf(order) {
  const payments = order.payments ?? [];
  if (!payments.length) return [];
  if (payments.length === 1 || payments.every((p) => p.amount == null)) {
    return [withOperation({ methodId: payments[0].methodId, detailId: payments[0].detailId ?? null, amount: collectOf(order.totals) }, payments[0])];
  }
  return payments.map((p) => withOperation({ methodId: p.methodId, detailId: p.detailId ?? null, amount: p.amount }, p));
}

export function computeCashSummary(orders, { openingCash, openingByBox = null, countedCash = null, countedByBox = null, sentByBox = null, countedUsdByBox = null, movements = [] }) {
  const sold = orders.filter((o) => o.status === 'confirmado');
  const byMethod = {};
  const byDetail = {};
  const refundsByMethod = {};
  let creditsUsed = 0;
  let creditsIssued = 0;
  // Efectivo por caja: venta interna → caja sin factura; el resto → con factura.
  const cashByBox = { fiscal: 0, internal: 0 };
  const boxOf = (order) => (order.invoiceMode === 'internal' ? 'internal' : 'fiscal');
  // Dólares cobrados por caja (sin fondo) y vuelto en pesos de esas ventas.
  const usdExpected = { fiscal: 0, internal: 0 };
  let usdChange = 0;
  for (const order of sold) {
    for (const p of order.payments ?? []) {
      if (p.methodId !== USD_METHOD_ID) continue;
      usdExpected[boxOf(order)] = round2(usdExpected[boxOf(order)] + (p.usd ?? 0));
      // El vuelto de una venta en dólares sale de los pesos de su caja.
      cashByBox[boxOf(order)] = round2(cashByBox[boxOf(order)] - (p.change ?? 0));
      usdChange = round2(usdChange + (p.change ?? 0));
    }
    for (const { methodId, detailId, amount } of paymentsOf(order)) {
      if (methodId === 'saldo') {
        creditsUsed = round2(creditsUsed + amount);
        continue;
      }
      byMethod[methodId] = round2((byMethod[methodId] ?? 0) + amount);
      if (detailId) byDetail[`${methodId}:${detailId}`] = round2((byDetail[`${methodId}:${detailId}`] ?? 0) + amount);
      if (methodId === CASH_METHOD_ID) cashByBox[boxOf(order)] = round2(cashByBox[boxOf(order)] + amount);
    }
    for (const { methodId, amount } of order.refund?.cashBack ?? []) {
      refundsByMethod[methodId] = round2((refundsByMethod[methodId] ?? 0) + amount);
      // El reintegro sale de la caja según la compra (la que guardó la confirmación).
      const refundBox = order.odooRefund?.box ?? boxOf(order);
      if (methodId === CASH_METHOD_ID) cashByBox[refundBox] = round2(cashByBox[refundBox] - amount);
    }
    creditsIssued = round2(creditsIssued + (order.refund?.credit ?? 0));
  }
  const active = movements.filter((m) => !m.voidedAt);
  const sumOf = (type, field = 'amount') => round2(active.filter((m) => m.type === type).reduce((s, m) => s + (m[field] ?? 0), 0));
  const expenses = sumOf('gasto');
  const withdrawals = sumOf('retiro');
  const usd = { amount: sumOf('ingreso_usd', 'usdAmount'), pesos: sumOf('ingreso_usd') };
  const transferred = (direction) => round2(active.filter((m) => m.type === 'traspaso' && m.direction === direction).reduce((s, m) => s + m.amount, 0));
  const toInternal = transferred('a_interna');
  const toFiscal = transferred('a_fiscal');
  // Gastos y retiros salen de la caja elegida; los anteriores a elegir caja
  // quedan aparte (restan del efectivo esperado, pero de ninguna caja).
  const outOf = (box) => round2(active.filter((m) => OUTFLOW_TYPES.includes(m.type) && (m.box ?? null) === box).reduce((s, m) => s + m.amount, 0));
  const boxes = {
    fiscal: round2(cashByBox.fiscal - toInternal + toFiscal - outOf('fiscal')),
    internal: round2(cashByBox.internal + toInternal - toFiscal - outOf('internal')),
    toInternal, toFiscal, unassigned: outOf(null),
  };
  // Cada caja por separado: fondo, lo que tiene que haber, lo contado, la
  // diferencia, lo que se manda a administración y lo que queda (fondo de
  // mañana). Cajas viejas con un solo fondo: el fondo cuenta en la con factura.
  const byBox = Object.fromEntries(CASH_BOXES.map((box) => {
    const opening = round2(openingByBox?.[box] ?? (box === 'fiscal' ? openingCash ?? 0 : 0));
    const expected = round2(opening + boxes[box]);
    const counted = countedByBox?.[box] ?? null;
    const sent = counted == null ? null : sentByBox?.[box] ?? 0;
    return [box, {
      opening, expected, counted, difference: counted == null ? null : round2(counted - expected),
      sent, remaining: counted == null ? null : round2(counted - sent),
    }];
  }));
  const total = round2(Object.values(byMethod).reduce((s, v) => s + v, 0));
  const refundsTotal = round2(Object.values(refundsByMethod).reduce((s, v) => s + v, 0));
  const expectedCash = round2(openingCash + (byMethod[CASH_METHOD_ID] ?? 0) - (refundsByMethod[CASH_METHOD_ID] ?? 0) - expenses - withdrawals - usdChange);
  const usdByBox = Object.fromEntries(CASH_BOXES.map((box) => {
    const counted = countedUsdByBox?.[box] ?? null;
    return [box, { expected: usdExpected[box], counted, difference: counted == null ? null : round2(counted - usdExpected[box]) }];
  }));
  return {
    sales: sold.filter((o) => (o.kind ?? 'venta') !== 'devolucion').length,
    returns: sold.filter((o) => o.kind === 'devolucion' || o.kind === 'cambio').length,
    annulled: orders.filter((o) => o.status === 'anulado' && o.odooOrderId).length,
    byMethod, byDetail, total, refundsByMethod, refundsTotal, creditsIssued, creditsUsed,
    openingCash, expenses, withdrawals, usd, usdByBox, expectedCash, boxes, byBox,
    countedCash, difference: countedCash == null ? null : round2(countedCash - expectedCash),
  };
}

export function buildPosCashMovement({ type, concept, amount, usdAmount, rate, direction, box, category }, { user, now, id, expenseCategories = null }) {
  if (!MOVEMENT_TYPES[type]) throw new Error(`Tipo de movimiento inválido: ${type}`);
  const text = String(concept ?? '').trim().slice(0, 120);
  // Con lista de gastos, el tipo es obligatorio (define la cuenta de Odoo) y el detalle opcional.
  const kind = type === 'gasto' && expenseCategories?.length ? expenseCategories.find((c) => c.id === category) : null;
  if (type === 'gasto' && expenseCategories?.length && !kind) throw new Error('Elegí el tipo de gasto');
  if (type === 'gasto' && !kind && !text) throw new Error('Escribí el concepto del gasto (ej. librería, ferretería)');
  if (type === 'ingreso_usd') {
    const usd = parseAmount(usdAmount);
    if (usd <= 0) throw new Error('Monto en dólares inválido');
    if (rate == null || rate === '') throw new Error('Falta la cotización del dólar');
    const r = parseAmount(rate);
    if (r <= 0) throw new Error('Cotización inválida');
    return { id, type, concept: text || 'Ingreso en dólares', usdAmount: usd, rate: r, amount: round2(usd * r), at: now, by: user };
  }
  if (type === 'traspaso' && !TRANSFER_DIRECTIONS[direction]) throw new Error('Elegí entre qué cajas se mueve la plata');
  // Gasto y retiro: el cajero elige de qué caja sale (define el diario de Odoo).
  if (OUTFLOW_TYPES.includes(type) && !CASH_BOXES.includes(box)) throw new Error('Elegí de qué caja sale la plata');
  const value = parseAmount(amount);
  if (value <= 0) throw new Error('Monto inválido');
  if (type === 'traspaso') return { id, type, direction, concept: text || TRANSFER_DIRECTIONS[direction], amount: value, at: now, by: user };
  if (kind) return { id, type, box, category: kind.id, concept: text || kind.label, amount: value, at: now, by: user };
  return { id, type, box, concept: text || MOVEMENT_TYPES[type], amount: value, at: now, by: user };
}

const withId = (snap) => ({ id: snap.id, ...snap.data() });

async function sessionOrders(sessionId, tx = null) {
  const query = getDb().collection(ORDERS).where('cashSessionId', '==', sessionId);
  const snap = tx ? await tx.get(query) : await query.get();
  return snap.docs.map(withId);
}

export async function listCashSessions(localId = null, limit = 60) {
  const col = getDb().collection(SESSIONS);
  const snap = localId ? await col.where('localId', '==', localId).get() : await col.get();
  return snap.docs.map(withId)
    .sort((a, b) => b.openedAt.toMillis() - a.openedAt.toMillis())
    .slice(0, limit);
}

export async function getCurrentCash(localId) {
  const db = getDb();
  const id = (await cashPointerRef(db, localId).get()).data()?.openSessionId;
  const lastClosed = (await listCashSessions(localId, 5)).find((s) => s.status === 'cerrada') ?? null;
  if (!id) return { session: null, summary: null, lastClosed };
  const session = withId(await db.collection(SESSIONS).doc(id).get());
  const summary = computeCashSummary(await sessionOrders(id), { openingCash: session.openingCash, openingByBox: session.openingByBox ?? null, movements: session.movements });
  return { session, summary, lastClosed };
}

const BOX_NAMES = { fiscal: 'caja con factura', internal: 'caja sin factura' };

// Un monto por caja (con y sin factura), no negativo. `max`: tope por caja
// (lo enviado a administración no puede superar lo contado). Puro.
export function cleanBoxAmounts(input, what, max = null) {
  return Object.fromEntries(CASH_BOXES.map((box) => {
    let value;
    try {
      value = parseAmount(input?.[box]);
    } catch {
      throw new Error(`${what}: monto inválido en la ${BOX_NAMES[box]}`);
    }
    if (max && value > max[box]) throw new Error(`No podés mandar más de lo que contaste en la ${BOX_NAMES[box]}`);
    return [box, value];
  }));
}
const sumBoxes = (byBox) => round2(CASH_BOXES.reduce((s, box) => s + byBox[box], 0));

// Fondo automático: lo que quedó en cada caja en el último cierre por caja
// (contado − enviado a administración). null si no hay. Puro.
export function carryOverOf(lastClosed) {
  if (!lastClosed?.countedByBox) return null;
  return Object.fromEntries(CASH_BOXES.map((box) => [box, round2((lastClosed.countedByBox[box] ?? 0) - (lastClosed.sentByBox?.[box] ?? 0))]));
}

export async function openCashSession({ localId, openingCash = null, openingByBox = null, user }) {
  // Fondo por caja (con y sin factura); el total sigue en openingCash. Sin
  // fondo escrito: lo que quedó en el último cierre de cada caja.
  let byBox = openingByBox ? cleanBoxAmounts(openingByBox, 'Fondo') : null;
  if (!byBox && openingCash == null) {
    byBox = carryOverOf((await listCashSessions(localId, 5)).find((s) => s.status === 'cerrada'));
    if (!byBox) throw new Error('Escribí el fondo de cada caja');
  }
  const amount = byBox ? sumBoxes(byBox) : parseAmount(openingCash);
  const db = getDb();
  return db.runTransaction(async (tx) => {
    const pointer = await tx.get(cashPointerRef(db, localId));
    if (pointer.data()?.openSessionId) throw new Error('Ya hay una caja abierta en este local: cerrala antes de abrir otra');
    const ref = db.collection(SESSIONS).doc();
    const session = { localId, status: 'abierta', openingCash: amount, ...(byBox ? { openingByBox: byBox } : {}), openedAt: new Date(), openedBy: user, movements: [], notes: '' };
    tx.set(ref, session);
    tx.set(cashPointerRef(db, localId), { openSessionId: ref.id, updatedAt: new Date() });
    return { id: ref.id, ...session };
  });
}

export async function closeCashSession({ localId, countedCash, countedByBox = null, sentByBox = null, countedUsdByBox = null, notes, user }) {
  // Cada caja se cuenta por separado y el cajero dice cuánto manda a
  // administración de cada una (no siempre todo); lo que queda es el fondo.
  const countedBoxes = countedByBox ? cleanBoxAmounts(countedByBox, 'Contado') : null;
  const sentBoxes = countedBoxes ? cleanBoxAmounts(sentByBox ?? {}, 'Enviado a administración', countedBoxes) : null;
  const counted = countedBoxes ? sumBoxes(countedBoxes) : parseAmount(countedCash);
  const byBox = countedBoxes ? { countedByBox: countedBoxes, sentByBox: sentBoxes } : {};
  // Los dólares se cuentan aparte y se mandan todos a administración.
  const usdBoxes = countedUsdByBox ? cleanBoxAmounts(countedUsdByBox, 'Dólares contados') : null;
  const usdPart = usdBoxes ? { countedUsdByBox: usdBoxes } : {};
  const db = getDb();
  return db.runTransaction(async (tx) => {
    const id = (await tx.get(cashPointerRef(db, localId))).data()?.openSessionId;
    if (!id) throw new Error('No hay ninguna caja abierta en este local');
    const ref = db.collection(SESSIONS).doc(id);
    const session = withId(await tx.get(ref));
    const orders = await sessionOrders(id, tx);
    if (orders.some((o) => isConfirming(o))) throw new Error('Hay una venta confirmándose: esperá unos segundos y volvé a cerrar');
    const summary = computeCashSummary(orders, { openingCash: session.openingCash, openingByBox: session.openingByBox ?? null, countedCash: counted, ...byBox, ...usdPart, movements: session.movements });
    const closed = { status: 'cerrada', closedAt: new Date(), closedBy: user, countedCash: counted, ...byBox, ...usdPart, notes: cleanNotes(notes ?? session.notes), summary };
    tx.update(ref, closed);
    tx.set(cashPointerRef(db, localId), { openSessionId: null, updatedAt: new Date() });
    return { ...session, ...closed };
  });
}

async function updateOpenSession(localId, change) {
  const db = getDb();
  return db.runTransaction(async (tx) => {
    const id = (await tx.get(cashPointerRef(db, localId))).data()?.openSessionId;
    if (!id) throw new Error('No hay ninguna caja abierta en este local');
    const ref = db.collection(SESSIONS).doc(id);
    const session = withId(await tx.get(ref));
    const update = { ...change(session), updatedAt: new Date() };
    tx.update(ref, update);
    return { ...session, ...update };
  });
}

// Movimiento que agrega el sistema (no el cajero), con id fijo: un reintento
// no lo duplica. null = ya estaba. Puro.
export function appendMovementOnce(movements, movement) {
  return (movements ?? []).some((m) => m.id === movement.id) ? null : [...(movements ?? []), movement];
}

// En la caja de la venta (`cashSessionId`), aunque ya no sea la abierta.
// Una caja aprobada (o aprobándose) ya se mandó a Odoo: un movimiento tardío
// (reintento de una venta) no entraría en ningún asiento. Puro.
export function lateMovementError(session) {
  const status = session?.approval?.status;
  return status === 'aprobada' || status === 'aprobando' ? 'la caja de la venta ya se aprobó' : null;
}

export async function addSessionMovementOnce(sessionId, movement) {
  const db = getDb();
  await db.runTransaction(async (tx) => {
    const ref = db.collection(SESSIONS).doc(sessionId);
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error('No se encontró la caja de la venta');
    const late = lateMovementError(snap.data());
    if (late) throw new Error(late);
    const next = appendMovementOnce(snap.data().movements, movement);
    if (next) tx.update(ref, { movements: next, updatedAt: new Date() });
  });
}

export async function addCashMovement(localId, input, user) {
  const { cashClose } = await getSettings();
  const movement = buildPosCashMovement(input, { user, now: new Date(), id: crypto.randomUUID(), expenseCategories: cashClose.expenseCategories });
  return updateOpenSession(localId, (s) => ({ movements: [...(s.movements ?? []), movement] }));
}

export function voidOpenCashMovement(localId, movementId, user) {
  return updateOpenSession(localId, (s) => ({ movements: voidCashMovement(s.movements ?? [], movementId, { user, now: new Date() }) }));
}

export function updateCashNotes(localId, notes) {
  return updateOpenSession(localId, () => ({ notes: cleanNotes(notes) }));
}
