import { test } from 'node:test';
import assert from 'node:assert/strict';
import { payRefundInOdoo, NO_CREDIT_NOTE_WARNING, defaultRefundOdooDeps } from '../posRefundOdoo.mjs';

const order = (nc, amount = 100) => ({
  number: 'LL-0042',
  mpRefunds: { 777: { amount } },
  returnSteps: { creditNotes: nc },
});
const NC = (id, state = 'posted') => ({ id, state });
function fake(residuals, existing = {}) {
  const calls = [];
  let next = 9000;
  return {
    calls,
    deps: {
      readMoveResiduals: async (ids) => new Map(ids.map((id) => [id, { id, name: `NC-${id}`, residual: residuals[id] ?? 0 }])),
      findPaymentByMemo: async (memo) => existing[memo] ?? null,
      registerInvoicePayment: async (id, v) => { calls.push([id, v]); return next++; },
      today: () => '2026-12-16',
    },
  };
}

test('una NC con saldo: un pago en el diario 35, método por defecto', async () => {
  const { deps, calls } = fake({ 1: 500 });
  const r = await payRefundInOdoo(order({ a: NC(1) }), '777', deps);
  assert.deepEqual(r, { odooPaymentIds: [9000], warning: null });
  assert.deepEqual(calls, [[1, { journalId: 35, amount: 100, date: '2026-12-16', memo: 'LL-0042 · Reintegro Mercado Pago · op 777', paymentMethodLineId: null }]]);
});

test('dos NC: reparte por saldo y suma el nombre al memo', async () => {
  const { deps, calls } = fake({ 1: 60, 2: 500 });
  const r = await payRefundInOdoo(order({ a: NC(1), b: NC(2) }), '777', deps);
  assert.deepEqual(r.odooPaymentIds, [9000, 9001]);
  assert.equal(r.warning, null);
  assert.deepEqual(calls.map(([id, v]) => [id, v.amount, v.memo]), [
    [1, 60, 'LL-0042 · Reintegro Mercado Pago · op 777 · NC-1'],
    [2, 40, 'LL-0042 · Reintegro Mercado Pago · op 777 · NC-2'],
  ]);
});

test('reintento: encuentra el pago por memo y no crea otro', async () => {
  const memo = 'LL-0042 · Reintegro Mercado Pago · op 777';
  const { deps, calls } = fake({ 1: 400 }, { [memo]: { id: 55, amount: 100 } });
  const r = await payRefundInOdoo(order({ a: NC(1) }), '777', deps);
  assert.deepEqual(r, { odooPaymentIds: [55], warning: null });
  assert.equal(calls.length, 0);
});

test('sin NC posted: warning', async () => {
  const { deps, calls } = fake({});
  const r = await payRefundInOdoo(order({ a: NC(1, 'draft') }), '777', deps);
  assert.deepEqual(r, { odooPaymentIds: [], warning: NO_CREDIT_NOTE_WARNING });
  assert.equal(r.warning, 'Sin nota de crédito: registrá el reintegro a mano en Odoo');
  assert.equal(calls.length, 0);
});

test('NC sin saldo: warning y no registra', async () => {
  const { deps, calls } = fake({ 1: 0 });
  const r = await payRefundInOdoo(order({ a: NC(1) }), '777', deps);
  assert.deepEqual(r.odooPaymentIds, []);
  assert.match(r.warning, /no tiene saldo/);
  assert.equal(calls.length, 0);
});

test('Odoo falla: warning, nunca tira', async () => {
  const { deps } = fake({ 1: 500 });
  deps.registerInvoicePayment = async () => { throw new Error('boom'); };
  const r = await payRefundInOdoo(order({ a: NC(1) }), '777', deps);
  assert.deepEqual(r.odooPaymentIds, []);
  assert.match(r.warning, /boom/);
});

test('defaultRefundOdooDeps expone las dependencias', () => {
  const d = defaultRefundOdooDeps({});
  for (const k of ['readMoveResiduals', 'findPaymentByMemo', 'registerInvoicePayment', 'today']) assert.equal(typeof d[k], 'function');
});
