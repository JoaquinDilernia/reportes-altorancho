// Aplica en la foto en memoria un cambio que ya se hizo en Meta, para no volver a pedir toda la cuenta.
// Lo que crea cosas nuevas (anuncios, conjuntos) no se inventa acá: aparece en la próxima foto.
const LEVEL_KEY = { campaign: 'campaigns', adset: 'adsets', ad: 'ads' };

// Un objeto prendido hereda la pausa de lo que tiene arriba. Los estados propios de Meta (rechazado, en revisión) se respetan.
const INHERITED = new Set(['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED']);
function effective(o, campaign, adset) {
  if (!INHERITED.has(o.effectiveStatus)) return o.effectiveStatus;
  if (o.status === 'PAUSED') return 'PAUSED';
  if (campaign?.status === 'PAUSED') return 'CAMPAIGN_PAUSED';
  if (adset?.status === 'PAUSED') return 'ADSET_PAUSED';
  return 'ACTIVE';
}

export function patchSnapshot(snapshot, tool, input) {
  const change = {
    pause_ad: () => ['ad', input.ad_id, { status: 'PAUSED' }],
    set_status: () => [input.level, input.object_id, { status: input.status }],
    propose_budget_change: () => [input.level, input.object_id, { dailyBudgetArs: input.proposed_budget_ars }],
  }[tool]?.();
  if (!change) return snapshot;
  const [level, id, fields] = change;
  const key = LEVEL_KEY[level];
  if (!key) return snapshot;
  const next = { ...snapshot, [key]: snapshot[key].map((o) => (o.id === String(id) ? { ...o, ...fields } : o)) };
  if (!fields.status) return next;
  const campaigns = new Map(next.campaigns.map((c) => [c.id, c]));
  const adsets = new Map(next.adsets.map((a) => [a.id, a]));
  return {
    ...next,
    campaigns: next.campaigns.map((c) => ({ ...c, effectiveStatus: effective(c) })),
    adsets: next.adsets.map((a) => ({ ...a, effectiveStatus: effective(a, campaigns.get(a.campaignId)) })),
    ads: next.ads.map((a) => ({ ...a, effectiveStatus: effective(a, campaigns.get(a.campaignId), adsets.get(a.adsetId)) })),
  };
}
