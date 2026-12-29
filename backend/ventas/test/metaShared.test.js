import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDb } from './helpers/testDb.js';
import { buildAdsApp, fakeMeta, fakeAnthropic, toolTurn, waitRun } from './helpers/adsFakes.js';

let db;
beforeEach(async () => { db = await createTestDb(); });
afterEach(() => db.close());

const counting = () => {
  const base = fakeMeta();
  const meta = { ...base, snapshots: 0, getAds: async () => { meta.snapshots += 1; return base.getAds(); } };
  return meta;
};
const limit = () => Object.assign(new Error('Meta pidió una pausa'), { code: 17, rateLimited: true });

describe('una sola foto de Meta', () => {
  it('panel y corrida usan la misma', async () => {
    const meta = counting();
    const { call } = buildAdsApp({ db, meta, anthropic: fakeAnthropic([]) });
    await call('get', '/api/ads/overview');
    const { body } = await call('post', '/api/ads/runs');
    expect((await waitRun(call, body.run.id)).status).toBe('done');
    await call('get', '/api/ads/overview');
    expect(meta.snapshots).toBe(1);
  });
  it('pausar la campaña se ve en el panel sin volver a pedir la cuenta', async () => {
    const meta = counting();
    const { call } = buildAdsApp({ db, meta });
    await call('get', '/api/ads/overview');
    await call('post', '/api/ads/objects/900/status').send({ level: 'campaign', status: 'PAUSED', name: 'X' });
    const paused = (await call('get', '/api/ads/overview')).body.snapshot;
    expect(paused.campaigns[0]).toMatchObject({ status: 'PAUSED', effectiveStatus: 'PAUSED' });
    expect(paused.adsets[0]).toMatchObject({ status: 'ACTIVE', effectiveStatus: 'CAMPAIGN_PAUSED' });
    expect(paused.ads[0].effectiveStatus).toBe('CAMPAIGN_PAUSED');
    await call('post', '/api/ads/objects/900/status').send({ level: 'campaign', status: 'ACTIVE', name: 'X' });
    const active = (await call('get', '/api/ads/overview')).body.snapshot;
    expect([active.campaigns[0], active.adsets[0], active.ads[0]].map((o) => o.effectiveStatus)).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE']);
    expect(meta.snapshots).toBe(1);
  });
  it('Actualizar no vuelve a pedir una foto de hace menos de un minuto', async () => {
    const meta = counting();
    const { call } = buildAdsApp({ db, meta });
    await call('get', '/api/ads/overview');
    await call('get', '/api/ads/overview?refresh=1');
    expect(meta.snapshots).toBe(1);
  });
});

describe('posts de Instagram', () => {
  it('al promocionar uno, la lista lo muestra promocionado sin tocar Actualizar', async () => {
    const { call } = buildAdsApp({ db });
    const [post] = (await call('get', '/api/ads/ig-posts')).body.posts;
    expect((await call('post', `/api/ads/ig-posts/${post.id}/promote`).send({ adset_id: '901', adset_name: 'A' })).status).toBe(200);
    expect((await call('get', '/api/ads/ig-posts')).body.posts[0].promotedIn).toHaveLength(1);
  });
});

describe('aprobar con Meta limitado', () => {
  it('la recomendación vuelve a quedar pendiente y se puede aprobar después', async () => {
    const meta = fakeMeta();
    const good = meta.setStatus;
    meta.setStatus = async () => { throw limit(); };
    const { call, repo } = buildAdsApp({ db, meta });
    const d = await repo.addDecision({ tool: 'set_status', input: { level: 'ad', object_id: '902', status: 'PAUSED' }, status: 'pending' });
    const res = await call('post', `/api/ads/decisions/${d.id}/approve`);
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/pausa/);
    expect(await repo.getDecision(d.id)).toMatchObject({ status: 'pending', decided_at: null });
    meta.setStatus = good;
    expect((await call('post', `/api/ads/decisions/${d.id}/approve`)).body.decision.status).toBe('executed');
  });
});

describe('cupo de Analizar en la API', () => {
  it('el segundo análisis seguido da 429 y el resumen dice cuándo se libera', async () => {
    const { call } = buildAdsApp({ db, anthropic: fakeAnthropic([]) });
    expect((await call('get', '/api/ads/overview')).body.manualRuns).toMatchObject({ allowed: true, used: 0, max: 3 });
    const { body } = await call('post', '/api/ads/runs');
    await waitRun(call, body.run.id);
    const again = await call('post', '/api/ads/runs');
    expect(again.status).toBe(429);
    const { manualRuns } = (await call('get', '/api/ads/overview')).body;
    expect(manualRuns).toMatchObject({ allowed: false, used: 1 });
    expect(Date.parse(manualRuns.availableAt)).toBeGreaterThan(Date.now());
  });
  it('responder y analizar sin cupo guarda la respuesta y avisa', async () => {
    const { call, repo } = buildAdsApp({ db, anthropic: fakeAnthropic([]) });
    const { body } = await call('post', '/api/ads/runs');
    await waitRun(call, body.run.id);
    const q = await repo.addQuestion({ question: '¿Participan del Hot Sale?' });
    const res = await call('post', `/api/ads/questions/${q.id}/answer`).send({ answer: 'Sí', analyze: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ run: null, question: { status: 'answered', answer: 'Sí' } });
    expect(res.body.note).toMatch(/Respuesta guardada/);
  });
  it('el análisis diario no gasta cupo', async () => {
    const { call, startRun } = buildAdsApp({ db, anthropic: fakeAnthropic([]) });
    await (await startRun('daily')).done;
    expect((await call('post', '/api/ads/runs')).status).toBe(202);
  });
});
