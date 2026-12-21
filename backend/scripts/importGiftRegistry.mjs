// Carga el registro maestro de gift cards físicas en Firestore (pos_gift_registry).
// Uso: node scripts/importGiftRegistry.mjs <ruta al CSV> [--dry-run]
// Solo crea las tarjetas que no existen: las ya cargadas (y su estado) no se tocan.
import { readFileSync } from 'node:fs';
import { parseRegistryCsv } from '../posGiftRegistry.mjs';
import { importRegistry } from '../posGiftRegistryService.mjs';

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('Uso: node scripts/importGiftRegistry.mjs <archivo.csv> [--dry-run]');
  process.exit(1);
}
const rows = parseRegistryCsv(readFileSync(file, 'utf8'));
const batches = new Set(rows.map((r) => r.batch));
console.log(`${rows.length} tarjetas en ${batches.size} planchas`);
if (flag === '--dry-run') process.exit(0);
const res = await importRegistry(rows);
console.log(`Creadas: ${res.created} · Ya existían: ${res.skipped}`);
process.exit(0);
