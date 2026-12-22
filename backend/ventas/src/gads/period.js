import { checkRange, MAX_ROWS, PERIOD_TOOL, RANGE_PROPS } from '../ads/period.js';
import { googleFamily } from '../ads/families.js';
import { addMetrics, addPurchases, between, emptyRaw, lit, pesos, toFamilyMetrics } from './snapshot.js';
import { resolvePurchaseAction } from './purchaseAction.js';

export const GOOGLE_PERIOD_TOOL = {
  name: PERIOD_TOOL,
  description: 'Medir en Google un rango de fechas que no está en los datos actuales (un mes, un evento como Black Friday, una semana puntual). Solo lectura. Devuelve las campañas de mayor gasto con las métricas de su familia. Para comparar, pedí dos períodos de la misma cantidad de días. Máximo 366 días.',
  input_schema: { type: 'object', properties: RANGE_PROPS, required: ['since', 'until'] },
};

export async function googlePeriod({ gads, repo }, input, today) {
  const invalid = checkRange(input, today);
  if (invalid) return { error: invalid };
  const { since, until } = input;
  const purchaseAction = await resolvePurchaseAction(gads, await repo.getSettings());
  // Sin filtrar por estado: lo eliminado también gastó
  const [costRows, purchaseRows] = await Promise.all([
    gads.search(`SELECT campaign.id, campaign.name, campaign.bidding_strategy_type, metrics.cost_micros, metrics.clicks, metrics.impressions
FROM campaign
WHERE ${between(since, until)}`),
    purchaseAction ? gads.search(`SELECT campaign.id, segments.conversion_action, metrics.all_conversions, metrics.all_conversions_value
FROM campaign
WHERE ${between(since, until)} AND segments.conversion_action = ${lit(purchaseAction.resourceName)}`) : [],
  ]);
  const byId = new Map();
  for (const r of costRows) {
    const id = String(r.campaign?.id);
    if (!byId.has(id)) byId.set(id, { id, name: r.campaign?.name ?? null, family: googleFamily({ biddingStrategyType: r.campaign?.biddingStrategyType }), raw: emptyRaw() });
    addMetrics(byId.get(id).raw, r.metrics);
  }
  for (const r of purchaseRows) {
    const c = byId.get(String(r.campaign?.id));
    if (c) addPurchases(c.raw, r.metrics);
  }
  // Google devuelve también las campañas sin movimiento en el período
  const all = [...byId.values()]
    .filter((c) => c.raw.costMicros > 0 || c.raw.impressions > 0 || c.raw.purchases > 0)
    .sort((a, b) => b.raw.costMicros - a.raw.costMicros);
  const top = all.slice(0, MAX_ROWS);
  const notes = [];
  if (!purchaseAction) notes.push('No hay una acción de compra activa en Google: las compras salen en 0 y no se pueden juzgar ventas.');
  if (purchaseAction?.overrideMissing) notes.push('La acción de compra elegida en Ajustes ya no está activa: se usó la automática.');
  return {
    since, until,
    totalSpend: pesos(all.reduce((s, c) => s + c.raw.costMicros, 0)),
    rows: top.map(({ id, name, family, raw }) => ({ id, name, family, metrics: toFamilyMetrics(family, raw) })),
    omitted: all.length - top.length,
    ...(notes.length ? { note: notes.join(' ') } : {}),
  };
}
