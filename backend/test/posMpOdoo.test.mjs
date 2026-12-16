import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  reconcileStep, findStatementLine, findRefundStatementLine, readOdooPayment, reconcileStatementLine, WRITEOFF_ACCOUNT_ID,
} from '../posMpOdoo.mjs';

const entry = { status: 'verificado', paymentId: '900', amount: 10000 };
const odooPayment = (extra = {}) => ({ id: 77, state: 'posted', amount: 10000, ...extra });

// deps falsos: la línea del extracto que "importó Nancy" y la escritura registrada.
function fakeDeps(line) {
  const calls = [];
  return {
    calls,
    deps: {
      findStatementLine: async (mpId) => { calls.push(['findStatementLine', mpId]); return line; },
      reconcileStatementLine: async (args) => { calls.push(['reconcileStatementLine', args]); },
    },
  };
}
const writes = (calls) => calls.filter((c) => c[0] === 'reconcileStatementLine');

test('reconcileStep: sin línea de extracto → esperando', async () => {
  const { deps, calls } = fakeDeps(null);
  assert.equal(await reconcileStep(entry, odooPayment(), deps), 'esperando');
  assert.deepEqual(calls, [['findStatementLine', '900']]);
});

test('reconcileStep: línea ya conciliada → conciliado sin escribir', async () => {
  const { deps, calls } = fakeDeps({ id: 5, amount: 10000, isReconciled: true });
  assert.equal(await reconcileStep(entry, odooPayment(), deps), 'conciliado');
  assert.deepEqual(writes(calls), []);
});

test('reconcileStep: monto igual → concilia y conciliado', async () => {
  const { deps, calls } = fakeDeps({ id: 5, amount: 10000, isReconciled: false });
  assert.equal(await reconcileStep(entry, odooPayment(), deps), 'conciliado');
  assert.deepEqual(writes(calls), [['reconcileStatementLine', { statementLineId: 5, paymentId: 77 }]]);
});

test('reconcileStep: diferencia de $0,50 → concilia con la diferencia a 141', async () => {
  const { deps, calls } = fakeDeps({ id: 5, amount: 10000, isReconciled: false });
  assert.equal(await reconcileStep(entry, odooPayment({ amount: 9999.5 }), deps), 'conciliado');
  assert.equal(WRITEOFF_ACCOUNT_ID, 141);
  assert.deepEqual(writes(calls), [['reconcileStatementLine', { statementLineId: 5, paymentId: 77, writeoffAccountId: 141 }]]);
  // $1 justo también entra.
  const exact = fakeDeps({ id: 6, amount: 10001, isReconciled: false });
  assert.equal(await reconcileStep(entry, odooPayment(), exact.deps), 'conciliado');
  assert.deepEqual(writes(exact.calls), [['reconcileStatementLine', { statementLineId: 6, paymentId: 77, writeoffAccountId: 141 }]]);
});

test('reconcileStep: diferencia de $2 → dudoso sin escribir', async () => {
  const { deps, calls } = fakeDeps({ id: 5, amount: 10002, isReconciled: false });
  assert.equal(await reconcileStep(entry, odooPayment(), deps), 'dudoso');
  assert.deepEqual(writes(calls), []);
  const lower = fakeDeps({ id: 5, amount: 10000, isReconciled: false });
  assert.equal(await reconcileStep(entry, odooPayment({ amount: 9998 }), lower.deps), 'dudoso');
  assert.deepEqual(writes(lower.calls), []);
});

test('reconcileStep: pago de Odoo cancelado (venta anulada) → no concilia', async () => {
  const { deps, calls } = fakeDeps({ id: 5, amount: 10000, isReconciled: false });
  assert.equal(await reconcileStep(entry, odooPayment({ state: 'cancel' }), deps), 'anulado');
  assert.deepEqual(calls, [], 'ni busca la línea');
});

test('reconcileStep: sin recibo en Odoo o sin pago de Mercado Pago → tira (no escribe)', async () => {
  const { deps, calls } = fakeDeps({ id: 5, amount: 10000, isReconciled: false });
  await assert.rejects(reconcileStep(entry, null, deps), /recibo de Odoo/);
  await assert.rejects(reconcileStep({ ...entry, paymentId: null }, odooPayment(), deps), /pago de Mercado Pago/);
  assert.deepEqual(calls, []);
});

// ---- Lecturas en Odoo (odoo falso: nunca se toca producción) ----
function fakeOdoo(rows) {
  const calls = [];
  return {
    calls,
    odoo: {
      read: async (...args) => { calls.push(args); return rows; },
      write: async () => { throw new Error('no debería escribir'); },
    },
  };
}

test('findStatementLine: busca "Cobro", "Ingreso de dinero" o "Dinero recibido" <id> (ingreso) en el diario 35 y devuelve id, monto y si está conciliada', async () => {
  const { odoo, calls } = fakeOdoo([{ id: 5, amount: 10000, is_reconciled: false }]);
  assert.deepEqual(await findStatementLine('900', odoo), { id: 5, amount: 10000, isReconciled: false });
  assert.deepEqual(calls, [[
    'account.bank.statement.line', 'search_read',
    [[['journal_id', '=', 35], ['payment_ref', 'in', ['Cobro 900', 'Ingreso de dinero 900', 'Dinero recibido 900']], ['amount', '>', 0]]],
    { fields: ['id', 'amount', 'is_reconciled'] },
  ]]);
  assert.equal(await findStatementLine('900', fakeOdoo([]).odoo), null);
  await assert.rejects(
    findStatementLine('900', fakeOdoo([{ id: 5, amount: 1, is_reconciled: false }, { id: 6, amount: 1, is_reconciled: false }]).odoo),
    /más de una línea/,
  );
});

test('findRefundStatementLine: las cuatro referencias de devolución, monto negativo; dos iguales → tira', async () => {
  const { odoo, calls } = fakeOdoo([{ id: 8, amount: -15000, is_reconciled: false }]);
  assert.deepEqual(await findRefundStatementLine('555', 15000, odoo), { id: 8, amount: -15000, isReconciled: false });
  assert.deepEqual(calls, [[
    'account.bank.statement.line', 'search_read',
    [[['journal_id', '=', 35], ['payment_ref', 'in', [
      'Devolución de cobro 555', 'Devolución parcial de cobro 555',
      'Devolución de dinero recibido 555', 'Devolución parcial de dinero recibido 555',
    ]], ['amount', '=', -15000]]],
    { fields: ['id', 'amount', 'is_reconciled'] },
  ]]);
  assert.equal(await findRefundStatementLine('555', 15000, fakeOdoo([]).odoo), null);
  await assert.rejects(
    findRefundStatementLine('555', 15000, fakeOdoo([{ id: 8, amount: -15000, is_reconciled: false }, { id: 9, amount: -15000, is_reconciled: false }]).odoo),
    /más de una línea/,
  );
});

test('readOdooPayment: estado y monto del account.payment; cancelado = state cancel', async () => {
  const { odoo, calls } = fakeOdoo([{ id: 77, state: 'cancel', amount: 9999.5 }]);
  assert.deepEqual(await readOdooPayment(77, odoo), { id: 77, state: 'cancel', amount: 9999.5, cancelled: true });
  assert.deepEqual(calls, [['account.payment', 'read', [[77]], { fields: ['state', 'amount'] }]]);
  assert.equal((await readOdooPayment(77, fakeOdoo([{ id: 77, state: 'posted', amount: 1 }]).odoo)).cancelled, false);
  assert.equal(await readOdooPayment(77, fakeOdoo([]).odoo), null);
});

test('reconcileStatementLine: pendiente de la prueba técnica, tira sin escribir', async () => {
  await assert.rejects(reconcileStatementLine({ statementLineId: 5, paymentId: 77 }), /Task 6/);
});
