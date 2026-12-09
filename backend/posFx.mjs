// Cotización del dólar del día (blue, promedio compra/venta) para las ventas en USD del POS.
// Se guarda una vez por día en Firestore (pos_fx/<YYYY-MM-DD>) y se pasa a Odoo.
import { getDb } from './firestore.mjs';
import { httpError } from './posHttp.mjs';
import { round2 } from './posPricing.mjs';
import { writeOdooUsdRate } from './posOdoo.mjs';
import { pesos } from './posFormat.mjs';
import { USD_METHOD_ID, getPaymentMethods } from './posConfig.mjs';

const BLUE_URL = 'https://dolarapi.com/v1/dolares/blue';
const COLLECTION = 'pos_fx';
const NO_RATE_MSG = 'No hay cotización del dólar de hoy: probá de nuevo en un rato';

const isPositive = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;

// Promedio entre compra y venta, redondeado a centavos.
export function fxRateOf({ compra, venta }) {
  if (!isPositive(compra) || !isPositive(venta)) throw new Error('Cotización inválida');
  return round2((compra + venta) / 2);
}

// Fecha de hoy en Argentina (UTC-3); misma cuenta que todayArg de posReturnsOdoo.
export const fxDateOf = (now = Date.now()) => new Date(now - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

export async function fetchBlue(fetchImpl = fetch) {
  const res = await fetchImpl(BLUE_URL, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`dolarapi respondió ${res.status}`);
  const { compra, venta } = await res.json();
  fxRateOf({ compra, venta });
  return { compra, venta, fetchedAt: new Date() };
}

export async function getDailyRate(date = fxDateOf(), db = getDb()) {
  const snap = await db.collection(COLLECTION).doc(date).get();
  return snap.exists ? snap.data() : null;
}

// Devuelve la cotización del día; si no está, la trae, la guarda y la escribe en Odoo.
// writeOdooRate(date, rate) por defecto escribe en Odoo (writeOdooUsdRate); pasar null lo omite: un fallo de Odoo queda en odooError y no tira.
export async function ensureDailyRate({ date = fxDateOf(), db = getDb(), fetchImpl, writeOdooRate = writeOdooUsdRate } = {}) {
  const existing = await getDailyRate(date, db);
  if (existing) return existing;

  let doc;
  try {
    const blue = await fetchBlue(fetchImpl);
    doc = { date, rate: fxRateOf(blue), compra: blue.compra, venta: blue.venta, source: 'blue', fetchedAt: blue.fetchedAt };
  } catch (err) {
    console.error('[fx] no se pudo traer el blue:', err.message);
    throw httpError(NO_RATE_MSG, 503);
  }

  const ref = db.collection(COLLECTION).doc(date);
  try {
    await ref.create(doc);
  } catch (err) {
    if (err.code === 6 || /ALREADY_EXISTS/.test(err.message ?? '')) return getDailyRate(date, db);
    throw err;
  }

  if (!writeOdooRate) return doc;
  try {
    const odooRateId = await writeOdooRate(date, doc.rate);
    if (odooRateId !== undefined && odooRateId !== null) {
      await ref.update({ odooRateId });
      return { ...doc, odooRateId };
    }
  } catch (err) {
    console.error('[fx] no se pudo escribir la cotización en Odoo:', err.message);
    const odooError = String(err.message ?? err);
    await ref.update({ odooError }).catch(() => {});
    return { ...doc, odooError };
  }
  return doc;
}

// El cron de las 9:00 fija la cotización (y la escribe en Odoo) solo si el
// medio Efectivo USD está activo. Puro.
export const shouldFixDailyRate = (methods) => (methods ?? []).some((m) => m?.id === USD_METHOD_ID && m.active !== false);

export async function dailyFxJob({ loadMethods = getPaymentMethods, ensure = ensureDailyRate, log = console.log } = {}) {
  if (!shouldFixDailyRate(await loadMethods())) {
    log('[fx] Efectivo USD inactivo: no se fija cotización');
    return;
  }
  await ensure();
}

const dollars = (n) => `US$ ${n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Cobro en dólares: fija en el pago de Efectivo USD los pesos que aplica
// (`amount`), los dólares, el vuelto (pesos enteros) y la cotización usada.
// Tolerancia: un centavo de dólar en pesos. Con más de un medio no hay vuelto.
export function settleUsdPayments(payments, { rate, due }) {
  const i = payments.findIndex((p) => p.methodId === USD_METHOD_ID);
  if (i === -1) return payments;
  const converted = round2(payments[i].usd * rate);
  const tol = round2(rate * 0.01);
  let amount;
  let change = 0;
  if (payments.length === 1) {
    if (converted < due - tol) {
      // Lo que falta, en centavos de dólar y redondeado para arriba.
      const missing = Math.ceil(Math.round(((due - converted) / rate) * 1e4) / 100) / 100;
      throw new Error(`Faltan ${dollars(missing)} para cubrir el total de ${pesos(due)}`);
    }
    amount = due;
    if (converted > due) change = Math.round(converted - due);
  } else {
    const others = round2(payments.reduce((sum, p, j) => (j === i ? sum : sum + p.amount), 0));
    const paid = round2(converted + others);
    if (Math.abs(paid - due) > tol) {
      throw new Error(`Los pagos suman ${pesos(paid)} y el total es ${pesos(due)}: corregí los montos del pago dividido`);
    }
    amount = round2(due - others);
  }
  return payments.map((p, j) => (j === i ? { ...p, amount, change, rate } : p));
}
