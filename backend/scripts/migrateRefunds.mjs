import 'dotenv/config';
import { getDb } from '../firestore.mjs';
import { getPaymentMethodsById } from '../posConfig.mjs';
import { migrationPatchOf, MIGRATION_FROM } from '../posRefundPlan.mjs';

// Devoluciones confirmadas desde el 2026-12-01 con reintegro no efectivo y sin mpRefunds:
// quedan `a_mano` (anteriores a los reintegros por Mercado Pago) para verlas en el listado.
// Por defecto solo cuenta (no imprime nombres ni documentos); con --apply escribe.
const apply = process.argv.includes('--apply');
const db = getDb();
const methodsById = await getPaymentMethodsById();
const snap = await db.collection('pos_orders').where('confirmedAt', '>=', MIGRATION_FROM).get();
let candidates = 0;
let patched = 0;
for (const d of snap.docs) {
  const o = d.data();
  if (!(o.refund?.cashBack?.length)) continue;
  candidates += 1;
  const patch = migrationPatchOf(o, methodsById);
  if (!patch) continue;
  patched += 1;
  if (apply) await d.ref.update({ ...patch, updatedAt: new Date() });
}
console.log(`${candidates} devoluciones con reintegro desde el 2026-12-01; ${patched} ${apply ? 'actualizadas' : 'se actualizarían (modo prueba, usá --apply para escribir)'}.`);
