import { TEAM_TOOL_DEFINITIONS } from '../ads/teamTools.js';
import { addDays } from '../engine/dates.js';
import { checkRange, MAX_ROWS, PERIOD_TOOL, RANGE_PROPS } from '../ads/period.js';
import { pinterestCampaignsBetween, pinterestMetrics } from './snapshot.js';

const s = (description) => ({ type: 'string', description });
const n = (description) => ({ type: 'number', description });
export const PIN_ACTIONS = ['pause', 'activate', 'budget', 'new_campaign', 'targeting', 'creative', 'other'];

// Una sola acción: Pinterest es de solo lectura, así que cada recomendación la hace una persona a mano
export const RECOMMEND_TOOL = {
  name: 'recommend_change',
  description: 'Dejarle al equipo una recomendación para hacer a mano en el administrador de anuncios de Pinterest. No ejecuta nada. Una recomendación por cambio.',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: PIN_ACTIONS },
      level: { type: 'string', enum: ['campaign', 'ad_group', 'ad'] },
      object_id: s('ID del objeto, tal como viene en los datos (omitir si es algo nuevo)'),
      object_name: s('Nombre del objeto'),
      current_budget_ars: n('Solo budget: presupuesto diario actual en pesos'),
      proposed_budget_ars: n('Solo budget: presupuesto diario propuesto en pesos (hasta ±20% por vez)'),
      steps: s('Qué hacer en Pinterest, en 1 a 4 pasos cortos'),
      title: s('Título corto, en lenguaje simple'),
      reason: s('Por qué, con los números de Pinterest de la familia del objeto'),
      expected_impact: s('Qué esperás que pase y cuándo se va a poder medir'),
    },
    required: ['action', 'steps', 'title', 'reason', 'expected_impact'],
  },
};

export const PINTEREST_TOOL_DEFINITIONS = [RECOMMEND_TOOL, ...TEAM_TOOL_DEFINITIONS.map((t) => (t.name === 'request_creative' ? {
  ...t,
  description: 'Pedirle al equipo un pin nuevo cuando hace falta (fatiga, producto o ángulo sin probar). Sé concreto: producto, qué se ve, título, descripción, a qué link lleva, por qué.',
  input_schema: {
    ...t.input_schema,
    properties: { ...t.input_schema.properties, style_notes: s('Formato (pin vertical 2:3, 1000×1500, imagen o video), producto, qué mostrar, título y descripción, link') },
  },
} : t))];

const HISTORY_DAYS = 89; // lo que la API deja mirar para atrás
export const PINTEREST_PERIOD_TOOL = {
  name: PERIOD_TOOL,
  description: `Medir en Pinterest un rango de fechas que no está en los datos actuales. Solo lectura. Devuelve las campañas de mayor gasto con las métricas de su familia. Para comparar, pedí dos períodos de la misma cantidad de días. Pinterest solo deja ver los últimos ${HISTORY_DAYS} días.`,
  input_schema: { type: 'object', properties: RANGE_PROPS, required: ['since', 'until'] },
};

export async function pinterestPeriod({ pinterest }, input, today) {
  const oldest = addDays(today, -HISTORY_DAYS);
  const invalid = checkRange(input, today) ?? (input.since < oldest ? `Pinterest solo deja ver desde el ${oldest}.` : null);
  if (invalid) return { error: invalid };
  const all = await pinterestCampaignsBetween({ pinterest, from: input.since, to: input.until });
  return {
    since: input.since, until: input.until,
    totalSpend: Math.round(all.reduce((t, c) => t + c.raw.spend, 0)),
    rows: all.slice(0, MAX_ROWS).map(({ raw, ...c }) => ({ ...c, metrics: pinterestMetrics(c.family, raw) })),
    omitted: Math.max(0, all.length - MAX_ROWS),
  };
}
