// Pantalla de administración "Mercado Pago": lo que el cruce automático no
// cerró (dudoso, no encontrado, devuelto, pendiente) y los pagos del posnet de
// un local sin venta del POS. Administración asigna un pago a mano (queda
// verificado y la tarea lo concilia) o marca el cobro resuelto con motivo.
import { getDb } from './firestore.mjs';
import { getLocale as defaultGetLocale, getPaymentMethodsById, TRANSFER_METHOD_ID } from './posConfig.mjs';
import { defaultMpClient, computeMpOpen, loadUsedMpIds, isTransferKey, MP_LINKS, MP_UNAVAILABLE } from './posMpService.mjs';
import { linkMpPayment, listOpenMpOrders } from './posMpJob.mjs';
import { httpError } from './posHttp.mjs';
import { pesos } from './posFormat.mjs';
import { odooPaymentOf } from './posConfirm.mjs';

const ORDERS = 'pos_orders';
export const MP_ISSUE_STATUSES = ['dudoso', 'no_encontrado', 'devuelto', 'pendiente'];
export const MP_NOT_CONNECTED = 'No hay conexión con Mercado Pago';
const WRONG_KIND = 'Ese pago no es del tipo del cobro';
const OTHER_STORE = 'Ese pago es de otro local';
const NO_STORE_ID = 'El local no tiene cargado su local de Mercado Pago (store_id)';
// Diferencia de monto aceptada al asignar a mano (la misma que concilia con ajuste por redondeo).
const AMOUNT_TOLERANCE = 1;
const DAY_MS = 24 * 60 * 60_000;
const PAYMENT_ID = /^\d{1,20}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const toDate = (v) => (v?.toDate ? v.toDate() : v ? new Date(v) : null);
const isoOf = (v) => {
  const d = toDate(v);
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
};

// "Transferencia", "Transferencia 2", "Tarjeta crédito · 3 cuotas".
export function mpKeyLabel(key, methodsById) {
  const [methodId, rest = ''] = key.split(':');
  const method = methodsById?.get(methodId);
  const name = method?.label ?? methodId;
  if (methodId === TRANSFER_METHOD_ID) {
    const n = Number(rest.replace('#', ''));
    return n > 1 ? `${name} ${n}` : name;
  }
  const detail = rest ? method?.details?.find((d) => String(d.id) === rest) : null;
  return detail ? `${name} · ${detail.label}` : name;
}

const mpOrNotConnected = (mp) => {
  if (!mp) throw httpError(MP_NOT_CONNECTED, 503);
  return mp;
};

// Candidatos de un dudoso que todavía se pueden asignar (no ligados a otra
// venta ni a otro cobro), con monto, hora y pagador si Mercado Pago responde.
async function candidatesOf(orderId, key, ids, { db, mp }) {
  if (!ids?.length) return [];
  const col = db.collection(MP_LINKS);
  const snaps = await Promise.all(ids.map((id) => col.doc(String(id)).get()));
  const free = ids.map(String).filter((id, i) => !snaps[i].exists
    || (snaps[i].data().orderId === orderId && snaps[i].data().key === key));
  return Promise.all(free.map(async (id) => {
    if (!mp) return { id };
    try {
      const p = await mp.getPayment(id);
      return p ? { id, amount: p.amount, createdAt: p.createdAt, payerDoc: p.payerDoc, status: p.status } : { id };
    } catch {
      return { id };
    }
  }));
}

// Cobros de Mercado Pago sin cerrar de las ventas confirmadas (opcional: por
// local y estado), con el cliente y su teléfono. Solo lee Firestore; Mercado
// Pago (si hay conexión) completa los datos de los candidatos.
export async function listMpIssues({ localId = null, status = null } = {}, deps = {}) {
  if (status && !MP_ISSUE_STATUSES.includes(status)) throw new Error('Estado inválido');
  const db = deps.db ?? getDb();
  const mp = 'mp' in deps ? deps.mp : defaultMpClient();
  const methodsById = deps.methodsById ?? await getPaymentMethodsById();
  const wanted = status ? [status] : MP_ISSUE_STATUSES;
  const orders = (await listOpenMpOrders(db))
    .filter((o) => o.status === 'confirmado' && (!localId || o.localId === localId));
  const out = [];
  for (const o of orders) {
    for (const [key, entry] of Object.entries(o.mp ?? {})) {
      if (!wanted.includes(entry?.status)) continue;
      out.push({
        orderId: o.id, number: o.number ?? o.id, localId: o.localId,
        date: isoOf(o.confirmedAt ?? o.sentAt ?? o.createdAt),
        customer: { name: o.customer?.name ?? '', docNumber: o.customer?.docNumber ?? '', phone: o.customer?.phone ?? '' },
        key, label: mpKeyLabel(key, methodsById), amount: entry.amount ?? null, mp: entry,
        candidates: entry.status === 'dudoso' ? await candidatesOf(o.id, key, entry.candidates, { db, mp }) : [],
      });
    }
  }
  return out.sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));
}

// Venta confirmada con ese cobro de Mercado Pago todavía abierto para administración.
function issueEntryOf(order, key) {
  if (!order) throw new Error('Venta no encontrada');
  if (order.status !== 'confirmado') throw new Error('La venta no está confirmada');
  const entry = order.mp?.[key];
  if (!entry) throw new Error('Esa venta no tiene ese cobro de Mercado Pago');
  if (!MP_ISSUE_STATUSES.includes(entry.status)) throw new Error(`Ese cobro ya está ${entry.status.replace('_', ' ')}`);
  return entry;
}

// Cambia un cobro de la venta en una transacción (y recalcula mpOpen). `apply`
// recibe el cobro actual y devuelve el nuevo; `extra(tx, entry)` escribe otras cosas.
function updateEntry(db, orderId, key, apply, extra = null) {
  const ref = db.collection(ORDERS).doc(orderId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const cur = snap.exists ? { id: orderId, ...snap.data() } : null;
    const entry = issueEntryOf(cur, key);
    const mp = { ...cur.mp, [key]: apply(entry) };
    const mpOpen = computeMpOpen({ ...cur, mp });
    if (extra) await extra(tx, entry);
    tx.update(ref, { mp, mpOpen, updatedAt: new Date() });
    return { ...cur, mp, mpOpen };
  });
}

async function orderNumberOf(db, orderId) {
  const snap = await db.collection(ORDERS).doc(orderId).get();
  return (snap.exists && snap.data().number) || orderId;
}

// Administración elige el pago de Mercado Pago de un cobro: tiene que existir,
// estar aprobado, coincidir en monto (±$1) y no estar ligado a otra venta.
// Queda verificado (la tarea lo concilia en la próxima vuelta).
export async function assignMpPayment(orderId, { key, paymentId } = {}, user, deps = {}) {
  const db = deps.db ?? getDb();
  const id = String(paymentId ?? '').trim();
  if (!key) throw new Error('Elegí el cobro');
  if (!PAYMENT_ID.test(id)) throw new Error('Escribí el número de operación de Mercado Pago (solo números)');
  const mp = mpOrNotConnected('mp' in deps ? deps.mp : defaultMpClient());
  const snap = await db.collection(ORDERS).doc(orderId).get();
  const entry = issueEntryOf(snap.exists ? { id: orderId, ...snap.data() } : null, key);

  let payment;
  try {
    payment = await mp.getPayment(id);
  } catch {
    throw httpError(MP_UNAVAILABLE, 502);
  }
  if (!payment) throw new Error('No existe ese pago en Mercado Pago');
  if (payment.status !== 'approved') throw new Error('Ese pago no está aprobado en Mercado Pago');
  // Transferencia con una transferencia; débito/crédito con un pago del posnet del local de la venta.
  const transfer = isTransferKey(key);
  if (payment.kind !== (transfer ? 'transfer' : 'posnet')) throw new Error(WRONG_KIND);
  if (!transfer) {
    const locale = await (deps.getLocale ?? defaultGetLocale)(snap.data().localId);
    if (!locale?.mpStoreId) throw new Error(NO_STORE_ID);
    if (String(payment.storeId ?? '') !== String(locale.mpStoreId)) throw new Error(OTHER_STORE);
  }
  if (Math.abs(Number(payment.amount) - Number(entry.amount)) > AMOUNT_TOLERANCE) {
    throw new Error(`El pago es de ${pesos(Number(payment.amount))} y el cobro de ${pesos(Number(entry.amount))}: no coincide`);
  }

  // Mismo criterio que la tarea: libre o ya de este cobro; de otra venta (u otro cobro), no.
  if (!await linkMpPayment(db, orderId, key, id)) {
    const owner = (await db.collection(MP_LINKS).doc(id).get()).data()?.orderId ?? orderId;
    throw new Error(`Ese pago ya está asignado a ${await orderNumberOf(db, owner)}`);
  }
  const checkedAt = new Date().toISOString();
  try {
    return await updateEntry(db, orderId, key, (cur) => {
      const { candidates: _c, error: _e, ...base } = cur;
      return { ...base, status: 'verificado', paymentId: id, checkedAt, resolvedBy: user?.name ?? null, resolvedAt: checkedAt };
    }, async (tx, cur) => {
      // El pago anterior del cobro (p. ej. devuelto) queda libre.
      const prev = cur.paymentId ? String(cur.paymentId) : null;
      if (!prev || prev === id) return;
      const prevRef = db.collection(MP_LINKS).doc(prev);
      const prevLink = await tx.get(prevRef);
      if (prevLink.exists && prevLink.data().orderId === orderId && prevLink.data().key === key) tx.delete(prevRef);
    });
  } catch (err) {
    // El cobro cambió mientras tanto: se suelta el pago recién ligado.
    const after = (await db.collection(ORDERS).doc(orderId).get()).data();
    if (String(after?.mp?.[key]?.paymentId ?? '') !== id) await db.collection(MP_LINKS).doc(id).delete();
    throw err;
  }
}

// Administración da por cerrado un cobro sin pago de Mercado Pago (no concilia).
export async function resolveMpPayment(orderId, { key, reason } = {}, user, deps = {}) {
  const db = deps.db ?? getDb();
  const why = String(reason ?? '').trim();
  if (!key) throw new Error('Elegí el cobro');
  if (!why) throw new Error('Escribí el motivo');
  const at = new Date().toISOString();
  return updateEntry(db, orderId, key, (cur) => ({
    ...cur, status: 'resuelto', resolvedBy: user?.name ?? null, resolvedReason: why, resolvedAt: at,
  }));
}

// Pagos aprobados del posnet del local (su mpStoreId) en ese día de Argentina
// (00 a 24 h) que no están ligados a ninguna venta del POS. Informativo.
export async function listMpSurplus({ localId, date } = {}, deps = {}) {
  if (!localId) throw new Error('Elegí el local');
  if (!DAY.test(String(date ?? ''))) throw new Error('Elegí una fecha válida');
  const from = new Date(`${date}T00:00:00-03:00`);
  if (Number.isNaN(from.getTime())) throw new Error('Elegí una fecha válida');
  const db = deps.db ?? getDb();
  const locale = await (deps.getLocale ?? defaultGetLocale)(localId);
  const storeId = locale?.mpStoreId ? String(locale.mpStoreId) : null;
  if (!storeId) throw new Error(NO_STORE_ID);
  const mp = mpOrNotConnected('mp' in deps ? deps.mp : defaultMpClient());
  let found;
  try {
    found = await mp.searchPayments({ from, to: new Date(from.getTime() + DAY_MS) });
  } catch {
    throw httpError(MP_UNAVAILABLE, 502);
  }
  const posnet = found.filter((p) => p.status === 'approved' && p.kind === 'posnet' && p.storeId === storeId);
  if (!posnet.length) return [];
  const used = await loadUsedMpIds(db, { ids: posnet.map((p) => p.id) });
  return posnet.filter((p) => !used.has(p.id))
    .map(({ id, amount, createdAt, payerDoc }) => ({ id, amount, createdAt, payerDoc }))
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
}

// Caja del día: transferencias de las ventas confirmadas del local que todavía
// no están acreditadas (pendiente, dudosa o no encontrada), con el cliente y
// el plazo. Solo lee Firestore (las ventas en el cruce: mpOpen).
export const CAJA_PENDING_TRANSFER_STATUSES = ['pendiente', 'dudoso', 'no_encontrado'];
export async function listPendingTransfers(localId, deps = {}) {
  if (!localId) throw new Error('Elegí el local');
  const db = deps.db ?? getDb();
  const methodsById = deps.methodsById ?? await getPaymentMethodsById();
  const out = [];
  for (const o of await listOpenMpOrders(db)) {
    if (o.status !== 'confirmado' || o.localId !== localId) continue;
    for (const [key, entry] of Object.entries(o.mp ?? {})) {
      if (!isTransferKey(key) || !CAJA_PENDING_TRANSFER_STATUSES.includes(entry?.status)) continue;
      out.push({
        orderId: o.id, number: o.number ?? o.id,
        customer: { name: o.customer?.name ?? '', phone: o.customer?.phone ?? '' },
        key, label: mpKeyLabel(key, methodsById), amount: entry.amount ?? null,
        deadline: entry.deadline ?? null, status: entry.status,
      });
    }
  }
  return out.sort((a, b) => String(a.deadline ?? '').localeCompare(String(b.deadline ?? '')));
}

// Todos los cobros de Mercado Pago de las ventas confirmadas en ese día de
// Argentina (opcional: de un local), en cualquier estado: verificado,
// pendiente, conciliado... con el n° de operación y el recibo de Odoo. Así
// administración ve también lo que salió bien. Solo lee Firestore.
export async function listMpDay({ localId = null, date } = {}, deps = {}) {
  if (!DAY.test(String(date ?? ''))) throw new Error('Elegí una fecha válida');
  const from = new Date(`${date}T00:00:00-03:00`);
  if (Number.isNaN(from.getTime())) throw new Error('Elegí una fecha válida');
  const db = deps.db ?? getDb();
  const methodsById = deps.methodsById ?? await getPaymentMethodsById();
  const snap = await db.collection(ORDERS)
    .where('confirmedAt', '>=', from).where('confirmedAt', '<', new Date(from.getTime() + DAY_MS)).get();
  const out = [];
  for (const d of snap.docs) {
    const o = d.data();
    if (localId && o.localId !== localId) continue;
    for (const [key, entry] of Object.entries(o.mp ?? {})) {
      out.push({
        orderId: d.id, number: o.number ?? d.id, localId: o.localId, orderStatus: o.status,
        date: isoOf(o.confirmedAt),
        customer: { name: o.customer?.name ?? '', docNumber: o.customer?.docNumber ?? '', phone: o.customer?.phone ?? '' },
        key, label: mpKeyLabel(key, methodsById), amount: entry?.amount ?? null, mp: entry ?? {},
        odooPaymentId: odooPaymentOf(o.odooPayments, key)?.paymentId ?? null,
      });
    }
  }
  return out.sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));
}
