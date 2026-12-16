// Cruce puro (sin I/O) de cobros del POS contra pagos de Mercado Pago.
export const MATCH_WINDOW = { posnetMinutes: 60, transferBeforeMinutes: 120 };

const MIN = 60_000;
const digits = (v) => (v == null ? '' : String(v).replace(/\D/g, ''));
const cents = (n) => Math.round(Number(n) * 100);

export function docMatches(customerDoc, payerDoc) {
  const a = digits(customerDoc);
  const b = digits(payerDoc);
  if (!a || !b) return false;
  if (a === b) return true;
  const short = a.length <= 8 ? a : b;
  const long = a.length <= 8 ? b : a;
  if (short.length < 7 || short.length > 8 || long.length !== 11) return false;
  return long.slice(2, 10) === short.padStart(8, '0');
}

// Aprobado, con fecha y monto (positivo) válidos, y no usado por otro cobro.
function usable(p, usedIds) {
  if (!p || p.status !== 'approved' || usedIds.has(p.id)) return null;
  if (p.createdAt == null || p.amount == null) return null;
  const t = new Date(p.createdAt).getTime();
  const c = cents(p.amount);
  if (!Number.isFinite(t) || !Number.isFinite(c) || c <= 0) return null;
  return { p, t, c };
}

const resolve = (ids) => {
  if (ids.length === 0) return { status: 'pendiente' };
  if (ids.length === 1) return { status: 'verificado', paymentId: ids[0] };
  return { status: 'dudoso', candidates: ids };
};

export function matchPosnet({ amount, operationNumber, storeId, confirmedAt }, mpPayments, usedIds) {
  const want = cents(amount);
  const store = storeId == null ? null : String(storeId);
  const op = operationNumber == null ? '' : String(operationNumber).trim();
  const at = new Date(confirmedAt).getTime();
  const pool = mpPayments
    .map((p) => usable(p, usedIds))
    .filter((u) => u && u.p.kind === 'posnet' && u.c === want && store !== null && u.p.storeId === store);

  if (op) {
    const byOp = pool.find((u) => u.p.id === op);
    if (byOp) return { status: 'verificado', paymentId: byOp.p.id };
  }
  const win = MATCH_WINDOW.posnetMinutes * MIN;
  return resolve(pool.filter((u) => Math.abs(u.t - at) <= win).map((u) => u.p.id));
}

export function matchTransfer({ amount, customerDoc, operationNumber, soldAt }, mpPayments, usedIds) {
  const want = cents(amount);
  const op = operationNumber == null ? '' : String(operationNumber).trim();
  const from = new Date(soldAt).getTime() - MATCH_WINDOW.transferBeforeMinutes * MIN;
  const pool = mpPayments
    .map((p) => usable(p, usedIds))
    .filter((u) => u && u.p.kind === 'transfer' && u.c === want);

  if (op) {
    const byOp = pool.find((u) => u.p.id === op);
    if (byOp) return { status: 'verificado', paymentId: byOp.p.id };
  }
  const inWindow = pool.filter((u) => u.t >= from);
  const byDoc = inWindow.filter((u) => docMatches(customerDoc, u.p.payerDoc));
  if (byDoc.length > 0) return resolve(byDoc.map((u) => u.p.id));
  // Una sola transferencia con ese monto en la ventana, aunque venga de otra cuenta
  // (un familiar, una empresa): se toma como de esta venta; queda marcada para admin.
  if (inWindow.length === 1) return { status: 'verificado', paymentId: inWindow[0].p.id, otherPayer: true };
  return { status: 'pendiente' };
}

// Suma días hábiles (lunes a viernes, calendario de Argentina UTC-3 sin horario de verano)
// conservando la hora; independiente de la zona horaria del proceso.
const ART_OFFSET_MS = 3 * 60 * 60_000;
export function businessDeadline(from, days = 3) {
  const d = new Date(new Date(from).getTime() - ART_OFFSET_MS);
  let left = days;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) left -= 1;
  }
  return new Date(d.getTime() + ART_OFFSET_MS);
}
