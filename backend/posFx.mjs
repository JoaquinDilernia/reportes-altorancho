// Cotización del dólar del día (blue, promedio compra/venta) para las ventas en USD del POS.
// Se guarda una vez por día en Firestore (pos_fx/<YYYY-MM-DD>) y se pasa a Odoo.
import { getDb } from './firestore.mjs';
import { httpError } from './posHttp.mjs';
import { round2 } from './posPricing.mjs';
import { writeOdooUsdRate } from './posOdoo.mjs';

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
