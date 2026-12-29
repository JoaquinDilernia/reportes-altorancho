import { artDate, addDays } from '../engine/dates.js';
import { familyMetrics, pinterestFamily } from '../ads/families.js';
import { emptyRaw } from '../services/pinterest.js';

const pesos = (v) => Math.round(v);
const budget = (micro) => (Number(micro) > 0 ? pesos(Number(micro) / 1e6) : null);

// Pinterest no informa visitas a la página ni thruplays: esos campos no van
export function pinterestMetrics(family, raw) {
  const { landingPageViews, costPerLandingPageView, thruplays, ...m } = familyMetrics(family, raw);
  return { ...m, spend: pesos(m.spend), ...(m.purchaseValue === undefined ? {} : { purchaseValue: pesos(m.purchaseValue) }) };
}

const sum = (rows, k) => rows.reduce((s, r) => s + r[k], 0);

export async function buildPinterestSnapshot({ pinterest, now = new Date() }) {
  const today = artDate(now);
  const w7 = [addDays(today, -6), today];
  const prev = [addDays(today, -13), addDays(today, -7)];
  const monthFrom = `${today.slice(0, 7)}-01`;
  const [listed, daily] = await Promise.all([
    pinterest.listCampaigns(),
    pinterest.accountDaily(monthFrom < prev[0] ? monthFrom : prev[0], today),
  ]);
  const both = async (level, ids) => {
    const [a, b] = await Promise.all([pinterest.totals(level, ids, ...w7), pinterest.totals(level, ids, ...prev)]);
    return (id, family) => ({
      platform7d: pinterestMetrics(family, a.get(id) ?? emptyRaw()),
      platformPrev7d: pinterestMetrics(family, b.get(id) ?? emptyRaw()),
    });
  };

  const campaignMetrics = await both('campaign', listed.map((c) => String(c.id)));
  const campaigns = listed.map((c) => {
    const family = pinterestFamily(c.objective_type);
    return {
      id: String(c.id), name: c.name ?? '', objective: c.objective_type ?? null, family, status: c.summary_status ?? c.status,
      dailyBudgetArs: budget(c.daily_spend_cap), lifetimeBudgetArs: budget(c.lifetime_spend_cap), performancePlus: Boolean(c.is_performance_plus),
      ...campaignMetrics(String(c.id), family),
    };
  }).sort((a, b) => b.platform7d.spend - a.platform7d.spend);

  // El detalle, solo de lo prendido o con gasto en las dos semanas
  const live = campaigns.filter((c) => c.status === 'RUNNING' || c.status === 'ACTIVE' || c.platform7d.spend || c.platformPrev7d.spend);
  const familyOf = new Map(live.map((c) => [c.id, c.family]));
  const ids = [...familyOf.keys()];
  const [rawGroups, rawAds] = await Promise.all([pinterest.listAdGroups(ids), pinterest.listAds(ids)]);
  const [groupMetrics, adMetrics] = await Promise.all([
    both('ad_group', rawGroups.map((g) => String(g.id))), both('ad', rawAds.map((a) => String(a.id))),
  ]);
  const bySpend = (a, b) => b.platform7d.spend - a.platform7d.spend;
  const adGroups = rawGroups.map((g) => ({
    id: String(g.id), name: g.name ?? '', campaignId: String(g.campaign_id), family: familyOf.get(String(g.campaign_id)), status: g.summary_status ?? g.status,
    ...(g.budget_type === 'LIFETIME' ? { lifetimeBudgetArs: budget(g.budget_in_micro_currency) } : { dailyBudgetArs: g.budget_type === 'CBO_ADGROUP' ? null : budget(g.budget_in_micro_currency) }),
    ...groupMetrics(String(g.id), familyOf.get(String(g.campaign_id))),
  })).sort(bySpend);
  const ads = rawAds.map((a) => ({
    id: String(a.id), name: a.name || `Pin ${a.pin_id ?? a.id}`, adGroupId: String(a.ad_group_id), campaignId: String(a.campaign_id), family: familyOf.get(String(a.campaign_id)),
    status: a.summary_status ?? a.status, format: a.creative_type ?? null, link: a.destination_url ?? null, pinId: a.pin_id ?? null,
    ...(a.rejected_reasons?.length ? { rejectedReasons: a.rejected_reasons } : {}),
    ...adMetrics(String(a.id), familyOf.get(String(a.campaign_id))),
  })).sort(bySpend);

  const week = daily.filter((d) => d.date >= w7[0]);
  const month = daily.filter((d) => d.date >= monthFrom);
  return {
    today,
    spendToday: pesos(sum(daily.filter((d) => d.date === today), 'spend')),
    month: { spend: pesos(sum(month, 'spend')), purchases: sum(month, 'purchases'), purchaseValue: pesos(sum(month, 'purchaseValue')) },
    // Lo que gastó la cuenta en 7 días y cuánto de eso explican las campañas leídas: si no coincide, faltan datos
    last7d: { spend: pesos(sum(week, 'spend')), inCampaigns: campaigns.reduce((s, c) => s + c.platform7d.spend, 0) },
    daily: daily.filter((d) => d.date >= prev[0]).map((d) => ({ date: d.date, spend: pesos(d.spend), clicks: d.clicks, purchases: d.purchases, purchaseValue: pesos(d.purchaseValue) })),
    campaigns, adGroups, ads,
  };
}

// Campañas con movimiento en un rango, incluidas las archivadas
export async function pinterestCampaignsBetween({ pinterest, from, to }) {
  const listed = await pinterest.listCampaigns({ archived: true });
  const totals = await pinterest.totals('campaign', listed.map((c) => String(c.id)), from, to);
  return listed.filter((c) => totals.has(String(c.id)))
    .map((c) => ({ id: String(c.id), name: c.name ?? null, family: pinterestFamily(c.objective_type), raw: totals.get(String(c.id)) }))
    .filter((c) => c.raw.spend || c.raw.impressions || c.raw.purchases)
    .sort((a, b) => b.raw.spend - a.raw.spend);
}

// Foto de 30 días para comparar el antes y el después del agente (misma forma que Meta y Google)
export function createPinterestBaselineTaker({ pinterest, repo }) {
  return async (reason) => {
    const to = artDate();
    const from = addDays(to, -29);
    const rows = await pinterestCampaignsBetween({ pinterest, from, to });
    const sums = {};
    for (const c of rows) {
      sums[c.family] ??= emptyRaw();
      for (const k of Object.keys(c.raw)) sums[c.family][k] += c.raw[k];
    }
    return repo.addBaseline({
      reason,
      data: {
        period: { from, to },
        account: Object.fromEntries(Object.entries(sums).map(([f, raw]) => [f, pinterestMetrics(f, raw)])),
        campaigns: rows.map(({ raw, ...c }) => ({ ...c, metrics: pinterestMetrics(c.family, raw) })),
      },
    });
  };
}
