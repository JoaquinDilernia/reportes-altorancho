import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCashExportRows, toCsv, exportCashSession, CASH_EXPORT_COLUMNS } from '../posCashExport.mjs';
import { createFakeFirestore } from './helpers/fakeFirestore.mjs';
import { DEFAULT_PAYMENT_METHODS, withMethodDefaults } from '../posConfig.mjs';

const methodsById = new Map(DEFAULT_PAYMENT_METHODS.map((m) => [m.id, withMethodDefaults(m)]));
// 15:30 en Argentina del 16/12.
const confirmedAt = new Date('2026-12-16T18:30:00Z');

const sale = (over = {}) => ({
  number: 'BL-0024', status: 'confirmado', localId: 'BL', cashSessionId: 'S1', confirmedAt,
  sellerName: 'Ana', confirmedBy: 'Caja Belgrano', invoiceMode: 'fiscal', invoiceName: 'FA-A 0003-00000123',
  customer: { name: 'Juan Pérez', docNumber: '20123456789' },
  odooOrders: [{ odooOrderName: 'S01001' }, { odooOrderName: 'S01002' }],
  totals: { total: 80, collect: 80 },
  payments: [
    { methodId: 'transferencia', amount: 50, operationNumber: '194544026203' },
    { methodId: 'transferencia', amount: 29.99, operationNumber: '195681082852' },
  ],
  mp: {
    'transferencia:#1': { status: 'conciliado', paymentId: '194544026203' },
    'transferencia:#2': { status: 'verificado', paymentId: '195681082852' },
  },
  odooPayments: { 'transferencia:#1': { paymentId: 66117 }, 'transferencia:#2': { paymentId: 66118 } },
  ...over,
});

test('buildCashExportRows: una fila por cobro, con venta, cliente, caja, factura, pedidos, operación y estado de Mercado Pago', () => {
  const rows = buildCashExportRows([sale()], methodsById);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    fecha: '16/12/2026 15:30', venta: 'BL-0024', estado: 'Confirmada', vendedor: 'Ana', cobro: 'Caja Belgrano',
    cliente: 'Juan Pérez', documento: '20123456789', caja: 'Con factura', factura: 'FA-A 0003-00000123', pedidos: 'S01001 / S01002',
    medio: 'Transferencia', detalle: '', monto: 50, totalVenta: 80, operacion: '194544026203',
    estadoMp: 'Conciliado', pagoMp: '194544026203', reciboOdoo: '66117',
  });
  assert.deepEqual([rows[1].medio, rows[1].monto, rows[1].estadoMp, rows[1].reciboOdoo], ['Transferencia 2', 29.99, 'Verificado', '66118']);
});

test('buildCashExportRows: tarjeta con cuotas, efectivo sin factura, pago único con el monto a cobrar; anuladas aparecen, carritos no', () => {
  const rows = buildCashExportRows([
    sale({ number: 'BL-0030', invoiceMode: 'internal', invoiceName: null, odooOrders: [], payments: [{ methodId: 'efectivo' }], totals: { total: 100, collect: 85 }, mp: {}, odooPayments: {} }),
    sale({ number: 'BL-0031', status: 'anulado', payments: [{ methodId: 'credito', detailId: '3', amount: 300 }], totals: { total: 300, collect: 300 }, mp: {}, odooPayments: {} }),
    sale({ number: 'BL-0032', status: 'carrito' }),
  ], methodsById);
  assert.deepEqual(rows.map((r) => [r.venta, r.estado, r.caja, r.medio, r.monto, r.estadoMp]), [
    ['BL-0030', 'Confirmada', 'Sin factura', 'Efectivo', 85, ''],
    ['BL-0031', 'Anulada', 'Con factura', 'Tarjeta crédito', 300, ''],
  ]);
  assert.equal(rows[1].detalle, '3 cuotas');
});

test('toCsv: separado por ;, coma decimal, con BOM para Excel y comillas donde hace falta', () => {
  const csv = toCsv([{ ...buildCashExportRows([sale()], methodsById)[1], cliente: 'Pérez; Juan "JJ"' }]);
  assert.ok(csv.startsWith('\uFEFF'));
  const [head, line] = csv.slice(1).trim().split('\r\n');
  assert.equal(head.split(';').length, CASH_EXPORT_COLUMNS.length);
  assert.match(head, /^Fecha;Venta;Estado;/);
  assert.match(line, /;"Pérez; Juan ""JJ""";/);
  assert.match(line, /;29,99;80;/);
});

test('exportCashSession: caja solo de su local; admin cualquiera; nombre de archivo con local y fecha', async () => {
  const db = createFakeFirestore();
  await db.collection('pos_cash_sessions').doc('S1').set({ localId: 'BL', status: 'cerrada', openedAt: confirmedAt });
  await db.collection('pos_orders').doc('o1').set(sale());
  await db.collection('pos_orders').doc('o2').set(sale({ number: 'BL-0099', cashSessionId: 'S2' }));
  const opts = { db, getMethodsById: async () => methodsById };
  const res = await exportCashSession('S1', { role: 'caja', localId: 'BL' }, opts);
  assert.equal(res.filename, 'caja-BL-2026-12-16.csv');
  assert.equal(res.csv.slice(1).trim().split('\r\n').length, 3);
  assert.ok(!res.csv.includes('BL-0099'));
  assert.ok((await exportCashSession('S1', { role: 'admin' }, opts)).csv.includes('BL-0024'));
  await assert.rejects(exportCashSession('S1', { role: 'caja', localId: 'LL' }, opts), (e) => e.status === 403);
  await assert.rejects(exportCashSession('NO', { role: 'admin' }, opts), (e) => e.status === 404);
});
