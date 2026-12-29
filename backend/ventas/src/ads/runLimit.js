import { artDate, addDays, artDayStart } from '../engine/dates.js';

export const MAX_MANUAL_RUNS = 3; // por día (hora argentina) y por plataforma
const EVERY_MS = 2 * 3600_000;
const AFTER_FAILURE_MS = 5 * 60_000;

// Cupo de los análisis a mano (el botón y "Guardar y analizar"). runs: las corridas a mano recientes, en cualquier orden.
// Una que falló sin llegar a gastar IA (Meta limitado, por ejemplo) no cuenta: solo pide unos minutos.
export function manualRunLimit(runs, now = new Date()) {
  const today = artDate(now);
  const counted = runs.filter((r) => r.status !== 'failed' || r.input_tokens > 0);
  const free = runs.filter((r) => !counted.includes(r));
  const used = counted.filter((r) => artDate(r.started_at) === today).length;
  const ms = (d) => new Date(d).getTime();
  const waits = [
    ...counted.map((r) => ({ at: ms(r.started_at) + EVERY_MS, reason: 'Se puede analizar una vez cada 2 horas.' })),
    ...free.map((r) => ({ at: ms(r.finished_at ?? r.started_at) + AFTER_FAILURE_MS, reason: 'El último análisis falló: hay que esperar unos minutos.' })),
    ...(used >= MAX_MANUAL_RUNS ? [{ at: ms(artDayStart(addDays(today, 1))), reason: `Ya se usaron los ${MAX_MANUAL_RUNS} análisis de hoy.` }] : []),
  ].filter((w) => w.at > now.getTime()).sort((a, b) => b.at - a.at);
  const [wait] = waits;
  return {
    allowed: !wait, used, max: MAX_MANUAL_RUNS,
    availableAt: wait ? new Date(wait.at).toISOString() : null, reason: wait?.reason ?? null,
  };
}
