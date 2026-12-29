import { describe, it, expect } from 'vitest';
import { adLink, isMayorista, leadsToRetail, mayoristaSummary } from '../src/ads/mayorista.js';
import { SYSTEM_PROMPT } from '../src/ads/systemPrompt.js';
import { CHAT_SYSTEM } from '../src/ads/chat.js';
import { createTestDb } from './helpers/testDb.js';
import { buildAdsApp, fakeMeta, fakeAnthropic, contextSection, waitRun } from './helpers/adsFakes.js';

const RETAIL = 'http://www.altorancho.com/iluminacion41/lamparas-inalambricas/';
const row = (id, o) => ({ campaign_id: id, spend: '26284', impressions: '99593', clicks: '998', actions: [{ action_type: 'link_click', value: '1078' }, { action_type: 'landing_page_view', value: '342' }], ...o });

describe('mayorista', () => {
  it('reconoce la campaña y a qué tienda lleva cada anuncio', () => {
    expect(isMayorista('altorancho_trafico_mayorista_aon')).toBe(true);
    expect(isMayorista('altorancho_trafico_upper_aon')).toBe(false);
    expect(leadsToRetail(RETAIL)).toBe(true);
    expect(leadsToRetail('https://altomayorista.com/productos/IME049VI/')).toBe(false);
    expect(leadsToRetail(null)).toBe(false);
  });
  it('lee el link de imagen, video y piezas por ubicación', () => {
    expect(adLink({ object_story_spec: { link_data: { link: 'https://a.com' } } })).toBe('https://a.com');
    expect(adLink({ object_story_spec: { video_data: { call_to_action: { value: { link: 'https://b.com' } } } } })).toBe('https://b.com');
    expect(adLink({ asset_feed_spec: { link_urls: [{ website_url: 'https://c.com' }] } })).toBe('https://c.com');
    expect(adLink({ id: '1' })).toBeNull();
  });
  it('resume solo lo mayorista, contra la semana anterior, y marca los activos con link minorista', () => {
    const campaigns = [
      { id: '1', name: 'altorancho_trafico_mayorista_aon', family: 'traffic', effectiveStatus: 'ACTIVE', dailyBudgetArs: 8000 },
      { id: '2', name: 'altorancho_trafico_upper_aon', family: 'traffic', effectiveStatus: 'ACTIVE' },
    ];
    const ads = [
      { id: 'a', name: 'banner', campaignId: '1', effectiveStatus: 'ACTIVE', link: RETAIL },
      { id: 'b', name: 'video', campaignId: '1', effectiveStatus: 'PAUSED', link: RETAIL },
      { id: 'c', name: 'ok', campaignId: '1', effectiveStatus: 'ACTIVE', link: 'https://altomayorista.com/' },
      { id: 'd', name: 'upper', campaignId: '2', effectiveStatus: 'ACTIVE', link: RETAIL },
    ];
    const s = mayoristaSummary({ campaigns, ads, week: [row('1'), row('2', { spend: '999999' })], prev: [] });
    expect(s.last7d).toMatchObject({ spend: 26284, landingPageViews: 342, costPerLandingPageView: 77, ctr: 1, linkClicks: 1078, landingRatePct: 32 });
    expect(s.prev7d).toMatchObject({ spend: 0, costPerLandingPageView: null, landingRatePct: null });
    expect(s.wrongLinkAds).toEqual([{ id: 'a', name: 'banner', link: RETAIL }]);
    expect(mayoristaSummary({ campaigns: [campaigns[1]], ads, week: [], prev: [] })).toBeNull();
  });
  it('el criterio va en la corrida y en Consultas, y el informe tiene su sección', () => {
    for (const p of [SYSTEM_PROMPT, CHAT_SYSTEM]) expect(p).toMatch(/altomayorista\.com/);
    expect(SYSTEM_PROMPT).toMatch(/\*\*Mayorista\*\*/);
  });
  it('llega al panel y al agente', async () => {
    const db = await createTestDb();
    const meta = fakeMeta();
    meta.objective = 'OUTCOME_TRAFFIC';
    meta.getCampaigns = async () => [{ id: '900', name: 'altorancho_trafico_mayorista_aon', objective: 'OUTCOME_TRAFFIC', status: 'ACTIVE', effective_status: 'ACTIVE' }];
    meta.getAds = async () => [{ id: '902', name: 'AD1', adset_id: '901', campaign_id: '900', status: 'ACTIVE', effective_status: 'ACTIVE', creative: { object_story_spec: { link_data: { link: RETAIL } } } }];
    const { call } = buildAdsApp({ db, meta, anthropic: fakeAnthropic([]) });
    const { snapshot } = (await call('get', '/api/ads/overview')).body;
    expect(snapshot.mayorista.wrongLinkAds).toEqual([{ id: '902', name: 'AD1', link: RETAIL }]);
    const { body } = await call('post', '/api/ads/runs');
    await waitRun(call, body.run.id);
    const sent = fakeAnthropic.lastParams.messages[0].content;
    expect(contextSection(sent, 'mayorista').last7d.spend).toBe(9000);
    expect(contextSection(sent, 'ads')[0].link).toBe(RETAIL);
    await call('post', '/api/ads/objects/900/status').send({ level: 'campaign', status: 'PAUSED', name: 'X' });
    const after = (await call('get', '/api/ads/overview')).body.snapshot.mayorista;
    expect(after.campaigns[0].effectiveStatus).toBe('PAUSED');
    expect(after.wrongLinkAds).toEqual([]);
    await db.close();
  });
});
