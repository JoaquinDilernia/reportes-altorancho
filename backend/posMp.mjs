// Cliente de la API de pagos de Mercado Pago: lectura (cruce de transferencias y posnet del POS) y devoluciones.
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

// Transferencias al alias: desde un banco (account_fund, cvu), desde otra cuenta
// de Mercado Pago (money_transfer, INTRA_PSP) o por DEBIN — todas PSP_TRANSFER.
// Visto con datos reales el 2026-12-16.
function kindOf(raw) {
  const poiType = raw.point_of_interaction?.type;
  if (raw.operation_type === 'account_fund' || poiType === 'PSP_TRANSFER') return 'transfer';
  if (poiType === 'POINT' || poiType === 'INSTORE') return 'posnet';
  return 'other';
}

// Fecha ISO, o null si falta o no es válida (el cruce no usa esos pagos).
function isoOrNull(v) {
  if (v == null || v === '') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function normalizeMpPayment(raw) {
  return {
    id: String(raw.id),
    amount: raw.transaction_amount == null ? null : Number(raw.transaction_amount),
    status: raw.status,
    createdAt: isoOrNull(raw.date_created),
    kind: kindOf(raw),
    storeId: raw.store_id == null ? null : String(raw.store_id),
    payerDoc: payerDocOf(raw),
    refundedAmount: Number(raw.transaction_amount_refunded) || 0,
    refunds: (raw.refunds ?? []).map((r) => ({
      id: String(r.id),
      amount: r.amount == null ? null : Number(r.amount),
      createdAt: isoOrNull(r.date_created),
      status: r.status,
    })),
  };
}

const apiError = (res) => Object.assign(new Error(`Mercado Pago respondió ${res.status}`), { status: res.status });

export function createMpClient({ token = process.env.MP_ACCESS_TOKEN, fetchImpl = fetch } = {}) {
  if (!token) throw new Error('Falta MP_ACCESS_TOKEN');
  // `signal` (opcional): corta el pedido cuando se termina el tiempo de quien consulta.
  const get = (url, signal) => fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: signal ? AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), signal]) : AbortSignal.timeout(TIMEOUT_MS),
  });

  return {
    async getPayment(id, { signal } = {}) {
      signal?.throwIfAborted();
      const res = await get(`${API}/v1/payments/${encodeURIComponent(id)}`, signal);
      if (res.status === 404) return null;
      if (!res.ok) throw apiError(res);
      return normalizeMpPayment(await res.json());
    },

    // Devuelve `amount` del pago `id`. La clave de idempotencia evita devolver dos veces si se reintenta.
    async refundPayment(id, amount, idempotencyKey) {
      const res = await fetchImpl(`${API}/v1/payments/${encodeURIComponent(id)}/refunds`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({ amount }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw Object.assign(apiError(res), { mpMessage: body?.message });
      }
      const r = await res.json();
      return { id: String(r.id), amount: Number(r.amount), status: r.status };
    },

    // Sin repetidos: un pago que se corre de página entre dos pedidos aparece una sola vez.
    async searchPayments({ from, to, signal }) {
      const out = new Map();
      for (let offset = 0; ; offset += PAGE) {
        signal?.throwIfAborted();
        const qs = new URLSearchParams({
          sort: 'date_created', criteria: 'desc', range: 'date_created',
          begin_date: from.toISOString(), end_date: to.toISOString(),
          limit: String(PAGE), offset: String(offset),
        });
        const res = await get(`${API}/v1/payments/search?${qs}`, signal);
        if (!res.ok) throw apiError(res);
        const { results = [] } = await res.json();
        for (const p of results.map(normalizeMpPayment)) if (!out.has(p.id)) out.set(p.id, p);
        if (results.length < PAGE) return [...out.values()];
      }
    },
  };
}
