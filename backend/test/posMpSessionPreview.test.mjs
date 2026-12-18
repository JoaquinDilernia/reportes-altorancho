import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewSessionMp } from '../posMpSessionPreview.mjs';
import { createFakeFirestore } from './helpers/fakeFirestore.mjs';

// Odoo falso de solo lectura: recibos por id y líneas del extracto del diario 35.
function fakeOdoo({ payments = {}, lines = [] } = {}) {
  const calls = [];
  return {
    calls,
    odoo: {
      read: async (model, method, args, kwargs) => {
        calls.push([model, method, args, kwargs]);
        if (model === 'account.payment') return args[0].map((id) => payments[id]).filter(Boolean);
        if (model === 'account.bank.statement.line') {
          const refs = args[0].find((c) => c[0] === 'payment_ref')[2];
          return lines.filter((l) => refs.includes(l.payment_ref));
        }
        throw new Error(`lectura inesperada ${model}`);
      },
      write: async () => { throw new Error('la vista previa no escribe'); },
    },
  };
}

const order = (id, number, mp, odooPayments, extra = {}) => ({
  number, status: 'confirmado', cashSessionId: 'S1', mp, odooPayments, ...extra,
});

async function seed(db) {
  await db.collection('pos_cash_sessions').doc('S1').set({ status: 'cerrada', localId: 'BL' });
  await db.collection('pos_orders').doc('o1').set(order('o1', 'BL-0001', {
    'transferencia:#1': { status: 'verificado', paymentId: '900', amount: 30 }, // listo con 0,01 a redondeo
    'debito:': { status: 'verificado', paymentId: '901', amount: 50 }, // sin línea todavía
  }, { 'transferencia:#1': { paymentId: 77 }, 'debito:': { paymentId: 78 } }));
  await db.collection('pos_orders').doc('o2').set(order('o2', 'BL-0002', {
    'credito:': { status: 'verificado', paymentId: '902', amount: 100 }, // $2 de diferencia
    'transferencia:#1': { status: 'pendiente', amount: 20 },
    'qr:': { status: 'conciliado', paymentId: '903', amount: 10 },
  }, { 'credito:': { paymentId: 79 } }));
  await db.collection('pos_orders').doc('o3').set(order('o3', 'BL-0003', {
    'debito:': { status: 'verificado', paymentId: '904', amount: 40 }, // conciliada a mano en Odoo
    'credito:': { status: 'verificado', paymentId: '905', amount: 15 }, // sin recibo de Odoo
  }, { 'debito:': { paymentId: 80 } }));
  // De otra caja y anulada: no aparecen.
  await db.collection('pos_orders').doc('o4').set(order('o4', 'BL-0004', { 'debito:': { status: 'verificado', paymentId: '906', amount: 1 } }, {}, { cashSessionId: 'S2' }));
  await db.collection('pos_orders').doc('o5').set(order('o5', 'BL-0005', { 'debito:': { status: 'verificado', paymentId: '907', amount: 1 } }, {}, { status: 'anulado' }));
}

const odooData = {
  payments: {
    77: { id: 77, state: 'posted', amount: 29.99 },
    78: { id: 78, state: 'posted', amount: 50 },
    79: { id: 79, state: 'posted', amount: 98 },
    80: { id: 80, state: 'posted', amount: 40 },
  },
  lines: [
    { id: 5, payment_ref: 'Dinero recibido 900', amount: 30, is_reconciled: false },
    { id: 6, payment_ref: 'Cobro 902', amount: 100, is_reconciled: false },
    { id: 7, payment_ref: 'Cobro 904', amount: 40, is_reconciled: true },
  ],
};

test('previewSessionMp: clasifica los cobros MP de la caja (listo, esperando, revisar, pendiente, conciliado) sin escribir', async () => {
  const db = createFakeFirestore();
  await seed(db);
  const { odoo, calls } = fakeOdoo(odooData);
  const res = await previewSessionMp('S1', { db, odoo });
  const brief = res.items.map((i) => [i.orderNumber, i.key, i.group]);
  assert.deepEqual(brief, [
    ['BL-0001', 'debito:', 'esperando'],
    ['BL-0001', 'transferencia:#1', 'listo'],
    ['BL-0002', 'credito:', 'revisar'],
    ['BL-0002', 'qr:', 'conciliado'],
    ['BL-0002', 'transferencia:#1', 'pendiente'],
    ['BL-0003', 'credito:', 'revisar'],
    ['BL-0003', 'debito:', 'conciliado'],
  ]);
  const listo = res.items.find((i) => i.group === 'listo');
  assert.deepEqual([listo.amount, listo.statementLineId, listo.difference], [30, 5, 0.01]);
  assert.match(res.items.find((i) => i.orderNumber === 'BL-0002' && i.key === 'credito:').reason, /más de \$1/);
  assert.match(res.items.find((i) => i.orderNumber === 'BL-0003' && i.key === 'credito:').reason, /Falta el recibo/);
  assert.deepEqual(res.counts, { listo: 1, esperando: 1, revisar: 2, pendiente: 1, conciliado: 2, resuelto: 0 });
  assert.equal(res.approved, false);
  // Dos lecturas en total: recibos y líneas del extracto.
  assert.deepEqual(calls.map((c) => c[0]), ['account.payment', 'account.bank.statement.line']);
});

test('previewSessionMp: caja con OK de MP → approved y mpApproval; caja inexistente → 404', async () => {
  const db = createFakeFirestore();
  await seed(db);
  await db.collection('pos_cash_sessions').doc('S1').set({ status: 'cerrada', mpApproval: { status: 'aprobada', approvedBy: 'Meri' } });
  const res = await previewSessionMp('S1', { db, odoo: fakeOdoo(odooData).odoo });
  assert.equal(res.approved, true);
  assert.equal(res.mpApproval.approvedBy, 'Meri');
  await assert.rejects(previewSessionMp('NO', { db, odoo: fakeOdoo().odoo }), (err) => err.status === 404);
});

test('previewSessionMp: recibo cancelado → resuelto (venta anulada); sin cobros MP → lista vacía sin leer Odoo', async () => {
  const db = createFakeFirestore();
  await db.collection('pos_cash_sessions').doc('S1').set({ status: 'cerrada' });
  await db.collection('pos_orders').doc('o1').set(order('o1', 'BL-0001', { 'debito:': { status: 'verificado', paymentId: '900', amount: 30 } }, { 'debito:': { paymentId: 77 } }));
  const res = await previewSessionMp('S1', { db, odoo: fakeOdoo({ payments: { 77: { id: 77, state: 'cancel', amount: 30 } } }).odoo });
  assert.equal(res.items[0].group, 'resuelto');
  assert.match(res.items[0].reason, /anulada/);

  const empty = createFakeFirestore();
  await empty.collection('pos_cash_sessions').doc('S1').set({ status: 'cerrada' });
  const { odoo, calls } = fakeOdoo();
  assert.deepEqual((await previewSessionMp('S1', { db: empty, odoo })).items, []);
  assert.deepEqual(calls, []);
});
