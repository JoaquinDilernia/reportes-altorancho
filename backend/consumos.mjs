// Consumos: gasto por día de Meta, Google y Pinterest, leído de Firestore (no llama a las plataformas).
import { queryMetaAdsDailyByRange, queryGoogleAdsDailyByRange, getSyncMetadata } from './firestore.mjs';
import { isPinterestConfigured, queryPinterestDaily, getPinterestStatus, firstPinterestDate } from './pinterestAds.mjs';
import { argDay } from './events.mjs';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
export const FIRST_MONTH = '2025-07'; // primer mes entero con gasto diario de Meta guardado

const pad = (n) => String(n).padStart(2, '0');
const daysIn = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate();
export const prevMonth = (month) => {
  const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 2, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
};

// sources: [{ id, label, updatedAt, since, docs, prevDocs }] con docs { date, spend }; since: primer día guardado (null: todos).
// Un día sin dato vale 0 si está dentro de lo leído; si no, null: no se sabe.
export function buildConsumos({ month, today, sources }) {
  const isCurrent = month === today.slice(0, 7);
  const count = isCurrent ? Number(today.slice(8)) : daysIn(month);
  const prev = prevMonth(month);
  const prevEnd = `${prev}-${pad(isCurrent ? Math.min(count, daysIn(prev)) : daysIn(prev))}`;
  const spends = sources.map((s) => new Map(s.docs.map((d) => [d.date, Number(d.spend) || 0])));
  const readUntil = sources.map((s) => (s.updatedAt ? argDay(s.updatedAt) : ''));

  let accumulated = 0;
  const days = [];
  for (let i = 1; i <= count; i += 1) {
    const date = `${month}-${pad(i)}`;
    const spend = Object.fromEntries(sources.map((s, k) => [s.id, spends[k].get(date) ?? (date <= readUntil[k] && date >= (s.since ?? '') ? 0 : null)]));
    const known = Object.values(spend).filter((v) => v !== null);
    const total = known.length ? known.reduce((a, b) => a + b, 0) : null;
    accumulated += total ?? 0;
    days.push({ date, spend, total, accumulated, partial: date === today, incomplete: known.length < sources.length });
  }

  const sum = (list) => list.reduce((a, d) => a + (Number(d.spend) || 0), 0);
  const platforms = sources.map((s) => ({
    id: s.id, label: s.label, updatedAt: s.updatedAt ?? null,
    total: days.reduce((a, d) => a + (d.spend[s.id] ?? 0), 0),
    // Sin el mes anterior completo la comparación engaña
    prevTotal: s.since && s.since > `${prev}-01` ? null : sum(s.prevDocs.filter((d) => d.date <= prevEnd)),
  }));
  const total = platforms.reduce((a, p) => a + p.total, 0);
  // El promedio no cuenta hoy, que está a medio gastar
  const closed = days.filter((d) => !d.partial && !d.incomplete);
  return {
    month, today, isCurrent, firstMonth: FIRST_MONTH, prevRange: { start: `${prev}-01`, end: prevEnd },
    platforms, total, prevTotal: platforms.some((p) => p.prevTotal === null) ? null : platforms.reduce((a, p) => a + p.prevTotal, 0),
    dailyAverage: closed.length ? closed.reduce((a, d) => a + d.total, 0) / closed.length : null,
    days,
  };
}

export async function getConsumos({ month, today = argDay(new Date().toISOString()) } = {}) {
  const current = today.slice(0, 7);
  const m = month || current;
  if (!MONTH.test(m) || m > current || m < FIRST_MONTH) throw Object.assign(new Error('mes inválido (AAAA-MM)'), { status: 400 });
  const prev = prevMonth(m);
  const read = async (id, label, query, updatedAt, first = () => null) => {
    const [docs, prevDocs, at, since] = await Promise.all([query(`${m}-01`, `${m}-31`), query(`${prev}-01`, `${prev}-31`), updatedAt(), first()]);
    return { id, label, docs, prevDocs, updatedAt: at, since };
  };
  const sources = [
    read('meta', 'Meta', queryMetaAdsDailyByRange, async () => (await getSyncMetadata('metaAds'))?.lastSyncedAt),
    read('google', 'Google', queryGoogleAdsDailyByRange, async () => (await getSyncMetadata('googleAds'))?.lastSyncedAt),
  ];
  // Pinterest aparece recién cuando sincronizó bien alguna vez
  if (isPinterestConfigured()) {
    const status = await getPinterestStatus();
    if (status.connected) sources.push(read('pinterest', 'Pinterest', queryPinterestDaily, async () => status.lastOkAt, firstPinterestDate));
  }
  return buildConsumos({ month: m, today, sources: await Promise.all(sources) });
}
