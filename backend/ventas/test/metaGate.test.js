import { describe, it, expect, vi } from 'vitest';
import { createMetaGate } from '../src/services/metaGate.js';
import { createMetaClient } from '../src/services/meta.js';

const clock = () => {
  const c = { t: 1_000_000 };
  c.now = () => c.t;
  c.sleep = vi.fn(async (ms) => { c.t += ms; });
  return c;
};
const ok = (body, headers = {}) => ({ status: 200, json: async () => body, headers: { get: (k) => headers[k] ?? null } });
const limited = () => ok({ error: { code: 17, message: 'User request limit reached' } });

describe('dosificación de Meta', () => {
  it('las primeras 45 lecturas no esperan; la 46 espera a que se libere la ventana', () => {
    const c = clock();
    const gate = createMetaGate({ now: c.now });
    for (let i = 0; i < 45; i++) expect(gate.reserve(1, { paced: true })).toBe(0);
    expect(gate.reserve(1, { paced: true })).toBe(300_000);
  });
  it('una escritura vale 3 y lo del panel suma puntos pero no espera', () => {
    const c = clock();
    const gate = createMetaGate({ now: c.now });
    for (let i = 0; i < 15; i++) expect(gate.reserve(3, { paced: false })).toBe(0);
    expect(gate.reserve(3, { paced: false })).toBe(0);
    expect(gate.reserve(1, { paced: true })).toBe(300_000);
  });
  it('pasada la ventana, vuelve a haber lugar', () => {
    const c = clock();
    const gate = createMetaGate({ now: c.now });
    for (let i = 0; i < 45; i++) gate.reserve(1, { paced: true });
    c.t += 300_001;
    expect(gate.reserve(1, { paced: true })).toBe(0);
  });
  it('con un nivel de acceso superior no dosifica', () => {
    const c = clock();
    const gate = createMetaGate({ now: c.now });
    gate.setTier('standard_access');
    for (let i = 0; i < 200; i++) expect(gate.reserve(1, { paced: true })).toBe(0);
  });
});

describe('cliente de Meta con límite', () => {
  const client = (c, gate, fetchFn, waitOnLimit) => createMetaClient({ accessToken: 't', accountId: 'act_1', fetchFn, sleep: c.sleep, gate, waitOnLimit });

  it('el de fondo espera lo que dura el bloqueo y sigue', async () => {
    const c = clock();
    const fetchFn = vi.fn().mockResolvedValueOnce(limited()).mockResolvedValue(ok({ data: [{ id: '1' }] }));
    const rows = await client(c, createMetaGate({ now: c.now }), fetchFn, true).getInsights('account', '2026-12-01', '2026-12-02');
    expect(rows).toEqual([{ id: '1' }]);
    expect(c.sleep.mock.calls.map((x) => x[0])).toEqual([310_000]);
  });
  it('el del panel no espera ni insiste mientras dura el bloqueo', async () => {
    const c = clock();
    const gate = createMetaGate({ now: c.now });
    const fetchFn = vi.fn().mockResolvedValue(limited());
    const meta = client(c, gate, fetchFn, false);
    await expect(meta.setStatus('1', 'PAUSED')).rejects.toMatchObject({ code: 17, rateLimited: true, message: expect.stringMatching(/6 minutos/) });
    await expect(meta.setStatus('1', 'PAUSED')).rejects.toMatchObject({ rateLimited: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(c.sleep).not.toHaveBeenCalled();
  });
  it('respeta el tiempo que informa Meta y lee el nivel de acceso', async () => {
    const c = clock();
    const gate = createMetaGate({ now: c.now });
    const usage = JSON.stringify({ 1: [{ type: 'ads_management', estimated_time_to_regain_access: 9, ads_api_access_tier: 'development_access' }] });
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(ok({ error: { code: 80004, message: 'too many calls' } }, { 'x-business-use-case-usage': usage }))
      .mockResolvedValue(ok({ data: [] }));
    await client(c, gate, fetchFn, true).getInsights('account', '2026-12-01', '2026-12-02');
    expect(c.sleep.mock.calls[0][0]).toBe(550_000);
  });
});
