import { describe, it, expect } from 'vitest';
import { checkRange, metaPeriod } from '../src/ads/period.js';
import { googlePeriod } from '../src/gads/period.js';
import { createAdsChat } from '../src/ads/chat.js';
import { createGoogleChat } from '../src/gads/chat.js';
import { createIdentity } from '../src/ads/agent.js';
import { createAdsRepo } from '../src/repo/ads.js';
import { fakeGoogleAds } from './helpers/gadsFakes.js';
import { config, fakeMeta, fakeReports, queueAnthropic, say, toolTurn } from './helpers/adsFakes.js';
import { createTestDb } from './helpers/testDb.js';

const TODAY = '2026-12-22';
const BLACK = { since: '2026-11-26', until: '2026-11-30' };

describe('rango de fechas', () => {
  it('acepta hasta 366 días y hasta hoy', () => {
    expect(checkRange(BLACK, TODAY)).toBeNull();
    expect(checkRange({ since: TODAY, until: TODAY }, TODAY)).toBeNull();
    expect(checkRange({ since: '2025-12-22', until: TODAY }, TODAY)).toBeNull(); // 366 días
  });
  it('rechaza fechas inexistentes, al revés, futuras o de más de 366 días', () => {
    expect(checkRange({ since: '2026-02-30', until: TODAY }, TODAY)).toMatch(/AAAA-MM-DD/);
    expect(checkRange({ since: '2026-11-30', until: '2026-11-26' }, TODAY)).toMatch(/posterior/);
    expect(checkRange({ since: '2026-12-01', until: '2026-12-23' }, TODAY)).toMatch(/2026-12-22/);
    expect(checkRange({ since: '2025-12-21', until: TODAY }, TODAY)).toMatch(/366/);
  });
});

describe('período de Meta', () => {
  const metaWith = (rows, over = {}) => {
    const calls = [];
    return {
      calls,
      getInsights: async (...a) => { calls.push(a); return rows; },
      getByIds: async (level, ids) => ids.map((id) => ({ id, name: `${level} ${id}`, objective: 'OUTCOME_SALES' })),
      ...over,
    };
  };
  const row = (i, spend) => ({
    campaign_id: '900', adset_id: '901', ad_id: String(1000 + i), spend: String(spend),
    actions: [{ action_type: 'purchase', value: '2' }], action_values: [{ action_type: 'purchase', value: String(spend * 5) }],
  });

  it('devuelve compras y ROAS de Meta con el nombre del objeto', async () => {
    const meta = metaWith([row(1, 10000)]);
    expect(await metaPeriod({ meta }, { ...BLACK, level: 'ad' }, TODAY)).toEqual({
      ...BLACK, level: 'ad', totalSpend: 10000, omitted: 0,
      rows: [{ id: '1001', name: 'ad 1001', family: 'sales', metrics: { spend: 10000, purchases: 2, purchaseValue: 50000, roas: 5, cpa: 5000 } }],
    });
    expect(meta.calls).toHaveLength(2);
    expect(meta.calls).toEqual(expect.arrayContaining([['ad', BLACK.since, BLACK.until], ['account', BLACK.since, BLACK.until]]));
  });
  it('con 60 anuncios manda los 50 de mayor gasto y el gasto total de todos', async () => {
    const res = await metaPeriod({ meta: metaWith(Array.from({ length: 60 }, (_, i) => row(i, i + 1))) }, { ...BLACK, level: 'ad' }, TODAY);
    expect(res.rows).toHaveLength(50);
    expect(res.rows[0].metrics.spend).toBe(60);
    expect(res).toMatchObject({ omitted: 10, totalSpend: 1830 });
  });
  it('el total es el de la cuenta, y avisa si el detalle no llega a cubrirlo', async () => {
    const meta = metaWith([row(1, 100)]);
    const { getInsights } = meta;
    meta.getInsights = async (level, ...r) => (level === 'account' ? [{ spend: '1000' }] : getInsights(level, ...r));
    const res = await metaPeriod({ meta }, { ...BLACK, level: 'ad' }, TODAY);
    expect(res.totalSpend).toBe(1000);
    expect(res.note).toMatch(/900/);
  });
  it('un objeto borrado en Meta aparece igual, sin nombre', async () => {
    const res = await metaPeriod({ meta: metaWith([row(1, 100)], { getByIds: async () => [] }) }, { ...BLACK, level: 'ad' }, TODAY);
    expect(res.rows[0]).toMatchObject({ id: '1001', name: null, family: 'engagement', metrics: { spend: 100 } });
  });
  it('con rango o nivel inválido no llama a Meta', async () => {
    const meta = metaWith([]);
    expect((await metaPeriod({ meta }, { since: 'ayer', until: TODAY, level: 'ad' }, TODAY)).error).toBeTruthy();
    expect((await metaPeriod({ meta }, { ...BLACK, level: 'account' }, TODAY)).error).toMatch(/level/);
    expect(meta.calls).toEqual([]);
  });
});

describe('período de Google', () => {
  const repo = { getSettings: async () => ({ purchase_action: null }) };
  it('devuelve gasto y compras por campaña, incluidas las eliminadas', async () => {
    const res = await googlePeriod({ gads: fakeGoogleAds(), repo }, BLACK, TODAY);
    const marca = res.rows.find((r) => r.id === '101');
    expect(marca).toMatchObject({ name: 'altorancho_search_marca', family: 'sales', metrics: { spend: 14000, purchases: 3, purchaseValue: 270000 } });
    expect(res.rows.map((r) => r.id)).toContain('104');
    expect(res.totalSpend).toBe(77000);
    expect(res.note).toBeUndefined();
  });
  it('sin acción de compra devuelve el gasto y avisa', async () => {
    const gads = fakeGoogleAds();
    const { search } = gads;
    gads.search = (q) => (/FROM conversion_action/.test(q) ? Promise.resolve([]) : search(q));
    const res = await googlePeriod({ gads, repo }, BLACK, TODAY);
    expect(res.rows.length).toBeGreaterThan(0);
    expect(res.note).toMatch(/acción de compra/);
  });
  it('con rango inválido no llama a Google', async () => {
    const gads = fakeGoogleAds();
    expect((await googlePeriod({ gads, repo }, { since: TODAY, until: '2027-01-01' }, TODAY)).error).toBeTruthy();
    expect(gads.searchCount).toBe(0);
  });
});

it('el chat mide un período sin dejar recomendaciones, y si la plataforma falla se lo dice al agente', async () => {
  const db = await createTestDb();
  const repo = createAdsRepo(db), gRepo = createAdsRepo(db, { platform: 'google' });
  const meta = fakeMeta(), gads = fakeGoogleAds(), anthropic = queueAnthropic();
  const chats = [
    [repo, createAdsChat({ anthropic, meta, reports: fakeReports(), repo, identity: createIdentity({ meta, config }) })],
    [gRepo, createGoogleChat({ anthropic, gads, repo: gRepo })],
  ];
  const input = { since: '2026-01-01', until: '2026-01-05', level: 'campaign' };
  for (const [r, reply] of chats) {
    const { id } = await r.createChat('Enero');
    anthropic.queue.push(toolTurn(['get_period_metrics', input]), say('Enero fue flojo.'));
    expect(await reply(id, '¿Cómo nos fue en enero?')).toMatchObject({ content: 'Enero fue flojo.', actions: [] });
    const [result] = anthropic.calls.at(-1).messages.at(-1).content;
    expect(JSON.parse(result.content)).toMatchObject({ since: '2026-01-01', rows: expect.any(Array) });
    expect(await r.listDecisions()).toEqual([]);
  }
  meta.getInsights = async () => { throw new Error('Meta 17: límite de llamadas'); };
  const { id } = await repo.createChat('Febrero');
  anthropic.queue.push(toolTurn(['get_period_metrics', input]), say('No pude medirlo.'));
  await chats[0][1](id, '¿Y febrero?');
  expect(anthropic.calls.at(-1).messages.at(-1).content[0]).toMatchObject({ is_error: true, content: expect.stringMatching(/límite de llamadas/) });
  await db.close();
});
