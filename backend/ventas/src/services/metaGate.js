// Control de llamadas a la cuenta publicitaria, compartido por todos los clientes de Meta del servidor.
// Con la app en acceso de desarrollo, Meta da 60 puntos por cuenta que decaen en 300 s (leer = 1, escribir = 3)
// y al pasarse bloquea 300 s. Lo de fondo se dosifica en 45 para dejarle lugar a lo que hace una persona.
const WINDOW_MS = 300_000;
const BACKGROUND_POINTS = 45;
const LIMITED_TIER = 'development_access';

export function createMetaGate({ now = Date.now } = {}) {
  let slots = []; // momento de cada punto usado o reservado, en orden
  let blockedUntil = 0;
  let paced = true;
  return {
    // Anota los puntos y devuelve cuánto esperar antes de llamar (0 si no se dosifica)
    reserve(points, { paced: background }) {
      const t = now();
      slots = slots.filter((s) => s > t - WINDOW_MS);
      const over = slots.length + points - BACKGROUND_POINTS;
      const at = background && paced && over > 0 ? Math.max(t, slots[over - 1] + WINDOW_MS) : t;
      for (let i = 0; i < points; i += 1) slots.push(at);
      slots.sort((a, b) => a - b);
      return at - t;
    },
    block(ms) { blockedUntil = Math.max(blockedUntil, now() + ms); },
    blockedFor: () => Math.max(0, blockedUntil - now()),
    // Nivel que informa Meta en cada respuesta: con más que desarrollo no hace falta dosificar
    setTier(tier) { paced = tier === LIMITED_TIER; },
  };
}
