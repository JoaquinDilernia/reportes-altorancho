// Cobros etapa 2: administración aprueba la caja cerrada de un local y el POS
// manda a Odoo lo que salió de la caja (gastos, retiros), los movimientos entre
// la caja con y sin factura y la diferencia del cierre. Los cobros ya entraron
// a Odoo al confirmar cada venta (etapa 1). Regla de administración (02/12):
// todo egreso se registra en el diario de la caja de la que sale la plata.
import { randomUUID } from 'node:crypto';
import { computeCashSummary, CASH_BOXES, CASH_METHOD_ID } from './posCash.mjs';
import { round2 } from './posPricing.mjs';
import { getDb } from './firestore.mjs';
import { getLocale, getSettings } from './posConfig.mjs';
import * as odoo from './posOdoo.mjs';

const pesos = (n) => `$ ${Number(n).toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
const usd = (n) => `US$ ${Number(n).toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
const asDate = (v) => (v?.toDate ? v.toDate() : v ? new Date(v) : new Date());
// Fecha contable: el día del cierre en Argentina.
const argDay = (v) => asDate(v).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });

const BOX_TEXT = { fiscal: 'Caja con factura', internal: 'Caja sin factura' };
const WITHDRAWAL_TEXT = { internal: 'Caja Interna central', fiscal: 'Caja Mayorista Pesos' };
const OUTFLOW_TEXT = { gasto: 'gasto', retiro: 'retiro' };

// Plan puro de lo que se manda a Odoo al aprobar. `decisions` (de
// administración): boxes[movId], categories[movId], differenceBox, registerSurplus.
// Cada asiento: diario, fecha, ref única (un reintento no lo duplica), monto y
// cuentas como { code } o { journalId } (= la cuenta de ese diario).
export function planCashClose(session, orders, { locale, settings, decisions = {} }) {
  const { expenseCategories, withdrawalJournalIds, lossAccountCode, gainAccountCode, sweepBoxes = [] } = settings.cashClose;
  // La caja que elige administración para un gasto o retiro sin caja cuenta para el saldo de cada caja.
  const movements = (session.movements ?? []).map((m) => (decisions.boxes?.[m.id] ? { ...m, box: decisions.boxes[m.id] } : m));
  const summary = computeCashSummary(orders, {
    openingCash: session.openingCash ?? 0, openingByBox: session.openingByBox ?? null,
    countedCash: session.countedCash ?? null, countedByBox: session.countedByBox ?? null, sentByBox: session.sentByBox ?? null,
    countedUsdByBox: session.countedUsdByBox ?? null, movements,
  });
  const journalOf = { fiscal: locale?.cashJournalId ?? null, internal: locale?.internalCashJournalId ?? null };
  const date = argDay(session.closedAt);
  const errors = [];
  const entries = [];
  const manual = [];
  const missingJournal = new Set();
  const journalFor = (box) => {
    if (!journalOf[box]) missingJournal.add(box);
    return journalOf[box];
  };
  // Para mostrar en la aprobación: qué cuenta es cada lado del asiento.
  const journalText = {
    [journalOf.fiscal]: `Caja ${locale?.name ?? ''} (con factura)`.replace('  ', ' '),
    [journalOf.internal]: `Caja Interna ${locale?.name ?? ''} (sin factura)`.replace('  ', ' '),
    [withdrawalJournalIds.internal]: 'Caja Interna central',
    [withdrawalJournalIds.fiscal]: 'Caja Mayorista Pesos',
  };
  const codeText = {
    ...Object.fromEntries(expenseCategories.filter((c) => c.accountCode).map((c) => [c.accountCode, c.label])),
    [lossAccountCode]: 'Pérdida por diferencia de efectivo', [gainAccountCode]: 'Ganancia por diferencia de efectivo',
  };
  const accountText = (a) => (a.code ? `${codeText[a.code] ?? 'Cuenta'} (${a.code})` : journalText[a.journalId] ?? `Diario ${a.journalId}`);
  const add = (key, box, label, amount, debit, credit) => {
    const journalId = journalFor(box);
    entries.push({
      key, journalId, date, ref: `POS caja ${session.id} · ${key}`, label: `${label} · ${locale?.name ?? session.localId}`, amount: round2(amount), debit, credit,
      journalText: journalText[journalId] ?? null, debitText: accountText(debit), creditText: accountText(credit),
    });
  };

  for (const m of movements.filter((x) => !x.voidedAt)) {
    if (m.type === 'gasto' || m.type === 'retiro') {
      const box = decisions.boxes?.[m.id] ?? m.box ?? null;
      if (!CASH_BOXES.includes(box)) errors.push(`Elegí de qué caja salió el ${OUTFLOW_TEXT[m.type]} "${m.concept}"`);
      let category = null;
      if (m.type === 'gasto') {
        category = expenseCategories.find((c) => c.id === (decisions.categories?.[m.id] ?? m.category)) ?? null;
        if (!category?.accountCode) errors.push(`Elegí el tipo de gasto de "${m.concept}"`);
      }
      if (!CASH_BOXES.includes(box) || (m.type === 'gasto' && !category?.accountCode)) continue;
      if (m.type === 'gasto') {
        const detail = m.concept && m.concept !== category.label ? `: ${m.concept}` : '';
        add(`gasto:${m.id}`, box, `Gasto ${category.label}${detail}`, m.amount, { code: category.accountCode }, { journalId: journalOf[box] });
      } else {
        add(`retiro:${m.id}`, box, `Retiro a ${WITHDRAWAL_TEXT[box]}`, m.amount, { journalId: withdrawalJournalIds[box] }, { journalId: journalOf[box] });
      }
    } else if (m.type === 'traspaso') {
      const [from, to] = m.direction === 'a_interna' ? ['fiscal', 'internal'] : ['internal', 'fiscal'];
      add(`traspaso:${m.id}`, from, `De ${BOX_TEXT[from].toLowerCase()} a ${BOX_TEXT[to].toLowerCase()}: ${m.concept}`, m.amount, { journalId: journalOf[to] }, { journalId: journalOf[from] });
      journalFor(to);
    } else if (m.type === 'ingreso_usd') {
      manual.push(`Dólares: ${usd(m.usdAmount)} a ${pesos(m.rate)}`);
    }
  }
  for (const o of orders.filter((x) => x.status === 'confirmado')) {
    const back = round2((o.refund?.cashBack ?? []).filter((r) => r.methodId === CASH_METHOD_ID).reduce((s, r) => s + r.amount, 0));
    // Desde el 02/12 el reintegro se registra en Odoo al confirmar (pago de la NC): solo va a mano lo que no se pudo.
    if (o.odooRefund) {
      if (o.odooRefund.unregistered >= 0.01) manual.push(`Reintegro en efectivo de ${o.number}: ${pesos(o.odooRefund.unregistered)} sin registrar en Odoo (sale de la ${BOX_TEXT[o.odooRefund.box].toLowerCase()})`);
    } else if (back > 0) manual.push(`Reintegro en efectivo de ${o.number}: ${pesos(back)}`);
  }

  // Cierre por caja (cada caja contada por separado): la diferencia va en su
  // caja y lo que el cajero manda a administración, a la central de esa caja
  // (sin factura → Caja Interna central, con factura → Caja Mayorista Pesos).
  // Lo que queda es el fondo del día siguiente: no se mueve.
  if (session.countedByBox) {
    let surplus = 0;
    for (const box of CASH_BOXES) {
      const { difference } = summary.byBox[box];
      if (difference < 0) add(`diferencia:${box}`, box, `Faltante de la ${BOX_TEXT[box].toLowerCase()}`, -difference, { code: lossAccountCode }, { journalId: journalOf[box] });
      else if (difference > 0 && decisions.registerSurplus) add(`diferencia:${box}`, box, `Sobrante de la ${BOX_TEXT[box].toLowerCase()}`, difference, { journalId: journalOf[box] }, { code: gainAccountCode });
      else if (difference > 0) surplus = round2(surplus + difference);
    }
    for (const box of CASH_BOXES) {
      const { sent } = summary.byBox[box];
      if (sent > 0) add(`envio:${box}`, box, `Envío a administración: ${BOX_TEXT[box].toLowerCase()} a ${WITHDRAWAL_TEXT[box]}`, sent, { journalId: withdrawalJournalIds[box] }, { journalId: journalOf[box] });
    }
    for (const box of missingJournal) errors.push(`El local no tiene la ${BOX_TEXT[box].toLowerCase()} configurada (Admin → Locales)`);
    return { summary, entries: errors.length ? [] : entries, errors, manual, surplus };
  }

  // Cajas cerradas con un solo conteo (antes del 02/12): diferencia en la caja
  // que elige administración y cierre de la caja sin factura a la central.
  const diff = summary.difference ?? 0;
  let surplus = 0;
  if (diff > 0 && !decisions.registerSurplus) surplus = diff;
  else if (diff !== 0) {
    const box = decisions.differenceBox ?? null;
    const what = diff < 0 ? 'faltante' : 'sobrante';
    if (!CASH_BOXES.includes(box)) errors.push(`Elegí de qué caja es el ${what} de ${pesos(Math.abs(diff))}`);
    else if (diff < 0) add('diferencia', box, 'Faltante de caja', -diff, { code: lossAccountCode }, { journalId: journalOf[box] });
    else add('diferencia', box, 'Sobrante de caja', diff, { journalId: journalOf[box] }, { code: gainAccountCode });
  }

  // Cierre: lo que queda del día en la caja (con la diferencia ya registrada)
  // pasa a la caja central: sin factura → Caja Interna central (CAIN). Como el
  // "CIERRE CAJA INTERNA" que hoy se hace a mano. Qué cajas: `sweepBoxes`.
  for (const box of sweepBoxes) {
    const recorded = diff < 0 || decisions.registerSurplus;
    const left = round2((summary.boxes?.[box] ?? 0) + (recorded && decisions.differenceBox === box ? diff : 0));
    if (left > 0) add(`cierre:${box}`, box, `Cierre: ${BOX_TEXT[box].toLowerCase()} a ${WITHDRAWAL_TEXT[box]}`, left, { journalId: withdrawalJournalIds[box] }, { journalId: journalOf[box] });
    else if (left < 0) manual.push(`La ${BOX_TEXT[box].toLowerCase()} del día dio negativo (${pesos(left)}): no se cerró a ${WITHDRAWAL_TEXT[box]}, revisala`);
  }

  for (const box of missingJournal) errors.push(`El local no tiene la ${BOX_TEXT[box].toLowerCase()} configurada (Admin → Locales)`);
  return { summary, entries: errors.length ? [] : entries, errors, manual, surplus };
}

// Manda a Odoo los asientos que faltan. Idempotente: salta los pasos ya
// guardados y adopta el asiento que ya está en Odoo con la misma ref (un
// reintento después de perder la respuesta). Resuelve todas las cuentas antes
// de crear el primero: una cuenta que falta no deja la caja a medias.
export async function runCashCloseEntries(entries, steps, deps) {
  const pending = entries.filter((e) => !steps[e.key]);
  if (!pending.length) return steps;
  const accts = pending.flatMap((e) => [e.debit, e.credit]);
  const codes = [...new Set(accts.filter((a) => a.code).map((a) => a.code))];
  const journals = [...new Set(accts.filter((a) => a.journalId).map((a) => a.journalId))];
  const byCode = codes.length ? await deps.findAccountIdsByCode(codes) : {};
  const byJournal = journals.length ? await deps.journalDefaultAccountIds(journals) : {};
  const idOf = (a) => {
    const id = a.code ? byCode[a.code] : byJournal[a.journalId];
    if (!id) throw new Error(a.code ? `No está la cuenta ${a.code} en Odoo` : `El diario ${a.journalId} de Odoo no tiene cuenta`);
    return id;
  };
  const planned = pending.map((e) => ({
    e,
    lines: [
      { accountId: idOf(e.debit), name: e.label, debit: e.amount, credit: 0 },
      { accountId: idOf(e.credit), name: e.label, debit: 0, credit: e.amount },
    ],
  }));
  let done = { ...steps };
  for (const { e, lines } of planned) {
    const found = await deps.findEntryByRef(e.ref);
    const move = found
      ? (found.state === 'posted' ? found : await deps.postEntry(found.id))
      : await deps.createPostedEntry({ journalId: e.journalId, date: e.date, ref: e.ref, lines });
    done = { ...done, [e.key]: { moveId: move.id, name: move.name ?? null } };
    await deps.saveSteps(done);
  }
  return done;
}

const SESSIONS = 'pos_cash_sessions';
const ORDERS = 'pos_orders';
const STALE_MS = 3 * 60 * 1000;

// Solo lo que se decide al aprobar, sin valores raros (Firestore rechaza undefined).
export function cleanDecisions(input) {
  const d = input ?? {};
  const pick = (obj, ok) => Object.fromEntries(Object.entries(obj ?? {}).filter(([k, v]) => typeof k === 'string' && ok(v)).map(([k, v]) => [k, String(v)]));
  return {
    boxes: pick(d.boxes, (v) => CASH_BOXES.includes(v)),
    categories: pick(d.categories, (v) => typeof v === 'string' && v.length <= 40),
    differenceBox: CASH_BOXES.includes(d.differenceBox) ? d.differenceBox : null,
    registerSurplus: d.registerSurplus === true,
  };
}

async function loadSessionPlan(sessionId, decisions, { db, loadContext }) {
  const ref = db.collection(SESSIONS).doc(sessionId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('No se encontró la caja'), { status: 404 });
  const session = { id: snap.id, ...snap.data() };
  const orders = (await db.collection(ORDERS).where('cashSessionId', '==', sessionId).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  const { locale, settings } = await loadContext(session.localId);
  return { ref, session, settings, plan: planCashClose(session, orders, { locale, settings, decisions }) };
}

// Lo que se mandaría a Odoo con estas decisiones (sin escribir nada), con los
// tipos de gasto que administración puede elegir (los que tienen cuenta).
export async function previewCashClose(sessionId, decisions, opts = {}) {
  const { session, settings, plan } = await loadSessionPlan(sessionId, cleanDecisions(decisions), withDefaults(opts));
  const expenseCategories = settings.cashClose.expenseCategories.filter((c) => c.accountCode).map(({ id, label }) => ({ id, label }));
  return { sessionId, status: session.status, approval: session.approval ?? null, expenseCategories, ...plan };
}

export async function approveCashSession(sessionId, rawDecisions, user, opts = {}) {
  const o = withDefaults(opts);
  let decisions = cleanDecisions(rawDecisions);
  let { ref, session, plan } = await loadSessionPlan(sessionId, decisions, o);
  // Si un intento anterior ya mandó algo a Odoo, se sigue con sus decisiones:
  // cambiarlas mezclaría asientos de dos planes distintos.
  const prior = session.approval;
  if (prior?.decisions && Object.keys(prior.steps ?? {}).length) {
    decisions = cleanDecisions(prior.decisions);
    ({ ref, session, plan } = await loadSessionPlan(sessionId, decisions, o));
  }
  if (session.status !== 'cerrada') throw new Error('La caja tiene que estar cerrada para aprobarla');
  if (session.approval?.status === 'aprobada') throw new Error('Esta caja ya está aprobada');
  if (plan.errors.length) throw new Error(plan.errors.join(' · '));
  // Lock: una sola aprobación a la vez (otra pestaña o un doble clic).
  const base = await o.db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data();
    const a = cur.approval;
    if (a?.status === 'aprobada') throw new Error('Esta caja ya está aprobada');
    const since = a?.since?.toMillis?.() ?? (a?.since ? new Date(a.since).getTime() : 0);
    if (a?.status === 'aprobando' && Date.now() - since < STALE_MS) throw new Error('La caja se está aprobando: esperá unos segundos');
    const next = { status: 'aprobando', since: new Date(), by: user, decisions, steps: a?.steps ?? {}, token: randomUUID() };
    tx.update(ref, { approval: next });
    return next;
  });
  // Cada escritura confirma que la caja sigue tomada por este intento (otro
  // admin pudo tomarla si este tardó más de STALE_MS) y renueva el lock.
  const writeIfMine = (approval) => o.db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data();
    if (cur.approval?.token !== base.token) throw Object.assign(new Error('Otra aprobación tomó esta caja: recargá para ver cómo quedó'), { lost: true });
    tx.update(ref, { approval });
  });
  let steps = base.steps;
  try {
    steps = await runCashCloseEntries(plan.entries, steps, {
      ...o.deps,
      saveSteps: async (s) => { steps = s; await writeIfMine({ ...base, since: new Date(), steps: s }); },
    });
  } catch (err) {
    if (!err.lost) await writeIfMine({ ...base, status: 'error', error: String(err?.message ?? err), failedAt: new Date(), steps }).catch(() => {});
    throw err;
  }
  const approval = {
    status: 'aprobada', scope: 'efectivo', approvedAt: new Date(), approvedBy: user, decisions, steps,
    difference: plan.summary.difference ?? 0, surplus: plan.surplus, manual: plan.manual,
    entries: plan.entries.map((e) => ({ key: e.key, label: e.label, amount: e.amount, journalId: e.journalId, moveId: steps[e.key]?.moveId ?? null, name: steps[e.key]?.name ?? null })),
  };
  await writeIfMine(approval);
  return { ...session, approval };
}

// La caja tiene el OK de administración para conciliar sus cobros de Mercado
// Pago (decisión 18/12/2026: efectivo y Mercado Pago se aprueban por separado).
// Las cajas aprobadas antes de separarlos (approval sin `scope`) cubrían todo.
export function isSessionMpApproved(session) {
  if (session?.mpApproval?.status === 'aprobada') return true;
  return session?.approval?.status === 'aprobada' && session.approval.scope !== 'efectivo';
}

// OK de Mercado Pago de una caja cerrada: no escribe en Odoo; la tarea de
// Mercado Pago concilia después los cobros de sus ventas (MP_RECONCILE=1).
export async function approveCashSessionMp(sessionId, user, { db = defaultDb() } = {}) {
  const ref = db.collection(SESSIONS).doc(sessionId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('No se encontró la caja'), { status: 404 });
    const session = { id: snap.id, ...snap.data() };
    if (session.status !== 'cerrada') throw new Error('La caja tiene que estar cerrada para aprobarla');
    if (isSessionMpApproved(session)) throw new Error('Mercado Pago de esta caja ya está aprobado');
    const mpApproval = { status: 'aprobada', approvedAt: new Date(), approvedBy: user };
    tx.update(ref, { mpApproval });
    return { ...session, mpApproval };
  });
}

function withDefaults({ db, deps, loadContext } = {}) {
  return {
    db: db ?? defaultDb(),
    deps: deps ?? defaultOdooDeps(),
    loadContext: loadContext ?? (async (localId) => ({ locale: await getLocale(localId), settings: await getSettings() })),
  };
}
const defaultDb = () => getDb();
const defaultOdooDeps = () => ({
  findAccountIdsByCode: odoo.findAccountIdsByCode,
  journalDefaultAccountIds: odoo.journalDefaultAccountIds,
  findEntryByRef: odoo.findEntryByRef,
  postEntry: odoo.postEntry,
  createPostedEntry: odoo.createPostedEntry,
});
