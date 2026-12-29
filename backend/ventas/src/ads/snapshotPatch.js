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

// El bloque Mayorista repite estado y presupuesto de sus campañas, y solo avisa del link en anuncios activos
function withMayorista(s) {
  if (!s.mayorista) return s;
  const campaigns = new Map(s.campaigns.map((c) => [c.id, c]));
  const active = new Set(s.ads.filter((a) => a.effectiveStatus === 'ACTIVE').map((a) => a.id));
  return {
    ...s,
    mayorista: {
      ...s.mayorista,
      campaigns: s.mayorista.campaigns.map((c) => {
        const { effectiveStatus, dailyBudgetArs } = campaigns.get(c.id) ?? c;
        return { ...c, effectiveStatus, dailyBudgetArs };
      }),
      wrongLinkAds: s.mayorista.wrongLinkAds.filter((a) => active.has(a.id)),
    },
  };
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
  if (!fields.status) return withMayorista(next);
  const campaigns = new Map(next.campaigns.map((c) => [c.id, c]));
  const adsets = new Map(next.adsets.map((a) => [a.id, a]));
  const patched = {
    ...next,
    campaigns: next.campaigns.map((c) => ({ ...c, effectiveStatus: effective(c) })),
    adsets: next.adsets.map((a) => ({ ...a, effectiveStatus: effective(a, campaigns.get(a.campaignId)) })),
    ads: next.ads.map((a) => ({ ...a, effectiveStatus: effective(a, campaigns.get(a.campaignId), adsets.get(a.adsetId)) })),
  };
  return withMayorista(patched);
}
