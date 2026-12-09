import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeFirestore } from './helpers/fakeFirestore.mjs';
import { addGiftCard, removeGiftCard, deactivateGiftCards, markGiftCardsUsed, releaseGiftCards, annulOrderReleasingGifts } from '../posGiftCardsService.mjs';

const CODE = 'GF0423E6FDA0';
const user = { id: 'c1', role: 'caja', localId: 'LL' };
const coupon = { id: 555, code: CODE, type: 'absolute', valid: true, value: '250000.00', used: 0, max_uses: 1, start_date: null, end_date: null };
// lst_price = valor de la gift (como en Odoo)
const products = [{ id: 7, default_code: 'GFT014AN', lst_price: 250000 }, { id: 8, default_code: 'GFT100', lst_price: 1000 }];

function setup({ order = {}, couponValue = coupon } = {}) {
  const db = createFakeFirestore();
  const calls = { coupon: 0, products: 0 };
  const deps = {
    db,
    today: '2026-12-09',
    findCouponByCode: async () => { calls.coupon += 1; return couponValue; },
    findGiftCardProducts: async () => { calls.products += 1; return products; },
  };
  const base = { number: 'LL-0001', localId: 'LL', status: 'pendiente', priceList: 'normal', lines: [], returnLines: [], giftCards: [], ...order };
  return db.collection('pos_orders').doc('o1').set(base).then(() => ({ db, deps, calls }));
}
const reservation = (db, code = CODE) => db.collection('pos_gift_cards').doc(code).get().then((s) => (s.exists ? s.data() : null));
const stored = (db, id = 'o1') => db.collection('pos_orders').doc(id).get().then((s) => s.data());

test('addGiftCard: carga la gift card y la reserva', async () => {
  const { db, deps } = await setup();
  const order = await addGiftCard('o1', user, ' gf0423-e6fda0 ', deps);
  assert.deepEqual(order.giftCards, [{ code: CODE, couponId: 555, amount: 250000, productId: 7, sku: 'GFT014AN' }]);
  assert.deepEqual((await stored(db)).giftCards, order.giftCards);
  const r = await reservation(db);
  assert.equal(r.state, 'reservado');
  assert.equal(r.orderId, 'o1');
  assert.equal(r.orderNumber, 'LL-0001');
  assert.equal(r.couponId, 555);
  assert.equal(r.amount, 250000);
});

test('addGiftCard: el mismo código en otra orden se rechaza', async () => {
  const { db, deps } = await setup();
  await db.collection('pos_orders').doc('o2').set({ number: 'LL-0002', localId: 'LL', status: 'pendiente', priceList: 'normal', lines: [], returnLines: [], giftCards: [] });
  await addGiftCard('o1', user, CODE, deps);
  await assert.rejects(addGiftCard('o2', user, CODE, deps), /Esta gift card está en otra venta \(LL-0001\)/);
  assert.deepEqual((await stored(db, 'o2')).giftCards, []);
});

test('addGiftCard: cargarla dos veces en la misma orden', async () => {
  const { deps } = await setup();
  await addGiftCard('o1', user, CODE, deps);
  await assert.rejects(addGiftCard('o1', user, CODE, deps), /ya está cargada/);
});

test('addGiftCard: formato inválido, sin llamar a Tiendanube', async () => {
  const { deps, calls } = await setup();
  await assert.rejects(addGiftCard('o1', user, 'BN015GFZ', deps), /^Error: El código no es de una gift card$/);
  assert.equal(calls.coupon, 0);
});

test('addGiftCard: cupón inexistente, vencido o de otro tipo', async () => {
  let s = await setup({ couponValue: null });
  await assert.rejects(addGiftCard('o1', user, CODE, s.deps), /No existe una gift card/);
  s = await setup({ couponValue: { ...coupon, end_date: '2026-12-01' } });
  await assert.rejects(addGiftCard('o1', user, CODE, s.deps), /vencida/);
  s = await setup({ couponValue: { ...coupon, type: 'percentage' } });
  await assert.rejects(addGiftCard('o1', user, CODE, s.deps), /No es una gift card/);
  assert.equal(await reservation(s.db), null);
});

test('addGiftCard: valor inválido del cupón', async () => {
  const s = await setup({ couponValue: { ...coupon, value: 'abc' } });
  await assert.rejects(addGiftCard('o1', user, CODE, s.deps), /valor inválido/);
  const z = await setup({ couponValue: { ...coupon, value: '0' } });
  await assert.rejects(addGiftCard('o1', user, CODE, z.deps), /valor inválido/);
});

test('addGiftCard: sin SKU para el monto', async () => {
  const { db, deps } = await setup({ couponValue: { ...coupon, value: '123456.00' } });
  await assert.rejects(addGiftCard('o1', user, CODE, deps), /No hay SKU de gift card para \$/);
  assert.equal(await reservation(db), null);
});

test('addGiftCard: Directorio, cambios o estado que no admite, sin reservar', async () => {
  for (const order of [
    { priceList: 'directorio' },
    { returnLines: [{ id: 'r1' }] },
    { status: 'confirmado' },
    { status: 'carrito' },
  ]) {
    const { db, deps } = await setup({ order });
    await assert.rejects(addGiftCard('o1', user, CODE, deps));
    assert.equal(await reservation(db), null);
  }
  const ok = await setup({ order: { status: 'error' } });
  await addGiftCard('o1', user, CODE, ok.deps);
});

test('addGiftCard: otro local no puede', async () => {
  const { deps } = await setup();
  await assert.rejects(addGiftCard('o1', { ...user, localId: 'OTRO' }, CODE, deps), /No tenés acceso a ese local/);
});

test('removeGiftCard: la saca de la orden y borra la reserva', async () => {
  const { db, deps } = await setup();
  await addGiftCard('o1', user, CODE, deps);
  const order = await removeGiftCard('o1', user, CODE.toLowerCase(), deps);
  assert.deepEqual(order.giftCards, []);
  assert.deepEqual((await stored(db)).giftCards, []);
  assert.equal(await reservation(db), null);
  // y se puede cargar de nuevo
  await addGiftCard('o1', user, CODE, deps);
});

test('removeGiftCard: si ya figura usada, hay que anular la venta', async () => {
  const { db, deps } = await setup();
  await addGiftCard('o1', user, CODE, deps);
  await db.collection('pos_gift_cards').doc(CODE).update({ state: 'usado' });
  await assert.rejects(removeGiftCard('o1', user, CODE, deps), /Esta gift card ya se desactivó: anulá la venta/);
  assert.equal((await stored(db)).giftCards.length, 1);
});

test('removeGiftCard: desactivada en Tiendanube → la reactiva, la saca y borra la reserva', async () => {
  const { db, deps } = await setup({ order: { status: 'error' } });
  await addGiftCard('o1', user, CODE, deps);
  await db.collection('pos_gift_cards').doc(CODE).update({ state: 'desactivado' });
  const valid = [];
  const order = await removeGiftCard('o1', user, CODE, { ...deps, setCouponValid: async (id, v) => { valid.push([id, v]); } });
  assert.deepEqual(valid, [[555, true]]);
  assert.deepEqual(order.giftCards, []);
  assert.deepEqual((await stored(db)).giftCards, []);
  assert.equal(await reservation(db), null);
});

test('removeGiftCard: desactivada y Tiendanube falla → no cambia nada', async () => {
  const { db, deps } = await setup({ order: { status: 'error' } });
  await addGiftCard('o1', user, CODE, deps);
  await db.collection('pos_gift_cards').doc(CODE).update({ state: 'desactivado' });
  const fail = async () => { throw new Error('Tiendanube API error 500: boom'); };
  await assert.rejects(removeGiftCard('o1', user, CODE, { ...deps, setCouponValid: fail }),
    /^Error: No se pudo reactivar GF0423E6FDA0 en Tiendanube: Tiendanube API error 500: boom\. Probá de nuevo$/);
  assert.equal((await stored(db)).giftCards.length, 1);
  assert.equal((await reservation(db)).state, 'desactivado');
});

test('removeGiftCard: código que no está en la orden', async () => {
  const { deps } = await setup();
  await assert.rejects(removeGiftCard('o1', user, CODE, deps), /no está cargada/);
});

test('tiendanube: findCouponByCode exige código exacto; setCouponValid hace PUT { valid }', async () => {
  const { findCouponByCode, setCouponValid } = await import('../tiendanube.mjs');
  const seen = [];
  const req = async (url) => { seen.push(url); return { data: [{ code: 'XGF0423E6FDA0Y' }, { code: CODE, id: 9 }] }; };
  assert.equal((await findCouponByCode('gf0423e6fda0', req)).id, 9);
  assert.match(seen[0], /\/coupons\?q=GF0423E6FDA0&per_page=50$/);
  assert.equal(await findCouponByCode(CODE, async () => ({ data: [{ code: 'XGF0423E6FDA0Y' }] })), null);
  assert.equal(await findCouponByCode(CODE, async () => { throw new Error('Tiendanube API error 404: Last page is 0'); }), null);
  const puts = [];
  await setCouponValid(9, false, async (...a) => { puts.push(a); return {}; });
  assert.match(puts[0][0], /\/coupons\/9$/);
  assert.deepEqual(puts[0].slice(1), ['PUT', { valid: false }]);
});

test('tiendanube: setCouponValid tolera una respuesta sin cuerpo', async () => {
  const { setCouponValid } = await import('../tiendanube.mjs');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 204 });
  try {
    await setCouponValid(9, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---- Confirmación: desactivar en Tiendanube y marcar usadas ----

const CODE2 = 'GF0000000ABC';
const coupon2 = { ...coupon, id: 777, code: CODE2, value: '100000.00' };
const giftOf = (c, amount, productId) => ({ code: c.code, couponId: c.id, amount, productId, sku: 'GFT' });

async function setupConfirm({ reservations = {}, coupons = { [CODE]: coupon, [CODE2]: coupon2 }, failValid = () => false } = {}) {
  const db = createFakeFirestore();
  const order = { id: 'o1', number: 'LL-0001', giftCards: [giftOf(coupon, 250000, 7), giftOf(coupon2, 100000, 8)] };
  for (const g of order.giftCards) {
    await db.collection('pos_gift_cards').doc(g.code).set({
      code: g.code, couponId: g.couponId, amount: g.amount, orderId: 'o1', orderNumber: 'LL-0001', state: 'reservado', ...reservations[g.code],
    });
  }
  const valid = [];
  const deps = {
    db,
    today: '2026-12-09',
    findCouponByCode: async (code) => coupons[code] ?? null,
    setCouponValid: async (id, v) => {
      valid.push([id, v]);
      if (failValid(id, v)) throw new Error('Tiendanube API error 500: boom');
    },
  };
  return { db, deps, order, valid };
}

test('deactivateGiftCards: desactiva cada cupón y pasa las reservas a desactivado', async () => {
  const { db, deps, order, valid } = await setupConfirm();
  await deactivateGiftCards(order, deps);
  assert.deepEqual(valid, [[555, false], [777, false]]);
  assert.equal((await reservation(db, CODE)).state, 'desactivado');
  assert.equal((await reservation(db, CODE2)).state, 'desactivado');
});

test('deactivateGiftCards: falla la segunda → reactiva la primera y las dos quedan reservadas', async () => {
  const { db, deps, order, valid } = await setupConfirm({ failValid: (id, v) => id === 777 && v === false });
  await assert.rejects(deactivateGiftCards(order, deps),
    /^Error: No se pudo desactivar la gift card GF0000000ABC en Tiendanube: Tiendanube API error 500: boom\. La venta no se confirmó$/);
  // La que falló también se reactiva (el PUT pudo haber llegado aunque la respuesta no).
  assert.deepEqual(valid, [[555, false], [777, false], [555, true], [777, true]]);
  assert.equal((await reservation(db, CODE)).state, 'reservado');
  assert.equal((await reservation(db, CODE2)).state, 'reservado');
});

test('deactivateGiftCards: reintento con la reserva ya desactivada y el cupón valid:false → repite el PUT valid:false sin error', async () => {
  const { db, deps, order, valid } = await setupConfirm({
    reservations: { [CODE]: { state: 'desactivado' }, [CODE2]: { state: 'desactivado' } },
    coupons: { [CODE]: { ...coupon, valid: false }, [CODE2]: { ...coupon2, valid: false } },
  });
  await deactivateGiftCards(order, deps);
  assert.deepEqual(valid, [[555, false], [777, false]]);
  assert.equal((await reservation(db, CODE)).state, 'desactivado');
});

test('deactivateGiftCards: reserva desactivada pero el cupón se usó en la web → falla y no confirma', async () => {
  const { deps, order, valid } = await setupConfirm({
    reservations: { [CODE]: { state: 'desactivado' } },
    coupons: { [CODE]: { ...coupon, valid: false, used: 1 }, [CODE2]: coupon2 },
  });
  await assert.rejects(deactivateGiftCards(order, deps), /GF0423E6FDA0 en Tiendanube: La gift card GF0423E6FDA0 ya se usó en otra compra: quitala de la venta\. La venta no se confirmó/);
  assert.deepEqual(valid, []);
});

test('deactivateGiftCards: reserva desactivada con el cupón inexistente o de otro id → falla', async () => {
  for (const c of [null, { ...coupon, id: 999, valid: false }]) {
    const { deps, order, valid } = await setupConfirm({
      reservations: { [CODE]: { state: 'desactivado' } },
      coupons: { [CODE]: c, [CODE2]: coupon2 },
    });
    await assert.rejects(deactivateGiftCards(order, deps), /GF0423E6FDA0 en Tiendanube: el cupón no coincide/);
    assert.deepEqual(valid, []);
  }
});

test('deactivateGiftCards: una ya desactivada en un intento anterior no se reactiva si falla otra', async () => {
  const { db, deps, order, valid } = await setupConfirm({
    reservations: { [CODE]: { state: 'desactivado' } },
    coupons: { [CODE]: { ...coupon, valid: false }, [CODE2]: { ...coupon2, valid: false } },
  });
  await assert.rejects(deactivateGiftCards(order, deps), /GF0000000ABC en Tiendanube: Esta gift card ya fue usada o está desactivada\. La venta no se confirmó/);
  assert.deepEqual(valid, [[555, false]]); // se reafirma valid:false, nunca se reactiva la de antes
  assert.equal((await reservation(db, CODE)).state, 'desactivado');
  assert.equal((await reservation(db, CODE2)).state, 'reservado');
});

test('deactivateGiftCards: cupón usado, reserva de otra venta o valor cambiado → no se desactiva nada', async () => {
  for (const opts of [
    { coupons: { [CODE]: { ...coupon, used: 1 }, [CODE2]: coupon2 } },
    { coupons: { [CODE]: null, [CODE2]: coupon2 } },
    { reservations: { [CODE]: { orderId: 'o9' } } },
    { reservations: { [CODE]: { state: 'usado' } } },
    { coupons: { [CODE]: { ...coupon, value: '200000.00' }, [CODE2]: coupon2 } },
    { coupons: { [CODE]: { ...coupon, id: 999 }, [CODE2]: coupon2 } },
  ]) {
    const { deps, order, valid } = await setupConfirm(opts);
    await assert.rejects(deactivateGiftCards(order, deps), /^Error: No se pudo desactivar la gift card GF0423E6FDA0 en Tiendanube: .+\. La venta no se confirmó$/);
    assert.deepEqual(valid, []);
  }
});

test('deactivateGiftCards: sin reserva → error', async () => {
  const { db, deps, order } = await setupConfirm();
  await db.collection('pos_gift_cards').doc(CODE).delete();
  await assert.rejects(deactivateGiftCards(order, deps), /GF0423E6FDA0 en Tiendanube: .*reserva/);
});

test('deactivateGiftCards: si falla la reactivación, esa reserva queda desactivada (como está en Tiendanube)', async () => {
  const { db, deps, order, valid } = await setupConfirm();
  deps.setCouponValid = async (id, v) => {
    valid.push([id, v]);
    if (id === 777 || v === true) throw new Error('caído');
  };
  await assert.rejects(deactivateGiftCards(order, deps), /GF0000000ABC en Tiendanube: caído/);
  // La que falló también se reactiva (el PUT pudo haber llegado aunque la respuesta no).
  assert.deepEqual(valid, [[555, false], [777, false], [555, true], [777, true]]);
  assert.equal((await reservation(db, CODE)).state, 'desactivado');
  assert.equal((await reservation(db, CODE2)).state, 'reservado');
});

test('markGiftCardsUsed: las reservas de la orden pasan a usado; las de otra venta no', async () => {
  const { db, deps, order } = await setupConfirm({
    reservations: { [CODE]: { state: 'desactivado' }, [CODE2]: { state: 'desactivado', orderId: 'o9' } },
  });
  await markGiftCardsUsed(order, deps);
  assert.equal((await reservation(db, CODE)).state, 'usado');
  assert.equal((await reservation(db, CODE2)).state, 'desactivado');
});

// ---- Anulación: liberar y reactivar ----

test('releaseGiftCards: desactivada o usada → reactiva en Tiendanube y borra la reserva', async () => {
  const { db, deps, order, valid } = await setupConfirm({ reservations: { [CODE]: { state: 'desactivado' }, [CODE2]: { state: 'usado' } } });
  const { warnings } = await releaseGiftCards(order, deps);
  assert.deepEqual(warnings, []);
  assert.deepEqual(valid, [[555, true], [777, true]]);
  assert.equal(await reservation(db, CODE), null);
  assert.equal(await reservation(db, CODE2), null);
});

test('releaseGiftCards: reservada → no toca Tiendanube y borra la reserva', async () => {
  const { db, deps, order, valid } = await setupConfirm();
  const { warnings } = await releaseGiftCards(order, deps);
  assert.deepEqual(warnings, []);
  assert.deepEqual(valid, []);
  assert.equal(await reservation(db, CODE), null);
  assert.equal(await reservation(db, CODE2), null);
});

test('releaseGiftCards: Tiendanube falla → aviso, la reserva queda y sigue con las demás', async () => {
  const { db, deps, order } = await setupConfirm({
    reservations: { [CODE]: { state: 'desactivado' }, [CODE2]: { state: 'desactivado' } },
    failValid: (id) => id === 555,
  });
  const { warnings } = await releaseGiftCards(order, deps);
  assert.deepEqual(warnings, ['No se pudo reactivar GF0423E6FDA0 en Tiendanube: reactivala a mano']);
  assert.equal((await reservation(db, CODE)).state, 'desactivado');
  assert.equal(await reservation(db, CODE2), null);
});

test('releaseGiftCards: no toca reservas de otra orden', async () => {
  const { db, deps, order, valid } = await setupConfirm({ reservations: { [CODE]: { state: 'desactivado', orderId: 'otra' } } });
  await releaseGiftCards(order, deps);
  assert.deepEqual(valid, []);
  assert.equal((await reservation(db, CODE)).orderId, 'otra');
});

test('annulOrderReleasingGifts: anula, libera y guarda los avisos', async () => {
  const calls = [];
  const annulled = { id: 'o1', warning: 'previo', giftCards: [{ code: CODE }] };
  const deps = {
    markOrderAnnulled: async (...a) => { calls.push(['annul', ...a]); return annulled; },
    releaseGiftCards: async (o) => { calls.push(['release', o.id]); return { warnings: ['w1'] }; },
    setOrderWarning: async (id, w) => { calls.push(['warn', id, w]); },
  };
  const res = await annulOrderReleasingGifts('o1', 'Ana', 'motivo', deps);
  assert.deepEqual(calls, [['annul', 'o1', 'Ana', 'motivo'], ['release', 'o1'], ['warn', 'o1', 'previo · w1']]);
  assert.equal(res.warning, 'previo · w1');
});

test('annulOrderReleasingGifts: sin gifts o sin avisos no libera ni guarda; si falla guardar, no tira', async () => {
  const calls = [];
  const base = {
    releaseGiftCards: async () => { calls.push('release'); return { warnings: [] }; },
    setOrderWarning: async () => { calls.push('warn'); throw new Error('x'); },
  };
  await annulOrderReleasingGifts('o1', 'Ana', '', { ...base, markOrderAnnulled: async () => ({ id: 'o1', giftCards: [] }) });
  assert.deepEqual(calls, []);
  await annulOrderReleasingGifts('o1', 'Ana', '', { ...base, markOrderAnnulled: async () => ({ id: 'o1', giftCards: [{ code: CODE }] }) });
  assert.deepEqual(calls, ['release']);
  const r = await annulOrderReleasingGifts('o1', 'Ana', '', { ...base, releaseGiftCards: async () => ({ warnings: ['w'] }), markOrderAnnulled: async () => ({ id: 'o1', giftCards: [{ code: CODE }] }) });
  assert.equal(r.warning, 'w');
});

test('removeGiftCard: si la transacción falla tras reactivar, vuelve a desactivar y relanza el error', async () => {
  const { db, deps } = await setup({ order: { status: 'error' } });
  await addGiftCard('o1', user, CODE, deps);
  await db.collection('pos_gift_cards').doc(CODE).update({ state: 'desactivado' });
  const valid = [];
  const failingDb = { collection: (n) => db.collection(n), runTransaction: async () => { throw new Error('tx boom'); } };
  await assert.rejects(removeGiftCard('o1', user, CODE, { ...deps, db: failingDb, setCouponValid: async (id, v) => { valid.push([id, v]); } }), /tx boom/);
  assert.deepEqual(valid, [[555, true], [555, false]]);
  assert.equal((await reservation(db)).state, 'desactivado');
});
