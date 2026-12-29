import { describe, it, expect } from 'vitest';
import { leadsToRetail, ratioWarning } from './pieces.js';

describe('piezas', () => {
  it('acepta 4:5 y 1:1 en feed y 9:16 en historia; avisa si están cruzadas', () => {
    expect(ratioWarning('feed', 1080, 1350)).toBeNull();
    expect(ratioWarning('feed', 1080, 1080)).toBeNull();
    expect(ratioWarning('story', 1080, 1920)).toBeNull();
    expect(ratioWarning('feed', 1080, 1920)).toMatch(/4:5/);
    expect(ratioWarning('story', 1080, 1350)).toMatch(/9:16/);
    expect(ratioWarning('feed', 0, 0)).toBeNull();
  });
  it('distingue la tienda minorista de la mayorista', () => {
    expect(leadsToRetail('https://www.altorancho.com/x')).toBe(true);
    expect(leadsToRetail('https://altomayorista.com/')).toBe(false);
    expect(leadsToRetail('')).toBe(false);
  });
});
