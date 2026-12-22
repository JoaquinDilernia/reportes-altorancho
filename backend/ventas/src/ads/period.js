import { addDays, isYmd } from '../engine/dates.js';
import { metaTotals, summarizeMetaRow } from './metrics.js';
import { metaFamily, familyMetrics } from './families.js';

export const PERIOD_TOOL = 'get_period_metrics';
export const MAX_ROWS = 50;
const MAX_DAYS = 366;
const LEVELS = ['campaign', 'adset', 'ad'];
export const RANGE_PROPS = {
  since: { type: 'string', description: 'Primer día, AAAA-MM-DD' },
  until: { type: 'string', description: 'Último día incluido, AAAA-MM-DD (hasta hoy)' },
};

export const META_PERIOD_TOOL = {
  name: PERIOD_TOOL,
  description: 'Medir en Meta un rango de fechas que no está en los datos actuales (un mes, un evento como Black Friday, una semana puntual). Solo lectura. Devuelve los objetos de mayor gasto con las métricas de su familia. Para comparar, pedí dos períodos de la misma cantidad de días. Máximo 366 días.',
  input_schema: {
    type: 'object',
    properties: { ...RANGE_PROPS, level: { type: 'string', enum: LEVELS, description: 'campaign para el panorama; adset o ad solo si preguntan por conjuntos o anuncios' } },
    required: ['since', 'until', 'level'],
  },
};

// null si el rango sirve; si no, el mensaje para que el agente lo corrija
export function checkRange({ since, until } = {}, today) {
  if (!isYmd(since) || !isYmd(until)) return 'since y until tienen que ser fechas reales con formato AAAA-MM-DD.';
  if (since > until) return 'since no puede ser posterior a until.';
  if (until > today) return `until no puede ser futuro: hoy es ${today}.`;
  if (since < addDays(until, -(MAX_DAYS - 1))) return `El rango puede tener hasta ${MAX_DAYS} días.`;
  return null;
}

export async function metaPeriod({ meta }, input, today) {
  const { since, until, level } = input;
  const invalid = checkRange(input, today) ?? (LEVELS.includes(level) ? null : 'level tiene que ser campaign, adset o ad.');
  if (invalid) return { error: invalid };
  // El total sale de la cuenta: el detalle por objeto puede no traer lo archivado o borrado
  const [detail, account] = await Promise.all([meta.getInsights(level, since, until), meta.getInsights('account', since, until)]);
  const totalSpend = metaTotals(account).spend;
  const all = detail
    .map((r) => ({ id: r[`${level}_id`], campaignId: r.campaign_id, m: summarizeMetaRow(r) }))
    .sort((a, b) => b.m.spend - a.m.spend);
  const missing = totalSpend - all.reduce((s, r) => s + r.m.spend, 0);
  const top = all.slice(0, MAX_ROWS);
  const byIds = async (l, ids) => new Map((ids.length ? await meta.getByIds(l, ids) : []).map((o) => [o.id, o]));
  const [objects, campaigns] = await Promise.all([
    byIds(level, level === 'campaign' ? [] : top.map((r) => r.id)),
    byIds('campaign', [...new Set(top.map((r) => r.campaignId).filter(Boolean))]),
  ]);
  return {
    since, until, level, totalSpend,
    rows: top.map(({ id, campaignId, m }) => {
      const family = metaFamily(campaigns.get(campaignId)?.objective);
      return {
        id, name: (level === 'campaign' ? campaigns : objects).get(id)?.name ?? null, family,
        metrics: familyMetrics(family, { ...m, purchases: m.metaPurchases, purchaseValue: m.metaValue }),
      };
    }),
    omitted: all.length - top.length,
    // Hasta 1% es redondeo
    ...(missing > totalSpend * 0.01 ? { note: `El detalle no incluye $${missing} del gasto total (objetos archivados o borrados): aclaralo, sus compras tampoco están.` } : {}),
  };
}
