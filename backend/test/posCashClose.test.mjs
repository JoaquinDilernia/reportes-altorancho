import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCashClose, runCashCloseEntries, approveCashSession, approveCashSessionMp, isSessionMpApproved } from '../posCashClose.mjs';
import { createFakeFirestore } from './helpers/fakeFirestore.mjs';
import { withSettingsDefaults } from '../posConfig.mjs';

const settings = withSettingsDefaults({});
const locale = { id: 'BL', name: 'Belgrano', cashJournalId: 67, internalCashJournalId: 66 };
// 15:00 en Argentina del 02/12 (18:00 UTC).
const closedAt = new Date('2026-12-02T18:00:00Z');
const sale = (amount, invoiceMode = 'internal') => ({
  id: `o${amount}`, status: 'confirmado', invoiceMode, payments: [{ methodId: 'efectivo' }], totals: { total: amount, collect: amount },
});
const mov = (id, type, amount, extra = {}) => ({ id, type, amount, concept: extra.concept ?? type, at: closedAt, by: 'Caja', ...extra });
const session = (over = {}) => ({ id: 'S1', localId: 'BL', status: 'cerrada', openingCash: 0, countedCash: 0, closedAt, movements: [], ...over });
const plan = (s, orders = [], decisions = {}) => planCashClose(s, orders, { locale, settings, decisions });
const brief = (e) => [e.key, e.journalId, e.debit, e.credit, e.amount];

test('planCashClose: el ejemplo de Belgrano (entran 10 sin factura, gasto de librería 5, retiro 5)', () => {
  const s = session({ movements: [
    mov('g1', 'gasto', 5, { box: 'internal', category: 'libreria', concept: 'Resmas' }),
    mov('r1', 'retiro', 5, { box: 'internal' }),
  ] });
  const p = plan(s, [sale(10)]);
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.entries.map(brief), [
    ['gasto:g1', 66, { code: '5.3.1.01.120' }, { journalId: 66 }, 5],
    ['retiro:r1', 66, { journalId: 52 }, { journalId: 66 }, 5],
  ]);
  assert.equal(p.entries[0].date, '2026-12-02');
  assert.equal(p.entries[0].ref, 'POS caja S1 · gasto:g1');
  assert.match(p.entries[0].label, /Librería.*Resmas/);
  assert.equal(p.summary.difference, 0);
});

test('planCashClose: con factura, el gasto y el retiro van en la caja del local y el retiro a Caja Mayorista', () => {
  const s = session({ countedCash: 50, movements: [
    mov('g1', 'gasto', 20, { box: 'fiscal', category: 'almacen' }),
    mov('r1', 'retiro', 30, { box: 'fiscal' }),
  ] });
  assert.deepEqual(plan(s, [sale(100, 'fiscal')]).entries.map(brief), [
    ['gasto:g1', 67, { code: '5.2.1.01.140' }, { journalId: 67 }, 20],
    ['retiro:r1', 67, { journalId: 44 }, { journalId: 67 }, 30],
  ]);
});

test('planCashClose: movimiento entre cajas en el diario de la caja de origen; anulados no van', () => {
  const s = session({ movements: [
    mov('t1', 'traspaso', 30, { direction: 'a_interna' }),
    mov('t2', 'traspaso', 10, { direction: 'a_fiscal' }),
    mov('x', 'gasto', 99, { box: 'fiscal', category: 'libreria', voidedAt: closedAt }),
  ] });
  assert.deepEqual(plan(s).entries.map(brief), [
    ['traspaso:t1', 67, { journalId: 66 }, { journalId: 67 }, 30],
    ['traspaso:t2', 66, { journalId: 67 }, { journalId: 66 }, 10],
    ['cierre:internal', 66, { journalId: 52 }, { journalId: 66 }, 20],
  ]);
});

test('planCashClose: sin caja o con gasto "Otro" pide decidir; las decisiones de administración completan', () => {
  const s = session({ countedCash: 0, movements: [
    mov('g1', 'gasto', 5, { concept: 'Comida' }),
    mov('g2', 'gasto', 5, { box: 'internal', category: 'otro', concept: 'Taxi' }),
    mov('r1', 'retiro', 5),
  ] });
  const p = plan(s, [sale(15)]);
  assert.deepEqual(p.entries, []);
  assert.deepEqual(p.errors, [
    'Elegí de qué caja salió el gasto "Comida"',
    'Elegí el tipo de gasto de "Comida"',
    'Elegí el tipo de gasto de "Taxi"',
    'Elegí de qué caja salió el retiro "retiro"',
  ]);
  const ok = plan(s, [sale(15)], { boxes: { g1: 'fiscal', r1: 'internal' }, categories: { g1: 'almacen', g2: 'mantenimiento' } });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.entries.map(brief), [
    ['gasto:g1', 67, { code: '5.2.1.01.140' }, { journalId: 67 }, 5],
    ['gasto:g2', 66, { code: '5.1.2.01.120' }, { journalId: 66 }, 5],
    ['retiro:r1', 66, { journalId: 52 }, { journalId: 66 }, 5],
    ['cierre:internal', 66, { journalId: 52 }, { journalId: 66 }, 5],
  ]);
});

test('planCashClose: faltante a Pérdida en la caja que elige administración', () => {
  const s = session({ countedCash: 90 });
  const p = plan(s, [sale(100)]);
  assert.deepEqual(p.errors, ['Elegí de qué caja es el faltante de $ 10']);
  assert.deepEqual(plan(s, [sale(100)], { differenceBox: 'internal' }).entries.map(brief), [
    ['diferencia', 66, { code: '999000000001' }, { journalId: 66 }, 10],
    ['cierre:internal', 66, { journalId: 52 }, { journalId: 66 }, 90],
  ]);
});

test('planCashClose: sobrante solo con confirmación, a Ganancia', () => {
  const s = session({ countedCash: 110 });
  const unconfirmed = plan(s, [sale(100)]);
  assert.deepEqual(unconfirmed.errors, []);
  assert.deepEqual(unconfirmed.entries.map(brief), [['cierre:internal', 66, { journalId: 52 }, { journalId: 66 }, 100]]);
  assert.equal(unconfirmed.surplus, 10);
  assert.deepEqual(plan(s, [sale(100)], { registerSurplus: true }).errors, ['Elegí de qué caja es el sobrante de $ 10']);
  assert.deepEqual(plan(s, [sale(100)], { registerSurplus: true, differenceBox: 'fiscal' }).entries.map(brief), [
    ['diferencia', 67, { journalId: 67 }, { code: '999000000002' }, 10],
    ['cierre:internal', 66, { journalId: 52 }, { journalId: 66 }, 100],
  ]);
});

test('planCashClose: dólares y reintegros en efectivo quedan para cargar a mano', () => {
  const s = session({ countedCash: -20, movements: [mov('u1', 'ingreso_usd', 110000, { usdAmount: 100, rate: 1100 })] });
  const refund = { id: 'd1', number: 'BL-0020', status: 'confirmado', kind: 'devolucion', invoiceMode: 'fiscal', payments: [], totals: { total: 0, collect: 0 }, refund: { cashBack: [{ methodId: 'efectivo', amount: 20 }] } };
  const p = plan(s, [refund]);
  assert.deepEqual(p.manual, ['Dólares: US$ 100 a $ 1.100', 'Reintegro en efectivo de BL-0020: $ 20']);
});

test('planCashClose: los dólares contados por caja llegan a la vista previa de la aprobación', () => {
  const usdSale = {
    id: 'u1', status: 'confirmado', invoiceMode: 'fiscal', totals: { total: 50000, collect: 50000 },
    payments: [{ methodId: 'efectivo_usd', detailId: null, amount: 50000, usd: 40, change: 16600, rate: 1665 }],
  };
  const p = plan(session({ countedUsdByBox: { fiscal: 39, internal: 0 } }), [usdSale]);
  assert.deepEqual(p.summary.usdByBox.fiscal, { expected: 40, counted: 39, difference: -1 });
  assert.deepEqual(p.summary.usdByBox.internal, { expected: 0, counted: 0, difference: 0 });
});

test('planCashClose: local sin caja configurada en Odoo → error, no asiento', () => {
  const s = session({ movements: [mov('g1', 'gasto', 5, { box: 'internal', category: 'libreria' })] });
  const p = planCashClose(s, [], { locale: { ...locale, internalCashJournalId: null }, settings, decisions: {} });
  assert.deepEqual(p.errors, ['El local no tiene la caja sin factura configurada (Admin → Locales)']);
  assert.deepEqual(p.entries, []);
});

// Odoo falso: cuentas por código, cuenta de cada diario y asientos por ref.
function fakeOdoo({ existing = [], failOn = null } = {}) {
  const created = [];
  const saved = [];
  const moves = [...existing];
  const deps = {
    findAccountIdsByCode: async (codes) => Object.fromEntries(codes.filter((c) => c !== 'falta').map((c) => [c, `acc:${c}`])),
    journalDefaultAccountIds: async (ids) => Object.fromEntries(ids.map((id) => [id, `jacc:${id}`])),
    findEntryByRef: async (ref) => moves.find((m) => m.ref === ref) ?? null,
    postEntry: async (id) => { const m = moves.find((x) => x.id === id); m.state = 'posted'; return { id, name: m.name, state: 'posted' }; },
    createPostedEntry: async (vals) => {
      if (failOn && vals.ref.endsWith(failOn)) throw new Error('Odoo caído');
      const m = { id: 100 + moves.length, name: `CIB/${moves.length + 1}`, state: 'posted', ...vals };
      moves.push(m);
      created.push(vals);
      return { id: m.id, name: m.name, state: 'posted' };
    },
    saveSteps: async (steps) => { saved.push(structuredClone(steps)); },
  };
  return { deps, created, saved, moves };
}
const entry = (key, debit, credit, amount = 5) => ({ key, journalId: 66, date: '2026-12-02', ref: `POS caja S1 · ${key}`, label: key, amount, debit, credit });

test('runCashCloseEntries: un asiento publicado por operación, con sus dos líneas, y guarda cada paso', async () => {
  const { deps, created, saved } = fakeOdoo();
  const steps = await runCashCloseEntries([
    entry('gasto:g1', { code: '5.3.1.01.120' }, { journalId: 66 }),
    entry('retiro:r1', { journalId: 52 }, { journalId: 66 }, 7),
  ], {}, deps);
  assert.deepEqual(created.map((c) => [c.journalId, c.date, c.ref, c.lines]), [
    [66, '2026-12-02', 'POS caja S1 · gasto:g1', [
      { accountId: 'acc:5.3.1.01.120', name: 'gasto:g1', debit: 5, credit: 0 },
      { accountId: 'jacc:66', name: 'gasto:g1', debit: 0, credit: 5 },
    ]],
    [66, '2026-12-02', 'POS caja S1 · retiro:r1', [
      { accountId: 'jacc:52', name: 'retiro:r1', debit: 7, credit: 0 },
      { accountId: 'jacc:66', name: 'retiro:r1', debit: 0, credit: 7 },
    ]],
  ]);
  assert.equal(saved.length, 2);
  assert.deepEqual(steps, { 'gasto:g1': { moveId: 100, name: 'CIB/1' }, 'retiro:r1': { moveId: 101, name: 'CIB/2' } });
});

test('runCashCloseEntries: un reintento no duplica (salta lo guardado y adopta lo que ya está en Odoo por ref)', async () => {
  const { deps, created } = fakeOdoo({ existing: [{ id: 50, name: 'CIB/9', state: 'draft', ref: 'POS caja S1 · retiro:r1' }] });
  const steps = await runCashCloseEntries([
    entry('gasto:g1', { code: '5.3.1.01.120' }, { journalId: 66 }),
    entry('retiro:r1', { journalId: 52 }, { journalId: 66 }),
  ], { 'gasto:g1': { moveId: 1, name: 'CIB/1' } }, deps);
  assert.equal(created.length, 0);
  assert.deepEqual(steps['retiro:r1'], { moveId: 50, name: 'CIB/9' });
});

test('runCashCloseEntries: cuenta inexistente en Odoo → no crea nada; falla a mitad → quedan guardados los anteriores', async () => {
  const a = fakeOdoo();
  await assert.rejects(runCashCloseEntries([entry('gasto:g1', { journalId: 66 }, { journalId: 66 }), entry('gasto:g2', { code: 'falta' }, { journalId: 66 })], {}, a.deps), /cuenta falta/);
  assert.equal(a.created.length, 0);
  const b = fakeOdoo({ failOn: 'r1' });
  await assert.rejects(runCashCloseEntries([entry('gasto:g1', { code: 'x' }, { journalId: 66 }), entry('retiro:r1', { journalId: 52 }, { journalId: 66 })], {}, b.deps), /Odoo caído/);
  assert.deepEqual(Object.keys(b.saved.at(-1)), ['gasto:g1']);
});

async function seed(db, over = {}) {
  await db.collection('pos_cash_sessions').doc('S1').set(session({ countedCash: 5, movements: [mov('g1', 'gasto', 5, { box: 'internal', category: 'libreria' })], ...over }));
  await db.collection('pos_orders').doc('o10').set({ ...sale(10), cashSessionId: 'S1' });
}
const ctxFor = () => ({ loadContext: async () => ({ locale, settings }) });

test('approveCashSession: manda a Odoo, deja la caja aprobada con quién y cuándo, y no se aprueba dos veces', async () => {
  const db = createFakeFirestore();
  await seed(db);
  const { deps, created } = fakeOdoo();
  const res = await approveCashSession('S1', {}, 'Admin', { db, deps, ...ctxFor() });
  assert.equal(res.approval.status, 'aprobada');
  assert.equal(res.approval.approvedBy, 'Admin');
  assert.equal(created.length, 2);
  const stored = (await db.collection('pos_cash_sessions').doc('S1').get()).data();
  assert.equal(stored.approval.status, 'aprobada');
  assert.deepEqual(stored.approval.entries.map((e) => [e.key, e.name, e.amount]), [['gasto:g1', 'CIB/1', 5], ['cierre:internal', 'CIB/2', 5]]);
  await assert.rejects(approveCashSession('S1', {}, 'Admin', { db, deps, ...ctxFor() }), /ya está aprobada/);
});

test('approveCashSession: caja abierta o con decisiones pendientes → no toca Odoo', async () => {
  const db = createFakeFirestore();
  await seed(db, { status: 'abierta' });
  const { deps, created } = fakeOdoo();
  await assert.rejects(approveCashSession('S1', {}, 'Admin', { db, deps, ...ctxFor() }), /cerrada/);
  await seed(db, { countedCash: 0 });
  await assert.rejects(approveCashSession('S1', {}, 'Admin', { db, deps, ...ctxFor() }), /faltante/);
  assert.equal(created.length, 0);
});

test('approveCashSession: si Odoo falla queda en error con lo hecho, y el reintento sigue sin duplicar', async () => {
  const db = createFakeFirestore();
  await seed(db, { movements: [mov('g1', 'gasto', 5, { box: 'internal', category: 'libreria' }), mov('r1', 'retiro', 1, { box: 'internal' })], countedCash: 4 });
  const broken = fakeOdoo({ failOn: 'r1' });
  await assert.rejects(approveCashSession('S1', {}, 'Admin', { db, deps: broken.deps, ...ctxFor() }), /Odoo caído/);
  const mid = (await db.collection('pos_cash_sessions').doc('S1').get()).data().approval;
  assert.equal(mid.status, 'error');
  assert.match(mid.error, /Odoo caído/);
  assert.deepEqual(Object.keys(mid.steps), ['gasto:g1']);
  const ok = fakeOdoo();
  const res = await approveCashSession('S1', {}, 'Admin', { db, deps: ok.deps, ...ctxFor() });
  assert.equal(res.approval.status, 'aprobada');
  assert.deepEqual(ok.created.map((c) => c.ref), ['POS caja S1 · retiro:r1', 'POS caja S1 · cierre:internal']);
});

test('planCashClose: cada asiento dice en palabras el diario y las cuentas (para la pantalla de aprobación)', () => {
  const s = session({ countedCash: 3, movements: [mov('g1', 'gasto', 5, { box: 'internal', category: 'libreria' }), mov('r1', 'retiro', 1, { box: 'fiscal' })] });
  const p = plan(s, [sale(10)], { differenceBox: 'internal' });
  assert.deepEqual(p.entries.map((e) => [e.journalText, e.debitText, e.creditText]), [
    ['Caja Interna Belgrano (sin factura)', 'Librería (5.3.1.01.120)', 'Caja Interna Belgrano (sin factura)'],
    ['Caja Belgrano (con factura)', 'Caja Mayorista Pesos', 'Caja Belgrano (con factura)'],
    ['Caja Interna Belgrano (sin factura)', 'Pérdida por diferencia de efectivo (999000000001)', 'Caja Interna Belgrano (sin factura)'],
    ['Caja Interna Belgrano (sin factura)', 'Caja Interna central', 'Caja Interna Belgrano (sin factura)'],
  ]);
});

test('previewCashClose: no escribe nada y trae los tipos de gasto que tienen cuenta', async () => {
  const db = createFakeFirestore();
  await seed(db);
  const { previewCashClose } = await import('../posCashClose.mjs');
  const p = await previewCashClose('S1', {}, { db, ...ctxFor() });
  assert.deepEqual(p.expenseCategories.map((c) => c.id), ['mantenimiento', 'envios', 'libreria', 'almacen']);
  assert.equal(p.entries.length, 2);
  assert.equal((await db.collection('pos_cash_sessions').doc('S1').get()).data().approval, undefined);
});

test('planCashClose: al aprobar, lo que queda en la caja sin factura pasa a Caja Interna central', () => {
  // Entran 3.742,50 sin factura, gasto de librería 10: quedan 3.732,50 en la caja interna del local.
  const s = session({ countedCash: 3732.5, movements: [mov('g1', 'gasto', 10, { box: 'internal', category: 'libreria' })] });
  const p = plan(s, [sale(3742.5)]);
  assert.deepEqual(p.entries.map(brief), [
    ['gasto:g1', 66, { code: '5.3.1.01.120' }, { journalId: 66 }, 10],
    ['cierre:internal', 66, { journalId: 52 }, { journalId: 66 }, 3732.5],
  ]);
  assert.deepEqual([p.entries[1].debitText, p.entries[1].creditText], ['Caja Interna central', 'Caja Interna Belgrano (sin factura)']);
});

test('planCashClose: el cierre a Caja Interna descuenta el faltante de esa caja y usa la caja que eligió administración', () => {
  // 100 sin factura; un gasto viejo sin caja (admin dice: sin factura) de 20; contado 70 → faltante 10 de la caja sin factura.
  const s = session({ countedCash: 70, movements: [mov('g1', 'gasto', 20, { category: 'almacen' })] });
  const p = plan(s, [sale(100)], { boxes: { g1: 'internal' }, differenceBox: 'internal' });
  assert.deepEqual(p.entries.map(brief).at(-1), ['cierre:internal', 66, { journalId: 52 }, { journalId: 66 }, 70]);
  // La caja con factura no se cierra sola (configurable).
  assert.equal(plan(session({ countedCash: 50 }), [sale(50, 'fiscal')]).entries.length, 0);
});

test('planCashClose: cierre por caja → diferencia en su caja y envío a administración de lo que se manda (no todo)', () => {
  // Con factura: fondo 0 + 1000 vendidos; contado 990 (faltan 10); mandan 900. Sin factura: 500; contado 500; mandan 450.
  const s = session({
    openingCash: 0, openingByBox: { fiscal: 0, internal: 0 },
    countedCash: 1490, countedByBox: { fiscal: 990, internal: 500 }, sentByBox: { fiscal: 900, internal: 450 },
  });
  const p = plan(s, [sale(1000, 'fiscal'), sale(500)]);
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.entries.map(brief), [
    ['diferencia:fiscal', 67, { code: '999000000001' }, { journalId: 67 }, 10],
    ['envio:fiscal', 67, { journalId: 44 }, { journalId: 67 }, 900],
    ['envio:internal', 66, { journalId: 52 }, { journalId: 66 }, 450],
  ]);
  assert.match(p.entries[2].label, /Envío a administración/);
});

test('planCashClose: cierre por caja con sobrante → solo con confirmación; sin enviar nada no hay envío', () => {
  const s = session({ countedCash: 520, countedByBox: { fiscal: 0, internal: 520 }, sentByBox: { fiscal: 0, internal: 0 } });
  const p = plan(s, [sale(500)]);
  assert.deepEqual(p.entries, []);
  assert.equal(p.surplus, 20);
  assert.deepEqual(plan(s, [sale(500)], { registerSurplus: true }).entries.map(brief), [
    ['diferencia:internal', 66, { journalId: 66 }, { code: '999000000002' }, 20],
  ]);
});

test('planCashClose: reintegro en efectivo ya registrado en Odoo no va a mano; lo no registrado sí', () => {
  const base = { id: 'd1', number: 'BL-0021', status: 'confirmado', kind: 'devolucion', invoiceMode: 'none', payments: [], totals: { total: 0, collect: 0 }, refund: { cashBack: [{ methodId: 'efectivo', amount: 20 }] } };
  const s = session({ countedCash: -20 });
  assert.deepEqual(plan(s, [{ ...base, odooRefund: { box: 'internal', payments: { 501: 20 }, unregistered: 0 } }]).manual.filter((t) => t.startsWith('Reintegro')), []);
  assert.deepEqual(plan(s, [{ ...base, odooRefund: { box: 'internal', payments: { 501: 15 }, unregistered: 5 } }]).manual.filter((t) => t.startsWith('Reintegro')), ['Reintegro en efectivo de BL-0021: $ 5 sin registrar en Odoo (sale de la caja sin factura)']);
});

test('approveCashSession: el reintento después de mandar algo usa las decisiones del primer intento', async () => {
  const db = createFakeFirestore();
  await seed(db, { movements: [mov('g1', 'gasto', 5, { category: 'libreria' })], countedCash: 5 });
  const broken = fakeOdoo({ failOn: 'cierre:internal' });
  await assert.rejects(approveCashSession('S1', { boxes: { g1: 'internal' } }, 'Admin', { db, deps: broken.deps, ...ctxFor() }), /Odoo caído/);
  const ok = fakeOdoo();
  const res = await approveCashSession('S1', { boxes: { g1: 'fiscal' } }, 'Admin', { db, deps: ok.deps, ...ctxFor() });
  assert.equal(res.approval.decisions.boxes.g1, 'internal');
  assert.deepEqual(ok.created.map((c) => [c.ref, c.lines[0].debit]), [['POS caja S1 · cierre:internal', 5]]);
});

test('approveCashSession: si otra aprobación tomó la caja, esta se frena y no pisa su estado', async () => {
  const db = createFakeFirestore();
  await seed(db, { movements: [mov('g1', 'gasto', 5, { box: 'internal', category: 'libreria' }), mov('r1', 'retiro', 1, { box: 'internal' })], countedCash: 4 });
  const ref = db.collection('pos_cash_sessions').doc('S1');
  const odoo = fakeOdoo();
  const create = odoo.deps.createPostedEntry;
  odoo.deps.createPostedEntry = async (vals) => {
    const r = await create(vals);
    const cur = (await ref.get()).data();
    await ref.update({ approval: { ...cur.approval, token: 'otra', by: 'Otro admin' } });
    return r;
  };
  await assert.rejects(approveCashSession('S1', {}, 'Admin', { db, deps: odoo.deps, ...ctxFor() }), /Otra aprobación/);
  const stored = (await ref.get()).data().approval;
  assert.equal(stored.status, 'aprobando');
  assert.equal(stored.by, 'Otro admin');
  assert.equal(odoo.created.length, 1);
});

test('isSessionMpApproved: OK de Mercado Pago, o caja aprobada antes de separar efectivo y MP', () => {
  assert.equal(isSessionMpApproved({ mpApproval: { status: 'aprobada' } }), true);
  assert.equal(isSessionMpApproved({ approval: { status: 'aprobada' } }), true);
  assert.equal(isSessionMpApproved({ approval: { status: 'aprobada', scope: 'efectivo' } }), false);
  assert.equal(isSessionMpApproved({ approval: { status: 'aprobando' } }), false);
  assert.equal(isSessionMpApproved({}), false);
  assert.equal(isSessionMpApproved(null), false);
});

test('approveCashSession: la aprobación de efectivo queda marcada como solo efectivo (no da el OK de MP)', async () => {
  const db = createFakeFirestore();
  await seed(db);
  const res = await approveCashSession('S1', {}, 'Admin', { db, deps: fakeOdoo().deps, ...ctxFor() });
  assert.equal(res.approval.scope, 'efectivo');
  assert.equal(isSessionMpApproved((await db.collection('pos_cash_sessions').doc('S1').get()).data()), false);
});

test('approveCashSessionMp: deja el OK de Mercado Pago con quién y cuándo, sin tocar el efectivo; no dos veces', async () => {
  const db = createFakeFirestore();
  await seed(db);
  const res = await approveCashSessionMp('S1', 'Meri', { db });
  assert.equal(res.mpApproval.status, 'aprobada');
  assert.equal(res.mpApproval.approvedBy, 'Meri');
  const stored = (await db.collection('pos_cash_sessions').doc('S1').get()).data();
  assert.equal(stored.mpApproval.status, 'aprobada');
  assert.ok(stored.mpApproval.approvedAt);
  assert.equal(stored.approval, undefined);
  assert.equal(isSessionMpApproved(stored), true);
  await assert.rejects(approveCashSessionMp('S1', 'Meri', { db }), /ya está aprobado/);
});

test('approveCashSessionMp: caja abierta o inexistente → no aprueba', async () => {
  const db = createFakeFirestore();
  await seed(db, { status: 'abierta' });
  await assert.rejects(approveCashSessionMp('S1', 'Meri', { db }), /cerrada/);
  await assert.rejects(approveCashSessionMp('NO', 'Meri', { db }), /No se encontró la caja/);
  assert.equal((await db.collection('pos_cash_sessions').doc('S1').get()).data().mpApproval, undefined);
});
