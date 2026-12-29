import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { createTestDb } from './helpers/testDb.js';
import { buildAdsApp, fakeMeta, fakeAnthropic, contextSection, waitRun } from './helpers/adsFakes.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
let db;
let meta;
let app;
beforeAll(async () => { db = await createTestDb(); });
afterAll(() => db.close());
beforeEach(async () => {
  await db.exec('DELETE FROM ad_decisions; DELETE FROM ad_creative_media; DELETE FROM ad_creatives; DELETE FROM ad_runs;');
  meta = fakeMeta();
  app = buildAdsApp({ db, meta, anthropic: fakeAnthropic([]) });
});

const create = async (over = {}) => (await app.call('post', '/api/ads/creatives').send({ name: 'Lámpara', copy: 'texto', ...over })).body.creative.id;
const upload = (id, slot) => app.call('put', `/api/ads/creatives/${id}/media/${slot}`).set('content-type', 'image/png').send(PNG);
const listed = async (id) => (await app.call('get', '/api/ads/creatives')).body.creatives.find((c) => c.id === id);

describe('piezas', () => {
  it('se edita después de guardarla, y el link vacío vuelve a la tienda', async () => {
    const id = await create({ link: 'https://altorancho.com/productos/x' });
    const res = await app.call('patch', `/api/ads/creatives/${id}`).send({ name: 'Otra', copy: 'nuevo', headline: 'T', notes: 'n', link: '' });
    expect(res.status).toBe(200);
    expect(res.body.creative).toMatchObject({ name: 'Otra', copy: 'nuevo', headline: 'T', notes: 'n' });
    expect(res.body.creative.link).toMatch(/^https:\/\//);
    expect(res.body.creative.link).not.toMatch(/productos/);
    expect((await app.call('patch', `/api/ads/creatives/${id}`).send({ link: 'http://x.com' })).status).toBe(400);
  });

  it('la historia se saca sin tocar la de feed; publicada, ya no', async () => {
    const id = await create();
    await upload(id, 'feed');
    await upload(id, 'story');
    expect((await listed(id)).story).toBeTruthy();
    const res = await app.call('delete', `/api/ads/creatives/${id}/media/story`);
    expect(res.status).toBe(200);
    expect(res.body.creative.story).toBeNull();
    expect(res.body.creative.feed.kind).toBe('image');
    expect((await app.call('delete', `/api/ads/creatives/${id}/media/feed`)).status).toBe(404);
    await app.call('post', `/api/ads/creatives/${id}/publish`).send({ adset_id: '901' });
    expect((await app.call('delete', `/api/ads/creatives/${id}/media/story`)).status).toBe(409);
  });

  it('si falla la publicación queda el motivo en la pieza, y se borra al publicarla bien', async () => {
    const id = await create();
    await upload(id, 'feed');
    const original = meta.createAd;
    meta.createAd = async () => { throw new Error('Meta 100: Invalid parameter'); };
    await app.call('post', `/api/ads/creatives/${id}/publish`).send({ adset_id: '901' });
    expect(await listed(id)).toMatchObject({ status: 'unused', publish_error: expect.stringMatching(/Invalid parameter/) });
    meta.createAd = original;
    expect((await app.call('post', `/api/ads/creatives/${id}/publish`).send({ adset_id: '901' })).status).toBe(200);
    expect(await listed(id)).toMatchObject({ status: 'used', publish_error: null });
  });

  it('un reinicio a mitad de camino no la deja trabada en "Publicando"', async () => {
    const id = await create();
    await upload(id, 'feed');
    await app.repo.claimCreative(id);
    await app.repo.releaseStuckCreatives();
    expect(await listed(id)).toMatchObject({ status: 'unused', publish_error: expect.stringMatching(/reinició/) });
  });

  it('al agente le llegan solo las piezas con archivo de feed', async () => {
    const id = await create({ name: 'Lista' });
    await upload(id, 'feed');
    await create({ name: 'Sin archivo' });
    const { body } = await app.call('post', '/api/ads/runs');
    await waitRun(app.call, body.run.id);
    expect(contextSection(fakeAnthropic.lastParams.messages[0].content, 'unusedCreatives').map((c) => c.name)).toEqual(['Lista']);
  });
});
