import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createTestDb } from './helpers/testDb.js';
import { contextSection, fakeAnthropic, queueAnthropic, say, toolTurn, waitRun } from './helpers/adsFakes.js';
import { createApp } from '../src/app.js';
import { createAuthMiddleware } from '../src/routes/authMiddleware.js';
import { createAdsRepo } from '../src/repo/ads.js';
import { createPinterestClient } from '../src/services/pinterest.js';
import { createPinterestAgentRunner, createPinterestChat } from '../src/pinads/agent.js';
import { buildPinterestSnapshot, createPinterestBaselineTaker } from '../src/pinads/snapshot.js';
import { pinterestPeriod } from '../src/pinads/tools.js';
import { createPinadsRouter, createPinterestSnapshots } from '../src/routes/pinads.js';

const NOW = new Date('2026-12-29T15:00:00Z');
const metrics = (spend, o = {}) => ({ SPEND_IN_MICRO_DOLLAR: spend * 1e6, TOTAL_IMPRESSION: 1000, TOTAL_CLICKTHROUGH: 20, ...o });
const sales = { TOTAL_CHECKOUT: 4, TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR: 400000 * 1e6 };

// API de Pinterest: guarda cada pedido y contesta como la v5
function fakeApi() {
  const calls = [];
  const get = async (path) => {
    const url = new URL(`https://x${path}`);
    calls.push(url);
    const q = url.searchParams;
    switch (url.pathname.replace('/ad_accounts/77/', '')) {
      case 'campaigns':
        return q.get('bookmark')
          ? { items: [{ id: '2', name: 'Tráfico deco', objective_type: 'CONSIDERATION', status: 'ACTIVE', summary_status: 'RUNNING' }, { id: '3', name: 'Vieja', objective_type: 'AWARENESS', summary_status: 'PAUSED' }], bookmark: null }
          : { items: [{ id: '1', name: 'Ventas', objective_type: 'WEB_CONVERSION', status: 'ACTIVE', summary_status: 'RUNNING', daily_spend_cap: 50000 * 1e6 }], bookmark: 'b2' };
      case 'ad_groups': return { items: [{ id: '11', name: 'Living', campaign_id: '1', summary_status: 'RUNNING', budget_type: 'CBO_ADGROUP', budget_in_micro_currency: 9e9 }] };
      case 'ads': return { items: [{ id: '111', ad_group_id: '11', campaign_id: '1', pin_id: '999', name: null, summary_status: 'APPROVED', destination_url: 'https://altorancho.com/' }] };
      case 'analytics': return [{ DATE: '2026-11-30', ...metrics(5) }, { DATE: '2026-12-28', ...metrics(60000, sales) }, { DATE: '2026-12-29', ...metrics(7000) }];
      case 'campaigns/analytics': return [{ CAMPAIGN_ID: '1', ...metrics(100000, sales) }, { CAMPAIGN_ID: 2, ...metrics(3000) }];
      case 'ad_groups/analytics': return [{ AD_GROUP_ID: '11', ...metrics(100000, sales) }];
      case 'ads/analytics': return [];
      default: throw new Error(`sin respuesta: ${path}`);
    }
  };
  return { calls, get };
}

function buildApp({ db, api = fakeApi(), anthropic = null }) {
  const repo = createAdsRepo(db, { platform: 'pinterest' });
  const pinterest = api ? createPinterestClient({ get: api.get, accountId: '77' }) : null;
  const snapshots = pinterest ? createPinterestSnapshots({ pinterest }) : null;
  const on = pinterest && anthropic;
  const app = createApp({
    apiRouter: [createAuthMiddleware({ password: 'pw' }), createPinadsRouter({
      repo, pinterest, snapshots,
      startRun: on ? createPinterestAgentRunner({ anthropic, repo, snapshots, log: { error() {} } }) : null,
      chatReply: on ? createPinterestChat({ anthropic, pinterest, repo, snapshots }) : null,
      takeBaseline: pinterest ? createPinterestBaselineTaker({ pinterest, repo }) : undefined,
    })],
  });
  return { repo, api, call: (method, url) => request(app)[method](url).set('authorization', 'Bearer pw') };
}

describe('foto de Pinterest', () => {
  it('pagina, mide cada campaña con su familia y convierte los montos', async () => {
    const api = fakeApi();
    const snap = await buildPinterestSnapshot({ pinterest: createPinterestClient({ get: api.get, accountId: '77' }), now: NOW });
    expect(snap).toMatchObject({ today: '2026-12-29', spendToday: 7000, month: { spend: 67000, purchases: 4, purchaseValue: 400000 } });
    expect(snap.daily.map((d) => d.date)).toEqual(['2026-12-28', '2026-12-29']);
    expect(snap.campaigns.map((c) => c.id)).toEqual(['1', '2', '3']);
    expect(snap.campaigns[0]).toMatchObject({ family: 'sales', dailyBudgetArs: 50000, status: 'RUNNING', platform7d: { spend: 100000, purchases: 4, roas: 4, cpa: 25000 } });
    expect(snap.campaigns[1].platform7d).toEqual({ spend: 3000, clicks: 20, ctr: 2, cpc: 150 });
    expect(snap.campaigns[2].platform7d.spend).toBe(0);
    expect(snap.adGroups[0]).toMatchObject({ campaignId: '1', dailyBudgetArs: null, family: 'sales' });
    expect(snap.ads[0]).toMatchObject({ name: 'Pin 999', platform7d: { spend: 0, purchases: 0 } });
    const week = api.calls.find((u) => u.pathname.endsWith('/campaigns/analytics')).searchParams;
    expect([week.get('start_date'), week.get('end_date'), week.get('granularity')]).toEqual(['2026-12-23', '2026-12-29', 'TOTAL']);
    expect(week.getAll('campaign_ids')).toEqual(['1,2,3']); // repetido, Pinterest toma uno solo
    expect(snap.last7d).toEqual({ spend: 67000, inCampaigns: 103000 });
    // El detalle no se pide para lo que está apagado y sin gasto
    expect(api.calls.find((u) => u.pathname.endsWith('/ads')).searchParams.getAll('campaign_ids')).toEqual(['1,2']);
  });

  it('una cuenta sin campañas no pide métricas sin ids', async () => {
    const paths = [];
    const get = async (p) => { paths.push(p); return p.includes('/analytics') ? [] : { items: [] }; };
    const snap = await buildPinterestSnapshot({ pinterest: createPinterestClient({ get, accountId: '77' }), now: NOW });
    expect(snap.campaigns).toEqual([]);
    expect(paths).toHaveLength(2);
  });

  it('por fechas: no deja pedir más atrás de lo que da Pinterest', async () => {
    const pinterest = createPinterestClient({ get: fakeApi().get, accountId: '77' });
    expect((await pinterestPeriod({ pinterest }, { since: '2026-08-01', until: '2026-08-10' }, '2026-12-29')).error).toMatch(/2026-10-01/);
    expect(await pinterestPeriod({ pinterest }, { since: '2026-12-01', until: '2026-12-10' }, '2026-12-29')).toMatchObject({ totalSpend: 103000, omitted: 0 });
  });
});

describe('agente de Pinterest', () => {
  let db;
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(() => db.close());
  beforeEach(() => db.exec("DELETE FROM ad_decisions; DELETE FROM ad_runs; UPDATE ad_settings SET agent_enabled = false;"));

  it('sin conectar: el panel abre y analizar da 503', async () => {
    const { call } = buildApp({ db, api: null });
    expect((await call('get', '/api/pinads/overview')).body).toMatchObject({ configured: { pinterest: false, agent: false }, snapshot: null, settings: { agent_enabled: false } });
    expect((await call('post', '/api/pinads/runs')).status).toBe(503);
  });

  it('Pinterest caído: muestra el error', async () => {
    const { call } = buildApp({ db, api: { get: async () => { throw new Error('Pinterest 401: Authentication failed.'); } } });
    const res = await call('get', '/api/pinads/overview');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ snapshot: null, pinterestError: 'Pinterest 401: Authentication failed.' });
  });

  it('analiza, deja la recomendación pendiente y "ya lo hice" no toca Pinterest', async () => {
    const rec = { action: 'budget', level: 'campaign', object_id: '1', object_name: 'Ventas', current_budget_ars: 50000, proposed_budget_ars: 60000, steps: 'Abrí la campaña y cambiá el presupuesto.', title: 'Subir Ventas', reason: 'ROAS 4', expected_impact: 'Más compras' };
    const { call, api, repo } = buildApp({ db, anthropic: fakeAnthropic([toolTurn(['recommend_change', rec], ['set_status', {}])]) });
    fakeAnthropic.firstMessage = undefined;
    const started = await call('post', '/api/pinads/runs');
    expect(started.status).toBe(202);
    expect(await waitRun(call, started.body.run.id, '/api/pinads')).toMatchObject({ status: 'done', report: 'fin' });
    expect(contextSection(fakeAnthropic.firstMessage, 'campaigns')).toHaveLength(2);
    const { decisions } = (await call('get', '/api/pinads/decisions')).body;
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ status: 'pending', title: 'Subir Ventas', platform: 'pinterest' });
    const before = api.calls.length;
    const done = await call('post', `/api/pinads/decisions/${decisions[0].id}/approve`);
    expect(done.body.decision).toMatchObject({ status: 'executed', result: { manual: true } });
    expect(api.calls.length).toBe(before);
    expect(await createAdsRepo(db).listDecisions()).toEqual([]); // no se mezcla con Meta
    expect(await repo.countPending()).toBe(0);
  });

  it('consultas: contesta y guarda el chat', async () => {
    const anthropic = queueAnthropic();
    anthropic.queue.push(say('Vamos bien.'));
    const { call } = buildApp({ db, anthropic });
    const res = await call('post', '/api/pinads/chats').send({ message: '¿Cómo venimos?' });
    expect(res.status).toBe(201);
    expect(res.body.messages.at(-1).content).toBe('Vamos bien.');
    expect(anthropic.calls[0].system).toHaveLength(3); // reglas + cuenta + panel
  });

  it('al prenderlo guarda la foto del antes', async () => {
    const { call, repo } = buildApp({ db });
    expect((await call('put', '/api/pinads/settings').send({ agent_enabled: true })).status).toBe(200);
    let base;
    for (let i = 0; i < 50 && !base; i++) { base = await repo.lastBaseline(); await new Promise((r) => setTimeout(r, 20)); }
    expect(base).toMatchObject({ reason: 'activated', data: { account: { sales: { spend: 100000 } } } });
  });
});
