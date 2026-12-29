import { describe, it, expect } from 'vitest';
import { manualRunLimit } from '../src/ads/runLimit.js';

const now = new Date('2026-12-29T18:00:00Z'); // 15:00 ART
const run = (startedAt, o = {}) => ({ status: 'done', input_tokens: 100, started_at: startedAt, ...o });

describe('cupo de Analizar', () => {
  it('sin corridas a mano, se puede', () => {
    expect(manualRunLimit([], now)).toEqual({ allowed: true, used: 0, max: 3, availableAt: null, reason: null });
  });
  it('una cada 2 horas', () => {
    const r = manualRunLimit([run('2026-12-29T17:00:00Z')], now);
    expect(r).toMatchObject({ allowed: false, used: 1, availableAt: '2026-12-29T19:00:00.000Z' });
    expect(manualRunLimit([run('2026-12-29T16:00:00Z')], now).allowed).toBe(true);
  });
  it('tres por día argentino: se libera a la medianoche', () => {
    const r = manualRunLimit(['2026-12-29T03:30:00Z', '2026-12-29T10:00:00Z', '2026-12-29T13:00:00Z'].map((t) => run(t)), now);
    expect(r).toMatchObject({ allowed: false, used: 3, availableAt: '2026-12-30T03:00:00.000Z' });
  });
  it('lo de ayer (hora argentina) no cuenta, salvo por las 2 horas', () => {
    const justAfterMidnight = new Date('2026-12-30T03:10:00Z');
    const r = manualRunLimit([run('2026-12-30T02:30:00Z')], justAfterMidnight);
    expect(r).toMatchObject({ allowed: false, used: 0, availableAt: '2026-12-30T04:30:00.000Z' });
  });
  it('si falló sin gastar IA no cuenta, pero pide 5 minutos desde que terminó', () => {
    const failed = (finished) => run('2026-12-29T17:40:00Z', { status: 'failed', input_tokens: 0, finished_at: finished });
    expect(manualRunLimit([failed('2026-12-29T17:58:00Z')], now)).toMatchObject({ allowed: false, used: 0, availableAt: '2026-12-29T18:03:00.000Z' });
    expect(manualRunLimit([failed('2026-12-29T17:50:00Z')], now).allowed).toBe(true);
  });
  it('si falló pero gastó IA, cuenta', () => {
    expect(manualRunLimit([run('2026-12-29T17:00:00Z', { status: 'failed' })], now)).toMatchObject({ allowed: false, used: 1 });
  });
});
