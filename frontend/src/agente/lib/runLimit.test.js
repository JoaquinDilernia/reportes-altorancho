import { describe, it, expect } from 'vitest';
import { runLimitText } from './runLimit.js';

describe('cupo de análisis', () => {
  it('disponible: solo los usados', () => {
    expect(runLimitText({ allowed: true, used: 1, max: 3, availableAt: null })).toBe('1 de 3 análisis de hoy');
  });
  it('sin cupo: la hora argentina en que se libera', () => {
    expect(runLimitText({ allowed: false, used: 1, max: 3, availableAt: '2026-12-29T19:00:00.000Z' })).toBe('1 de 3 análisis de hoy · disponible a las 16:00');
  });
});
