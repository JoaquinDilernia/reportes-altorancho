import { fmtDateTime } from './format.js';

// Cupo de análisis a mano para mostrar al lado del botón: usados del día y, si no se puede, a qué hora se libera
export function runLimitText(limit) {
  const used = `${limit.used} de ${limit.max} análisis de hoy`;
  if (limit.allowed) return used;
  return `${used} · disponible a las ${fmtDateTime(limit.availableAt).split(' ')[1]}`;
}
