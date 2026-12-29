// Proporción esperada de cada ubicación, con tolerancia: avisa, no bloquea
const RATIOS = {
  feed: { ok: (r) => r >= 0.75 && r <= 1.05, ideal: '4:5 (1080×1350)' },
  story: { ok: (r) => r >= 0.5 && r <= 0.6, ideal: '9:16 (1080×1920)' },
};

export function ratioWarning(slot, width, height) {
  if (!width || !height || RATIOS[slot].ok(width / height)) return null;
  return `No tiene la proporción ideal, ${RATIOS[slot].ideal}: Meta la puede recortar.`;
}

export function leadsToRetail(link) {
  try {
    return ['altorancho.com', 'www.altorancho.com'].includes(new URL(link).hostname);
  } catch {
    return false;
  }
}
