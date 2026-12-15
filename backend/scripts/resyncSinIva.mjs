// Re-sincroniza el historial de los canales que pasaron a sin IVA (locales,
// POS propio de locales, mayorista, ferias y notas de crédito), para que las
// comparaciones contra períodos viejos queden en la misma base.
// Uso: node scripts/resyncSinIva.mjs [--months=48]
// Escribe en el Firestore de producción.
import 'dotenv/config';
import { getProductsBySku } from '../firestore.mjs';
import { syncLocales } from '../sync/locales.mjs';
import { syncPosLocales } from '../sync/posLocales.mjs';
import { syncMayorista } from '../sync/mayorista.mjs';
import { syncFeria } from '../sync/feria.mjs';
import { syncCreditNotes } from '../sync/creditNotes.mjs';

const months = parseInt(process.argv.find((a) => a.startsWith('--months='))?.split('=')[1] || '48', 10);
const d = new Date();
d.setUTCMonth(d.getUTCMonth() - months);
const since = d.toISOString().slice(0, 19).replace('T', ' ');

const products = await getProductsBySku();
const categoryBySku = new Map([...products.values()].map((p) => [p.sku, p.category]));
console.log(`[resync] desde ${since} (${months} meses), ${categoryBySku.size} productos`);

for (const [name, run] of [
  ['locales', () => syncLocales(categoryBySku, since)],
  ['posLocales', () => syncPosLocales(categoryBySku, since)],
  ['mayorista', () => syncMayorista(categoryBySku, since)],
  ['feria', () => syncFeria(categoryBySku, since)],
  ['creditNotes', () => syncCreditNotes(categoryBySku, since)],
]) {
  const t = Date.now();
  console.log(`[resync] ${name}:`, await run(), `${Math.round((Date.now() - t) / 1000)} s`);
}
process.exit(0);
