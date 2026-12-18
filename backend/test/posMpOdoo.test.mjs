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

// Odoo falso para conciliar: la línea del extracto (asiento 900), el recibo
// (asiento 800) y sus líneas, como quedaron en producción el 18/12/2026.
function reconcileOdoo({ st = {}, pay = {}, stLines, payLines, failOn = null } = {}) {
  const calls = [];
  const stLine = { id: 5, journal_id: [35, 'Mercado Pago'], amount: 30, move_id: [900, 'PMPAGO/1'], is_reconciled: false, ...st };
  const payment = { id: 77, state: 'posted', amount: 29.99, journal_id: [35, 'Mercado Pago'], partner_id: [87827, 'Cliente'], move_id: [800, 'PMPAGO/2'], ...pay };
  const lines = {
    900: stLines ?? [
      { id: 11, account_id: [307, 'Mercado Pago'], debit: 30, credit: 0, reconciled: false },
      { id: 12, account_id: [300, 'Cuenta transitoria'], debit: 0, credit: 30, reconciled: false },
    ],
    800: payLines ?? [
      { id: 21, account_id: [301, 'Recibos pendientes'], debit: 29.99, credit: 0, reconciled: false },
      { id: 22, account_id: [6, 'Deudores por ventas'], debit: 0, credit: 29.99, reconciled: true },
    ],
  };
  const odoo = {
    read: async (model, method, args) => {
      if (model === 'account.bank.statement.line') return [stLine];
      if (model === 'account.payment') return [payment];
      if (model === 'account.move.line') return lines[args[0][0][2]] ?? [];
      throw new Error(`lectura inesperada ${model}`);
    },
    write: async (model, method, args) => {
      calls.push([model, method, args]);
      if (failOn === method) throw new Error(`Odoo falló en ${method}`);
      return true;
    },
  };
  return { odoo, calls };
}

test('reconcileStatementLine: monto igual → borrador, contrapartida 300 → 301 con partner, publica y concilia', async () => {
  const { odoo, calls } = reconcileOdoo({
    st: { amount: 50 }, pay: { amount: 50 },
    stLines: [
      { id: 11, account_id: [307, 'MP'], debit: 50, credit: 0, reconciled: false },
      { id: 12, account_id: [300, 'Transitoria'], debit: 0, credit: 50, reconciled: false },
    ],
  });
  await reconcileStatementLine({ statementLineId: 5, paymentId: 77 }, odoo);
  assert.deepEqual(calls, [
    ['account.move', 'button_draft', [[900]]],
    ['account.move', 'write', [[900], { line_ids: [
      [1, 11, { partner_id: 87827 }],
      [1, 12, { account_id: 301, partner_id: 87827, credit: 50, debit: 0 }],
    ] }]],
    ['account.move', 'action_post', [[900]]],
    ['account.move.line', 'reconcile', [[12, 21]]],
  ]);
});

test('reconcileStatementLine: $30 contra recibo de $29,99 → 0,01 al haber de 141 sin partner', async () => {
  const { odoo, calls } = reconcileOdoo();
  await reconcileStatementLine({ statementLineId: 5, paymentId: 77 }, odoo);
  assert.deepEqual(calls[1][2][1].line_ids, [
    [1, 11, { partner_id: 87827 }],
    [1, 12, { account_id: 301, partner_id: 87827, credit: 29.99, debit: 0 }],
    [0, 0, { account_id: WRITEOFF_ACCOUNT_ID, partner_id: false, name: 'Ajuste por redondeo', credit: 0.01, debit: 0 }],
  ]);
  assert.deepEqual(calls.at(-1), ['account.move.line', 'reconcile', [[12, 21]]]);
});

test('reconcileStatementLine: reintegro (línea −80 contra pago de 79,99 en 302) → debe en 302 y 0,01 al debe de 141', async () => {
  const { odoo, calls } = reconcileOdoo({
    st: { amount: -80 }, pay: { amount: 79.99 },
    stLines: [
      { id: 11, account_id: [307, 'MP'], debit: 0, credit: 80, reconciled: false },
      { id: 12, account_id: [300, 'Transitoria'], debit: 80, credit: 0, reconciled: false },
    ],
    payLines: [
      { id: 21, account_id: [302, 'Pagos pendientes'], debit: 0, credit: 79.99, reconciled: false },
      { id: 22, account_id: [6, 'Deudores por ventas'], debit: 79.99, credit: 0, reconciled: true },
    ],
  });
  await reconcileStatementLine({ statementLineId: 5, paymentId: 77 }, odoo);
  assert.deepEqual(calls[1][2][1].line_ids, [
    [1, 11, { partner_id: 87827 }],
    [1, 12, { account_id: 302, partner_id: 87827, debit: 79.99, credit: 0 }],
    [0, 0, { account_id: WRITEOFF_ACCOUNT_ID, partner_id: false, name: 'Ajuste por redondeo', debit: 0.01, credit: 0 }],
  ]);
  assert.deepEqual(calls.at(-1), ['account.move.line', 'reconcile', [[12, 21]]]);
});

for (const [name, setup, msg] of [
  ['línea ya conciliada', { st: { is_reconciled: true } }, /ya está conciliada/],
  ['línea de otro diario', { st: { journal_id: [7, 'Banco'] } }, /diario 35/],
  ['contrapartida que no es la transitoria 300', {
    stLines: [
      { id: 11, account_id: [307, 'MP'], debit: 30, credit: 0, reconciled: false },
      { id: 12, account_id: [301, 'Recibos'], debit: 0, credit: 30, reconciled: false },
    ],
  }, /transitoria/],
  ['asiento del extracto con dos contrapartidas', {
    stLines: [
      { id: 11, account_id: [307, 'MP'], debit: 30, credit: 0, reconciled: false },
      { id: 12, account_id: [300, 'T'], debit: 0, credit: 20, reconciled: false },
      { id: 13, account_id: [300, 'T'], debit: 0, credit: 10, reconciled: false },
    ],
  }, /contrapartida/],
  ['recibo sin publicar', { pay: { state: 'draft' } }, /publicado/],
  ['recibo de otro diario', { pay: { journal_id: [9, 'Caja'] } }, /diario 35/],
  ['línea 301 del recibo ya conciliada', {
    payLines: [{ id: 21, account_id: [301, 'Recibos'], debit: 29.99, credit: 0, reconciled: true }],
  }, /recibo ya está conciliada/],
  ['cobro contra un pago de salida', {
    payLines: [{ id: 21, account_id: [302, 'Pagos pendientes'], debit: 0, credit: 29.99, reconciled: false }],
  }, /sentido/],
  ['más de $1 de diferencia', { pay: { amount: 28 } }, /más de \$1/],
]) {
  test(`reconcileStatementLine: ${name} → tira sin escribir`, async () => {
    const { odoo, calls } = reconcileOdoo(setup);
    await assert.rejects(reconcileStatementLine({ statementLineId: 5, paymentId: 77 }, odoo), msg);
    assert.deepEqual(calls, []);
  });
}

test('reconcileStatementLine: Odoo falla al cambiar la contrapartida → vuelve a publicar el asiento, no concilia y tira', async () => {
  const { odoo, calls } = reconcileOdoo({ failOn: 'write' });
  await assert.rejects(reconcileStatementLine({ statementLineId: 5, paymentId: 77 }, odoo), /Odoo falló en write/);
  assert.deepEqual(calls.map((c) => c[1]), ['button_draft', 'write', 'action_post']);
});
