// Lectura de la cuenta publicitaria de Pinterest (API v5). get(path) → JSON, con el token ya resuelto.
const COLUMNS = ['SPEND_IN_MICRO_DOLLAR', 'TOTAL_CHECKOUT', 'TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR', 'TOTAL_CLICKTHROUGH', 'TOTAL_IMPRESSION', 'TOTAL_ENGAGEMENT', 'TOTAL_IMPRESSION_USER'];
const LEVELS = {
  campaign: { path: 'campaigns', param: 'campaign_ids', id: 'CAMPAIGN_ID' },
  ad_group: { path: 'ad_groups', param: 'ad_group_ids', id: 'AD_GROUP_ID' },
  ad: { path: 'ads', param: 'ad_ids', id: 'AD_ID' },
};
const IDS_PER_CALL = 100; // la API acepta 250, pero la URL queda muy larga
const MAX_PAGES = 20;
const micro = (v) => (Number(v) || 0) / 1e6;

export const emptyRaw = () => ({ spend: 0, purchases: 0, purchaseValue: 0, clicks: 0, impressions: 0, engagements: 0, reach: 0 });
export const toRaw = (r) => ({
  spend: micro(r.SPEND_IN_MICRO_DOLLAR), purchases: Number(r.TOTAL_CHECKOUT) || 0, purchaseValue: micro(r.TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR),
  clicks: Number(r.TOTAL_CLICKTHROUGH) || 0, impressions: Number(r.TOTAL_IMPRESSION) || 0,
  engagements: Number(r.TOTAL_ENGAGEMENT) || 0, reach: Number(r.TOTAL_IMPRESSION_USER) || 0,
});

const groups = (ids) => Array.from({ length: Math.ceil(ids.length / IDS_PER_CALL) }, (_, i) => ids.slice(i * IDS_PER_CALL, (i + 1) * IDS_PER_CALL));

// Las listas van separadas por coma: con el parámetro repetido, Pinterest toma uno solo y devuelve el resto vacío
export function createPinterestClient({ get, accountId }) {
  const root = `/ad_accounts/${accountId}`;

  async function list(path, params) {
    const items = [];
    let bookmark = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const qs = new URLSearchParams([...params, ['page_size', '250'], ...(bookmark ? [['bookmark', bookmark]] : [])]);
      const res = await get(`${root}/${path}?${qs}`);
      items.push(...(res.items || []));
      bookmark = res.bookmark;
      if (!bookmark) break;
    }
    return items;
  }
  const byCampaign = async (path, campaignIds) => (await Promise.all(
    groups(campaignIds).map((ids) => list(path, [['campaign_ids', ids.join(',')]])),
  )).flat();
  const range = (from, to, granularity) => [['start_date', from], ['end_date', to], ['granularity', granularity], ['columns', COLUMNS.join(',')]];

  return {
    listCampaigns: ({ archived = false } = {}) => list('campaigns', [['entity_statuses', ['ACTIVE', 'PAUSED', ...(archived ? ['ARCHIVED'] : [])].join(',')]]),
    listAdGroups: (campaignIds) => byCampaign('ad_groups', campaignIds),
    listAds: (campaignIds) => byCampaign('ads', campaignIds),
    // Total del período por objeto: Map(id → métricas). Lo que no tuvo movimiento puede no venir.
    async totals(level, ids, from, to) {
      const { path, param, id } = LEVELS[level];
      const rows = (await Promise.all(groups(ids).map((g) => get(
        `${root}/${path}/analytics?${new URLSearchParams([...range(from, to, 'TOTAL'), [param, g.join(',')]])}`,
      )))).flat();
      return new Map(rows.filter((r) => r?.[id] != null).map((r) => [String(r[id]), toRaw(r)]));
    },
    async accountDaily(from, to) {
      const rows = await get(`${root}/analytics?${new URLSearchParams(range(from, to, 'DAY'))}`);
      return (Array.isArray(rows) ? rows : []).map((r) => ({ date: String(r.DATE).slice(0, 10), ...toRaw(r) }));
    },
  };
}
