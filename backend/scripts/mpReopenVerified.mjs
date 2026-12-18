// Antes de prender MP_RECONCILE=1: con la conciliación apagada, las ventas con
// cobros verificados salieron del cruce (mpOpen false). Este script vuelve a
// poner mpOpen en true a las confirmadas con algún cobro verificado de los
// últimos 30 días, para que la tarea las concilie. Por defecto SOLO LISTA.
// Uso (desde Reportes/backend, con las credenciales de Firestore):
//   node scripts/mpReopenVerified.mjs          → lista
//   node scripts/mpReopenVerified.mjs --apply  → escribe mpOpen true
import { getDb } from '../firestore.mjs';
import { verifiedSinceMs, VERIFIED_OPEN_DAYS } from '../posMpService.mjs';

const APPLY = process.argv.includes('--apply');
const now = Date.now();
const limit = VERIFIED_OPEN_DAYS * 24 * 60 * 60_000;
const db = getDb();

const snap = await db.collection('pos_orders').where('status', '==', 'confirmado').get();
const toReopen = [];
for (const doc of snap.docs) {
  const order = { id: doc.id, ...doc.data() };
  if (order.mpOpen) continue;
  const recent = Object.entries(order.mp ?? {})
    .filter(([, e]) => e?.status === 'verificado' && now - verifiedSinceMs(e, order) < limit);
  if (recent.length) toReopen.push({ order, keys: recent.map(([k]) => k) });
}

for (const { order, keys } of toReopen) console.log(`${order.number ?? order.id} | caja ${order.cashSessionId ?? '-'} | ${keys.join(', ')}`);
console.log(`\n${toReopen.length} ventas con cobros verificados de los últimos ${VERIFIED_OPEN_DAYS} días fuera del cruce.`);
if (!APPLY) {
  console.log('(solo lista: no se escribió nada. Para reabrirlas: --apply)');
} else {
  for (const { order } of toReopen) await db.collection('pos_orders').doc(order.id).update({ mpOpen: true, updatedAt: new Date() });
  console.log(`✓ ${toReopen.length} ventas vuelven al cruce (mpOpen true).`);
}
process.exit(0);
