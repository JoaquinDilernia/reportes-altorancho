// Persistencia de cambios/devoluciones web en Firestore.
import { getDb } from './firestore.mjs';
import { assertTransition, canEdit, historyEntry, matchesQuery } from './posWebReturns.mjs';

const COL = 'pos_web_returns';
const COUNTERS = 'pos_counters';
const COUNTER_DOC = 'web_returns';
const BUSY_MSG = 'Otra persona está procesando esta solicitud';
export const BUSY_STALE_MS = 5 * 60 * 1000;
// Prioridad, responsable y notas tienen sus propias funciones (updateMeta,
// addNote); cambioLocal no cambia después del alta.
const PROTECTED_KEYS = ['status', 'number', 'busy', 'createdAt', 'updatedAt', 'history', 'odoo', 'id', 'notes', 'assignee', 'priority', 'cambioLocal'];
const SEARCH_CAP = 1000;

// Date y Timestamp de Firestore (en cualquier profundidad) -> string ISO.
function normalize(v) {
  if (v == null) return v;
  if (v instanceof Date) return v.toISOString();
  if (typeof v.toDate === 'function') return v.toDate().toISOString();
  if (Array.isArray(v)) return v.map(normalize);
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalize(x)]));
  return v;
}

const withId = (snap) => normalize({ ...snap.data(), id: snap.id });

async function readOrThrow(tx, ref) {
  const snap = await tx.get(ref);
  if (!snap.exists) throw new Error('Solicitud no encontrada');
  return withId(snap);
}

const isStale = (busy, now) => {
  const at = Date.parse(busy?.at);
  return !Number.isFinite(at) || now - at > BUSY_STALE_MS;
};

// Devuelve las entradas de historial extra si hay un busy vencido; tira si está vigente.
function checkBusy(cur, user, now) {
  if (!cur.busy) return [];
  if (!isStale(cur.busy, now)) throw new Error(BUSY_MSG);
  return [historyEntry('stale-busy-cleared', user, { action: cur.busy.action ?? null, by: cur.busy.by ?? null }, new Date(now))];
}

export async function createWebReturn(draft, user, now = new Date(), db = getDb()) {
  const counterRef = db.collection(COUNTERS).doc(COUNTER_DOC);
  const ref = db.collection(COL).doc();
  return db.runTransaction(async (tx) => {
    const c = await tx.get(counterRef);
    const next = c.exists ? Number(c.data().next) || 1 : 1;
    const doc = {
      ...draft,
      priority: draft.priority || 'normal', assignee: draft.assignee ?? null, cambioLocal: !!draft.cambioLocal, notes: [],
      number: `CW-${String(next).padStart(6, '0')}`,
      status: 'pendiente_aprobacion',
      history: [historyEntry('created', user, null, now)],
      createdAt: now, updatedAt: now, busy: null,
    };
    tx.set(counterRef, { next: next + 1 }, { merge: true });
    tx.set(ref, doc);
    return normalize({ ...doc, id: ref.id });
  });
}

export async function getWebReturn(id, db = getDb()) {
  const snap = await db.collection(COL).doc(id).get();
  if (!snap.exists) throw new Error('Solicitud no encontrada');
  return withId(snap);
}


const tsMs = (t) => (t?.toMillis ? t.toMillis() : t?._seconds != null ? t._seconds * 1000 : t?.seconds != null ? t.seconds * 1000 : Date.parse(t ?? '') || 0);
export async function listWebReturns({ status, q, limit = 100 } = {}, db = getDb()) {
  let query = db.collection(COL);
  if (Array.isArray(status)) { if (status.length) query = query.where('status', 'in', status); }
  else if (status) query = query.where('status', '==', status);
  const needle = String(q ?? '').trim().toLowerCase();
  // Con filtro de estado no se ordena en Firestore (status + createdAt pide un
  // índice compuesto): se trae hasta el tope y se ordena acá. Son pocas.
  const filtered = Array.isArray(status) ? status.length > 0 : !!status;
  const cap = filtered ? Math.max(SEARCH_CAP, limit) : (needle ? SEARCH_CAP : limit);
  const snap = filtered
    ? await query.limit(cap).get()
    : await query.orderBy('createdAt', 'desc').limit(cap).get();
  let rows = snap.docs.map(withId);
  if (filtered) rows.sort((x, y) => tsMs(y.createdAt) - tsMs(x.createdAt));
  if (needle) {
    rows = rows.filter((r) => matchesQuery(r, needle)).slice(0, limit);
  }
  return rows;
}

export async function countPending(db = getDb()) {
  const snap = await db.collection(COL).where('status', '==', 'pendiente_aprobacion').get();
  return snap.size;
}

// Solicitudes que todavía ocupan unidades de una compra (para no devolver dos
// veces lo mismo). Un solo where: no necesita índice compuesto.
export const ACTIVE_STATUSES = ['pendiente_aprobacion', 'aprobada'];
export async function listActiveWebReturns(db = getDb()) {
  const snap = await db.collection(COL).where('status', 'in', ACTIVE_STATUSES).get();
  return snap.docs.map(withId);
}

export async function updateDraft(id, patch, user, now = Date.now(), db = getDb()) {
  const ref = db.collection(COL).doc(id);
  return db.runTransaction(async (tx) => {
    const cur = await readOrThrow(tx, ref);
    if (!canEdit(cur)) throw new Error('Esta solicitud ya no se puede editar');
    const extra = checkBusy(cur, user, now);
    const clean = Object.fromEntries(Object.entries(patch || {}).filter(([k, v]) => !PROTECTED_KEYS.includes(k) && v !== undefined));
    const changed = Object.keys(clean).filter((k) => JSON.stringify(clean[k]) !== JSON.stringify(cur[k]));
    const history = [...(cur.history || []), ...extra, historyEntry('edited', user, changed, new Date(now))];
    const upd = { ...clean, history, updatedAt: new Date(now) };
    if (extra.length) upd.busy = null;
    tx.update(ref, upd);
    return normalize({ ...cur, ...upd });
  });
}

export async function claimTransition(id, action, user, extra = {}, now = Date.now(), db = getDb()) {
  const ref = db.collection(COL).doc(id);
  return db.runTransaction(async (tx) => {
    const cur = await readOrThrow(tx, ref);
    assertTransition(cur, action);
    const cleared = checkBusy(cur, user, now);
    const busy = { ...extra, action, by: user, at: new Date(now) };
    const upd = { busy };
    if (cleared.length) upd.history = [...(cur.history || []), ...cleared];
    tx.update(ref, upd);
    return { request: normalize({ ...cur, ...upd }), previousStatus: cur.status };
  });
}

export async function finishTransition(id, { status, patch = {}, user, action }, db = getDb()) {
  const ref = db.collection(COL).doc(id);
  return db.runTransaction(async (tx) => {
    const cur = await readOrThrow(tx, ref);
    const now = new Date();
    const upd = {
      ...patch, status, busy: null, updatedAt: now,
      history: [...(cur.history || []), historyEntry(action, user, null, now)],
    };
    tx.update(ref, upd);
    return normalize({ ...cur, ...upd });
  });
}

export async function failTransition(id, error, db = getDb()) {
  const ref = db.collection(COL).doc(id);
  await db.runTransaction(async (tx) => {
    const cur = await readOrThrow(tx, ref);
    const odoo = { ...(cur.odoo || {}), error: { message: String(error?.message ?? error), at: new Date() } };
    tx.update(ref, { busy: null, odoo, updatedAt: new Date() });
  });
}

export async function saveOdooSteps(id, steps, db = getDb()) {
  const ref = db.collection(COL).doc(id);
  await db.runTransaction(async (tx) => {
    const cur = await readOrThrow(tx, ref);
    tx.update(ref, { odoo: { ...(cur.odoo || {}), steps }, updatedAt: new Date() });
  });
}

export const MAX_EVIDENCE = 20;

// Suma un archivo de evidencia dentro de la transacción: dos subidas en
// paralelo (el bot manda varias fotos seguidas) no se pisan.
export async function appendEvidence(id, item, user, now = Date.now(), db = getDb()) {
  const ref = db.collection(COL).doc(id);
  return db.runTransaction(async (tx) => {
    const cur = await readOrThrow(tx, ref);
    if (!canEdit(cur)) throw new Error('Esta solicitud ya no se puede editar');
    const extra = checkBusy(cur, user, now);
    const evidence = [...(cur.evidence || [])];
    if (evidence.length >= MAX_EVIDENCE) throw new Error(`Se pueden cargar hasta ${MAX_EVIDENCE} archivos`);
    evidence.push(item);
    const history = [...(cur.history || []), ...extra, historyEntry('evidence', user, { storagePath: item?.storagePath ?? null }, new Date(now))];
    const upd = { evidence, history, updatedAt: new Date(now) };
    if (extra.length) upd.busy = null;
    tx.update(ref, upd);
    return normalize({ ...cur, ...upd });
  });
}

// Etiqueta de envío: solo con la solicitud aprobada (después del ok en Odoo).
export async function setLabel(id, labelPath, user, now = Date.now(), db = getDb()) {
  const ref = db.collection(COL).doc(id);
  return db.runTransaction(async (tx) => {
    const cur = await readOrThrow(tx, ref);
    if (cur.status !== 'aprobada') throw new Error('La etiqueta se carga con la solicitud aprobada');
    const extra = checkBusy(cur, user, now);
    const logistics = { ...(cur.logistics || {}), labelPath };
    const history = [...(cur.history || []), ...extra, historyEntry('label', user, { labelPath }, new Date(now))];
    const upd = { logistics, history, updatedAt: new Date(now) };
    if (extra.length) upd.busy = null;
    tx.update(ref, upd);
    return normalize({ ...cur, ...upd });
  });
}

// Prioridad y responsable: en cualquier estado, sin mirar busy (no pisa nada
// de una transición en curso). patch ya viene limpio (metaPatch): solo lo que
// cambia. Sin cambios no escribe nada.
export async function updateMeta(id, patch, user, now = Date.now(), db = getDb()) {
  const ref = db.collection(COL).doc(id);
  return db.runTransaction(async (tx) => {
    const cur = await readOrThrow(tx, ref);
    const keys = Object.keys(patch || {}).filter((k) => k === 'priority' || k === 'assignee');
    if (!keys.length) return cur;
    const diff = Object.fromEntries(keys.map((k) => [k, { from: cur[k] ?? (k === 'priority' ? 'normal' : null), to: patch[k] }]));
    const upd = {
      ...Object.fromEntries(keys.map((k) => [k, patch[k]])),
      history: [...(cur.history || []), historyEntry('meta', user, diff, new Date(now))],
      updatedAt: new Date(now),
    };
    tx.update(ref, upd);
    return normalize({ ...cur, ...upd });
  });
}

// Notas internas (nunca se le muestran al cliente): en cualquier estado.
export async function addNote(id, text, user, now = Date.now(), db = getDb()) {
  const ref = db.collection(COL).doc(id);
  return db.runTransaction(async (tx) => {
    const cur = await readOrThrow(tx, ref);
    const at = new Date(now);
    const upd = {
      notes: [...(cur.notes || []), { at, by: user, text }],
      history: [...(cur.history || []), historyEntry('note', user, null, at)],
      updatedAt: at,
    };
    tx.update(ref, upd);
    return normalize({ ...cur, ...upd });
  });
}
