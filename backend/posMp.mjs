// Cliente de solo lectura de la API de pagos de Mercado Pago (cruce de transferencias y posnet del POS).
const API = 'https://api.mercadopago.com';
const PAGE = 50;
const TIMEOUT_MS = 10_000;

const digits = (v) => (v == null ? '' : String(v).replace(/\D/g, ''));

// Primer documento con dígitos entre el pagador "normal" y el del banco (transferencias).
function payerDocOf(raw) {
  const candidates = [
    raw.payer?.identification?.number,
    raw.point_of_interaction?.transaction_data?.bank_info?.payer?.identification?.number,
  ];
  for (const c of candidates) {
    const d = digits(c);
    if (d) return d;
  }
  return null;
}

function kindOf(raw) {
  if (raw.operation_type === 'account_fund') return 'transfer';
  const poiType = raw.point_of_interaction?.type;
  if (poiType === 'POINT' || poiType === 'INSTORE') return 'posnet';
  return 'other';
}

export function normalizeMpPayment(raw) {
  return {
    id: String(raw.id),
    amount: Number(raw.transaction_amount),
    status: raw.status,
    createdAt: new Date(raw.date_created).toISOString(),
    kind: kindOf(raw),
    storeId: raw.store_id == null ? null : String(raw.store_id),
    payerDoc: payerDocOf(raw),
  };
}

const apiError = (res) => Object.assign(new Error(`Mercado Pago respondió ${res.status}`), { status: res.status });

export function createMpClient({ token = process.env.MP_ACCESS_TOKEN, fetchImpl = fetch } = {}) {
  if (!token) throw new Error('Falta MP_ACCESS_TOKEN');
  const get = (url) => fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  return {
    async getPayment(id) {
      const res = await get(`${API}/v1/payments/${encodeURIComponent(id)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw apiError(res);
      return normalizeMpPayment(await res.json());
    },

    async searchPayments({ from, to }) {
      const out = [];
      for (let offset = 0; ; offset += PAGE) {
        const qs = new URLSearchParams({
          sort: 'date_created', criteria: 'desc', range: 'date_created',
          begin_date: from.toISOString(), end_date: to.toISOString(),
          limit: String(PAGE), offset: String(offset),
        });
        const res = await get(`${API}/v1/payments/search?${qs}`);
        if (!res.ok) throw apiError(res);
        const { results = [] } = await res.json();
        out.push(...results.map(normalizeMpPayment));
        if (results.length < PAGE) return out;
      }
    },
  };
}
