// Solo lectura: imprime 20 pagos normalizados de las últimas 24 h (doc enmascarado salvo los últimos 3 dígitos).
// Uso: MP_ACCESS_TOKEN=... node scripts/mpSample.mjs
import { createMpClient } from '../posMp.mjs';

if (!process.env.MP_ACCESS_TOKEN) {
  console.error('Falta MP_ACCESS_TOKEN. Corré: MP_ACCESS_TOKEN=<token> node scripts/mpSample.mjs');
  process.exit(1);
}

const mask = (doc) => (doc ? `${'*'.repeat(Math.max(doc.length - 3, 0))}${doc.slice(-3)}` : null);

const to = new Date();
const from = new Date(to.getTime() - 24 * 60 * 60 * 1000);
const payments = await createMpClient().searchPayments({ from, to });
const sample = payments.slice(0, 20).map((p) => ({ ...p, payerDoc: mask(p.payerDoc) }));
console.log(JSON.stringify(sample, null, 2));
console.log(`(${sample.length} de ${payments.length} pagos de las últimas 24 h)`);
