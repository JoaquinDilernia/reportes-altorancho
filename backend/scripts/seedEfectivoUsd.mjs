import 'dotenv/config';
import { getDb } from '../firestore.mjs';
import { DEFAULT_PAYMENT_METHODS, USD_METHOD_ID } from '../posConfig.mjs';

// Crea el medio de pago Efectivo USD (pos_payment_methods/efectivo_usd).
// Idempotente: si ya existe no toca nada. Queda inactivo; se activa al desplegar.
// El descuento es el del Efectivo guardado (si no hay, el inicial).
const db = getDb();
const ref = db.collection('pos_payment_methods').doc(USD_METHOD_ID);
if ((await ref.get()).exists) {
  console.log(`${USD_METHOD_ID} ya existe, no se cambia nada.`);
  process.exit(0);
}
const { id, ...base } = DEFAULT_PAYMENT_METHODS.find((m) => m.id === USD_METHOD_ID);
const cash = await db.collection('pos_payment_methods').doc('efectivo').get();
const fallback = DEFAULT_PAYMENT_METHODS.find((m) => m.id === 'efectivo').discountPct;
const discountPct = cash.exists && typeof cash.data().discountPct === 'number' ? cash.data().discountPct : fallback;
await ref.set({ ...base, discountPct, updatedAt: new Date() });
console.log(`${id} creado (inactivo, descuento ${discountPct} %).`);
