import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMpPayment, createMpClient } from '../posMp.mjs';

// Fixtures armadas a partir de la forma documentada de la API de pagos de MP (números inventados).
const transferRaw = {
  id: 123456789012,
  status: 'approved',
  operation_type: 'account_fund',
  transaction_amount: 15500.5,
  date_created: '2026-12-15T10:30:00.000-03:00',
  payer: { identification: { type: 'CUIT', number: '20-12345678-9' } },
  point_of_interaction: { type: 'TRANSFER', transaction_data: {} },
};
const posnetRaw = (type) => ({
  id: 987654321,
  status: 'approved',
  operation_type: 'regular_payment',
  transaction_amount: 8000,
  date_created: '2026-12-15T11:00:00.000-03:00',
  store_id: 4455,
  point_of_interaction: { type },
});
const webRaw = {
  id: 555,
  status: 'approved',
  operation_type: 'regular_payment',
  transaction_amount: 100,
  date_created: '2026-12-15T12:00:00.000-03:00',
  point_of_interaction: { type: 'CHECKOUT' },
};

test('normalizeMpPayment: transferencia account_fund → kind transfer y payerDoc solo dígitos', () => {
  const p = normalizeMpPayment(transferRaw);
  assert.equal(p.kind, 'transfer');
  assert.equal(p.id, '123456789012');
  assert.equal(p.amount, 15500.5);
  assert.equal(p.status, 'approved');
  assert.equal(p.payerDoc, '20123456789');
  assert.equal(p.createdAt, '2026-12-15T13:30:00.000Z');
  assert.equal(p.storeId, null);
});

test('normalizeMpPayment: el doc cae a bank_info.payer si el principal no tiene dígitos', () => {
  const raw = {
    ...transferRaw,
    payer: { identification: { number: null } },
    point_of_interaction: { transaction_data: { bank_info: { payer: { identification: { number: '27-98765432-1' } } } } },
  };
  assert.equal(normalizeMpPayment(raw).payerDoc, '27987654321');
  assert.equal(normalizeMpPayment({ ...raw, point_of_interaction: {} }).payerDoc, null);
});

test('normalizeMpPayment: posnet POINT o INSTORE → kind posnet con storeId como string', () => {
  for (const type of ['POINT', 'INSTORE']) {
    const p = normalizeMpPayment(posnetRaw(type));
    assert.equal(p.kind, 'posnet');
    assert.equal(p.storeId, '4455');
    assert.equal(p.id, '987654321');
  }
});

test('normalizeMpPayment: transferencia desde otra cuenta de Mercado Pago o DEBIN (PSP_TRANSFER) → kind transfer', () => {
  for (const [op, sub, method] of [['money_transfer', 'INTRA_PSP', 'account_money'], ['money_transfer', 'INTER_PSP', 'debin_transfer']]) {
    const p = normalizeMpPayment({
      id: 555, status: 'approved', transaction_amount: 1000, date_created: '2026-12-16T10:00:00.000-03:00',
      operation_type: op, payment_method_id: method,
      point_of_interaction: { type: 'PSP_TRANSFER', sub_type: sub },
      payer: { identification: { type: 'DNI', number: '30.123.456' } },
    });
    assert.equal(p.kind, 'transfer');
    assert.equal(p.payerDoc, '30123456');
  }
});

test('normalizeMpPayment: otro tipo (web) → kind other', () => {
  const p = normalizeMpPayment(webRaw);
  assert.equal(p.kind, 'other');
  assert.equal(p.storeId, null);
  assert.equal(p.payerDoc, null);
});

const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('getPayment: 404 → null; otro error → tira con el status', async () => {
  const c404 = createMpClient({ token: 't', fetchImpl: async () => jsonRes(404, {}) });
  assert.equal(await c404.getPayment('1'), null);
  const c500 = createMpClient({ token: 't', fetchImpl: async () => jsonRes(500, {}) });
  await assert.rejects(() => c500.getPayment('1'), (e) => e.status === 500 && /500/.test(e.message));
  const ok = createMpClient({ token: 't', fetchImpl: async () => jsonRes(200, transferRaw) });
  assert.equal((await ok.getPayment('123456789012')).kind, 'transfer');
});

test('getPayment: manda el token como Bearer', async () => {
  let seen;
  const c = createMpClient({ token: 'abc', fetchImpl: async (url, opts) => { seen = { url, opts }; return jsonRes(200, webRaw); } });
  await c.getPayment('555');
  assert.equal(seen.url, 'https://api.mercadopago.com/v1/payments/555');
  assert.equal(seen.opts.headers.Authorization, 'Bearer abc');
});

test('createMpClient: sin token tira al crear', () => {
  assert.throws(() => createMpClient({ token: '', fetchImpl: async () => {} }), /MP_ACCESS_TOKEN/);
});

test('searchPayments: pagina de a 50 con offset hasta que vuelve menos de 50; arma begin_date/end_date ISO', async () => {
  const urls = [];
  const pages = [50, 50, 7];
  const fetchImpl = async (url) => {
    urls.push(url);
    const n = pages[urls.length - 1];
    return jsonRes(200, { results: Array.from({ length: n }, (_, i) => ({ ...webRaw, id: urls.length * 1000 + i })) });
  };
  const c = createMpClient({ token: 't', fetchImpl });
  const from = new Date('2026-12-14T00:00:00.000Z');
  const to = new Date('2026-12-15T00:00:00.000Z');
  const out = await c.searchPayments({ from, to });
  assert.equal(out.length, 107);
  assert.equal(urls.length, 3);
  const u0 = new URL(urls[0]);
  assert.equal(u0.pathname, '/v1/payments/search');
  assert.equal(u0.searchParams.get('begin_date'), '2026-12-14T00:00:00.000Z');
  assert.equal(u0.searchParams.get('end_date'), '2026-12-15T00:00:00.000Z');
  assert.equal(u0.searchParams.get('range'), 'date_created');
  assert.equal(u0.searchParams.get('limit'), '50');
  assert.deepEqual(urls.map((u) => new URL(u).searchParams.get('offset')), ['0', '50', '100']);
});

test('searchPayments: error de la API tira con el status', async () => {
  const c = createMpClient({ token: 't', fetchImpl: async () => jsonRes(401, {}) });
  await assert.rejects(() => c.searchPayments({ from: new Date(), to: new Date() }), (e) => e.status === 401);
});

test('normalizeMpPayment: sin date_created o con una fecha inválida → createdAt null (no tira); sin monto → amount null', () => {
  assert.equal(normalizeMpPayment({ ...webRaw, date_created: undefined }).createdAt, null);
  assert.equal(normalizeMpPayment({ ...webRaw, date_created: null }).createdAt, null);
  assert.equal(normalizeMpPayment({ ...webRaw, date_created: 'no es fecha' }).createdAt, null);
  assert.equal(normalizeMpPayment({ ...webRaw, transaction_amount: undefined }).amount, null);
});

test('searchPayments: un pago repetido entre páginas aparece una sola vez', async () => {
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    const ids = n === 1 ? Array.from({ length: 50 }, (_, i) => i + 1) : [50, 51];
    return jsonRes(200, { results: ids.map((id) => ({ ...webRaw, id })) });
  };
  const out = await createMpClient({ token: 't', fetchImpl }).searchPayments({ from: new Date(), to: new Date() });
  assert.equal(out.length, 51);
  assert.equal(new Set(out.map((p) => p.id)).size, 51);
});

test('searchPayments / getPayment: con signal abortado cortan el pedido', async () => {
  const fetchImpl = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const c = createMpClient({ token: 't', fetchImpl });
  const ctrl = new AbortController();
  const p = c.searchPayments({ from: new Date(), to: new Date(), signal: ctrl.signal });
  ctrl.abort(new Error('Tiempo agotado'));
  await assert.rejects(p, { message: 'Tiempo agotado' });
  await assert.rejects(c.getPayment('1', { signal: ctrl.signal }), { message: 'Tiempo agotado' });
});

test('normalizeMpPayment: trae lo devuelto (refundedAmount, refunds)', () => {
  const p = normalizeMpPayment({ ...webRaw, transaction_amount_refunded: 43819.32,
    refunds: [{ id: 7, amount: 43819.32, date_created: '2026-12-10T10:00:00Z', status: 'approved' }] });
  assert.equal(p.refundedAmount, 43819.32);
  assert.equal(p.refunds[0].id, '7');
  assert.equal(p.refunds[0].amount, 43819.32);
  assert.equal(p.refunds[0].createdAt, '2026-12-10T10:00:00.000Z');
  assert.equal(p.refunds[0].status, 'approved');
  const q = normalizeMpPayment(webRaw);
  assert.equal(q.refundedAmount, 0);
  assert.deepEqual(q.refunds, []);
});

test('refundPayment: POST con monto y clave de idempotencia', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 201, json: async () => ({ id: 55, amount: 80, status: 'approved' }) };
  };
  const out = await createMpClient({ token: 't', fetchImpl }).refundPayment('900', 80, 'pos-refund-o1-900');
  assert.equal(calls[0].url, 'https://api.mercadopago.com/v1/payments/900/refunds');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.body, '{"amount":80}');
  assert.equal(calls[0].opts.headers['X-Idempotency-Key'], 'pos-refund-o1-900');
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer t');
  assert.deepEqual(out, { id: '55', amount: 80, status: 'approved' });
});

test('refundPayment: rechazo → error con status y mpMessage', async () => {
  const fetchImpl = async () => ({ ok: false, status: 400, json: async () => ({ message: 'Payment not refundable' }) });
  await assert.rejects(
    createMpClient({ token: 't', fetchImpl }).refundPayment('900', 80, 'k'),
    (e) => e.status === 400 && e.mpMessage === 'Payment not refundable',
  );
});
