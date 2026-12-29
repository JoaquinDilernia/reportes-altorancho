// Pauta de la tienda mayorista: es otra Tienda Nube (altomayorista.com) pero comparte la cuenta publicitaria.
// Sus campañas se reconocen por el nombre (altorancho_trafico_mayorista_aon).
import { summarizeMetaRow } from './metrics.js';
import { familyMetrics } from './families.js';

export const MAYORISTA_URL = 'https://altomayorista.com';
const RETAIL_HOSTS = new Set(['altorancho.com', 'www.altorancho.com']);

export const isMayorista = (campaignName) => /mayorist/i.test(campaignName ?? '');

// Link al que lleva el anuncio, según cómo esté armado el creative (imagen, video o por ubicación)
export function adLink(creative) {
  const spec = creative?.object_story_spec;
  return spec?.link_data?.link ?? spec?.video_data?.call_to_action?.value?.link ?? creative?.asset_feed_spec?.link_urls?.[0]?.website_url ?? null;
}

export function leadsToRetail(link) {
  try {
    return RETAIL_HOSTS.has(new URL(link).hostname);
  } catch {
    return false;
  }
}

function totals(rows) {
  const sum = { spend: 0, impressions: 0, clicks: 0, landingPageViews: 0 };
  let linkClicks = 0;
  for (const row of rows) {
    const s = summarizeMetaRow(row);
    for (const k of Object.keys(sum)) sum[k] += s[k];
    linkClicks += Number(row.actions?.find((a) => a.action_type === 'link_click')?.value) || 0;
  }
  return {
    ...familyMetrics('traffic', sum), linkClicks,
    // De cada 100 clics en el link, cuántos terminan de cargar la página
    landingRatePct: linkClicks ? Math.round((sum.landingPageViews * 100) / linkClicks) : null,
  };
}

// null si la cuenta no tiene campañas mayoristas. campaigns y ads: los de la foto; week / prev: insights por campaña
export function mayoristaSummary({ campaigns, ads, week, prev }) {
  const own = campaigns.filter((c) => isMayorista(c.name));
  if (!own.length) return null;
  const ids = new Set(own.map((c) => c.id));
  const traffic = new Set(own.filter((c) => c.family === 'traffic').map((c) => c.id));
  const of = (rows) => rows.filter((r) => traffic.has(r.campaign_id));
  return {
    storeUrl: MAYORISTA_URL,
    campaigns: own.map((c) => ({ id: c.id, name: c.name, family: c.family, effectiveStatus: c.effectiveStatus, dailyBudgetArs: c.dailyBudgetArs })),
    last7d: totals(of(week)),
    prev7d: totals(of(prev)),
    wrongLinkAds: ads.filter((a) => ids.has(a.campaignId) && a.effectiveStatus === 'ACTIVE' && leadsToRetail(a.link)).map((a) => ({ id: a.id, name: a.name, link: a.link })),
  };
}
