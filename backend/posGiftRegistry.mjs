// posGiftRegistry.mjs — gift cards físicas (tarjetas impresas con número de 16
// dígitos). Lógica pura, sin I/O. Cada tarjeta es un cupón de Tiendanube con
// código = número de tarjeta, monto fijo y un solo uso.
//
// Estados: disponible (en el padrón, sin vender) → activando (creando el cupón)
// → activa (cupón vivo) → usada (canjeada en el local o en la web).

export const REGISTRY_COLLECTION = 'pos_gift_registry';
export const STATES = ['disponible', 'activando', 'activa', 'usada'];
export const SOLD_STATES = ['activando', 'activa', 'usada'];
// Una activación que quedó colgada (se cayó el proceso) se puede reintentar.
export const STALE_ACTIVATION_MS = 5 * 60 * 1000;

export const normalizeCardNumber = (raw) => String(raw ?? '').replace(/\D+/g, '');
export const isCardNumber = (n) => /^\d{16}$/.test(n);

export function parseAmount(raw) {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').replace(/[$\s.]/g, '').replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) throw new Error('Monto inválido');
  if (!Number.isInteger(n)) throw new Error('El monto va sin centavos');
  if (n > 10_000_000) throw new Error('Monto demasiado alto');
  return n;
}

export function parseEmail(raw) {
  const e = String(raw ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) throw new Error('Mail inválido');
  return e;
}

export const cleanText = (raw, max = 120) => String(raw ?? '').trim().slice(0, max);

// Mismos ajustes que los cupones de la app de gift cards web: monto fijo,
// un uso, cubre envío, se combina con otros descuentos, sin vencimiento.
export const couponBody = (number, amount) => ({
  code: number,
  type: 'absolute',
  value: amount.toFixed(2),
  valid: true,
  max_uses: 1,
  includes_shipping: true,
  combines_with_other_discounts: true,
  first_consumer_purchase: false,
});

export const couponUsed = (c) => Number(c?.used ?? 0) >= Number(c?.max_uses ?? 1);

// Un cupón ya existente con ese código se puede adoptar solo si está sin usar
// y vale lo mismo (p. ej. una activación anterior que se cortó a mitad).
export const couponAdoptable = (c, amount) =>
  c && c.type === 'absolute' && c.valid === true && !couponUsed(c) && Math.abs(Number(c.value) - amount) < 0.01;

// Qué cambio hay que guardar en la tarjeta según el cupón de Tiendanube.
// null = nada. Solo mira tarjetas activas.
export function reconcilePatch(card, coupon, now = new Date()) {
  if (card?.state !== 'activa') return null;
  if (!coupon) return card.warning === 'sin-cupon' ? null : { warning: 'sin-cupon' };
  if (couponUsed(coupon)) {
    return { state: 'usada', usedChannel: 'web', usedAt: now, usedBy: null, usedLocalId: null, warning: null };
  }
  if (coupon.valid === false) return card.warning === 'cupon-desactivado' ? null : { warning: 'cupon-desactivado' };
  return card.warning ? { warning: null } : null;
}

const toIso = (v) => {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate().toISOString();
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

// Lo que viaja al panel.
export function publicCard(number, d) {
  return {
    number,
    batch: d.batch ?? null,
    state: d.state,
    amount: d.amount ?? null,
    sku: d.sku ?? null,
    email: d.email ?? null,
    odooRef: d.odooRef ?? null,
    couponId: d.couponId ?? null,
    activatedAt: toIso(d.activatedAt),
    activatedBy: d.activatedBy ?? null,
    activatedLocalId: d.activatedLocalId ?? null,
    usedAt: toIso(d.usedAt),
    usedBy: d.usedBy ?? null,
    usedLocalId: d.usedLocalId ?? null,
    usedChannel: d.usedChannel ?? null,
    usedRef: d.usedRef ?? null,
    warning: d.warning ?? null,
  };
}

// CSV del registro maestro: "archivo,codigo" con el código entre comillas.
export function parseRegistryCsv(text) {
  const rows = [];
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
  for (const [i, line] of lines.entries()) {
    const [batchRaw, codeRaw] = line.split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
    if (i === 0 && /codigo/i.test(codeRaw ?? '')) continue;
    const number = normalizeCardNumber(codeRaw);
    if (!isCardNumber(number)) throw new Error(`Línea ${i + 1}: número inválido "${codeRaw}"`);
    rows.push({ batch: batchRaw || null, number });
  }
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.number)) throw new Error(`Número repetido en el CSV: ${r.number}`);
    seen.add(r.number);
  }
  return rows;
}

// Prefijos de 7 dígitos de las tarjetas activas: con uno o dos pedidos a
// Tiendanube (búsqueda por substring) se traen todos sus cupones.
export const couponPrefixes = (numbers) => [...new Set(numbers.map((n) => n.slice(0, 7)))];
