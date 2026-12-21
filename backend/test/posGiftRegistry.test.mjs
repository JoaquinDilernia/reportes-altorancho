import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeFirestore } from './helpers/fakeFirestore.mjs';
import { parseAmount, parseEmail, parseRegistryCsv, reconcilePatch, couponBody, normalizeCardNumber } from '../posGiftRegistry.mjs';
import { activateCard, redeemCard, getCard, listCards, updateCard, importRegistry, listGiftSkus } from '../posGiftRegistryService.mjs';
const PRODUCTS = [1000, 1500, 2000, 50000].map((v, i) => ({ id: i + 1, default_code: 'GFT00' + (i + 1), lst_price: v })).reverse();

const N = '4538208656905757';
const N2 = '4538208602035291';
const caja = { id: 'u1', name: 'Sofi', role: 'caja', localId: 'LL' };
const admin = { id: 'a1', name: 'Joaco', role: 'admin', localId: null };
const NOW = new Date('2026-12-21T15:00:00Z');

function setup() {
  const db = createFakeFirestore();
  const tn = new Map(); // code -> coupon
  let nextId = 100;
  const calls = { create: 0, setValid: [], update: [] };
  const deps = {
    db,
    now: () => NOW,
    findCouponByCode: async (code) => tn.get(code) ?? null,
    createCoupon: async (body) => { calls.create += 1; const c = { id: ++nextId, used: 0, ...body }; tn.set(body.code, c); return c; },
    setCouponValid: async (id, valid) => { calls.setValid.push([id, valid]); for (const c of tn.values()) if (c.id === id) c.valid = valid; },
    updateCoupon: async (id, patch) => { calls.update.push([id, patch]); for (const c of tn.values()) if (c.id === id) Object.assign(c, patch); },
    findCouponsByQuery: async (q) => [...tn.values()].filter((c) => c.code.includes(q)),
    findGiftCardProducts: async () => PRODUCTS,
  };
  return importRegistry([{ number: N, batch: 'Plancha_1' }, { number: N2, batch: 'Plancha_1' }], deps).then(() => ({ db, tn, deps, calls }));
}
const stored = (db, n = N) => db.collection('pos_gift_registry').doc(n).get().then((s) => s.data());

test('parsers', () => {
  assert.equal(parseAmount('50.000'), 50000);
  assert.equal(parseAmount(25000), 25000);
  assert.throws(() => parseAmount('0'), /Monto inválido/);
  assert.throws(() => parseAmount('10,5'), /sin centavos/);
  assert.equal(parseEmail(' Ana@Mail.com '), 'ana@mail.com');
  assert.throws(() => parseEmail('ana@'), /Mail inválido/);
  assert.equal(normalizeCardNumber('4538 2086-5690 5757'), N);
  assert.deepEqual(couponBody(N, 50000), {
    code: N, type: 'absolute', value: '50000.00', valid: true, max_uses: 1,
    includes_shipping: true, combines_with_other_discounts: true, first_consumer_purchase: false,
  });
});

test('parseRegistryCsv: lee el CSV y rechaza repetidos', () => {
  const rows = parseRegistryCsv(`archivo,codigo\r\nPlancha_1,"${N}"\r\nPlancha_2,"${N2}"\r\n`);
  assert.deepEqual(rows, [{ batch: 'Plancha_1', number: N }, { batch: 'Plancha_2', number: N2 }]);
  assert.throws(() => parseRegistryCsv(`archivo,codigo\nP,"${N}"\nP,"${N}"`), /repetido/);
  assert.throws(() => parseRegistryCsv(`archivo,codigo\nP,"123"`), /inválido/);
});

test('reconcilePatch: usado en Tiendanube → usada por web', () => {
  const card = { state: 'activa' };
  assert.equal(reconcilePatch(card, { used: 0, max_uses: 1, valid: true }), null);
  assert.equal(reconcilePatch(card, { used: 1, max_uses: 1, valid: true }, NOW).state, 'usada');
  assert.equal(reconcilePatch(card, { used: 1, max_uses: 1 }, NOW).usedChannel, 'web');
  assert.deepEqual(reconcilePatch(card, null), { warning: 'sin-cupon' });
  assert.equal(reconcilePatch({ state: 'usada' }, { used: 1 }), null);
});

test('importRegistry no pisa tarjetas existentes', async () => {
  const { db, deps } = await setup();
  await db.collection('pos_gift_registry').doc(N).update({ state: 'activa' });
  assert.deepEqual(await importRegistry([{ number: N, batch: 'X' }], deps), { created: 0, skipped: 1 });
  assert.equal((await stored(db)).state, 'activa');
});

test('activateCard: crea el cupón y deja la tarjeta activa', async () => {
  const { db, tn, deps, calls } = await setup();
  const card = await activateCard('4538 2086 5690 5757', { amount: '50.000', email: 'Ana@mail.com', odooRef: 'S0123' }, caja, deps);
  assert.equal(card.state, 'activa');
  assert.equal(card.amount, 50000);
  assert.equal(card.email, 'ana@mail.com');
  assert.equal(card.activatedBy, 'Sofi');
  assert.equal(card.activatedLocalId, 'LL');
  assert.equal(card.odooRef, 'S0123');
  assert.equal(calls.create, 1);
  assert.equal(tn.get(N).value, '50000.00');
  assert.equal((await stored(db)).couponId, tn.get(N).id);
});

test('activateCard: no activa dos veces ni números fuera del registro', async () => {
  const { deps, calls } = await setup();
  await activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps);
  await assert.rejects(activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps), /ya está activada por/);
  await assert.rejects(activateCard('1111222233334444', { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps), /no está en el registro/);
  await assert.rejects(activateCard('123', { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps), /16 dígitos/);
  assert.equal(calls.create, 1);
});

test('activateCard: si Tiendanube falla, la tarjeta vuelve a disponible', async () => {
  const { db, deps } = await setup();
  deps.createCoupon = async () => { throw new Error('Tiendanube API error 500'); };
  await assert.rejects(activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps), /No se pudo crear el cupón/);
  assert.equal((await stored(db)).state, 'disponible');
});

test('activateCard: adopta un cupón previo igual, rechaza uno distinto', async () => {
  const { tn, deps, calls } = await setup();
  tn.set(N, { id: 9, code: N, type: 'absolute', value: '1000.00', valid: true, used: 0, max_uses: 1 });
  const card = await activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps);
  assert.equal(card.couponId, 9);
  assert.equal(calls.create, 0);
  tn.set(N2, { id: 10, code: N2, type: 'absolute', value: '5000.00', valid: true, used: 0, max_uses: 1 });
  await assert.rejects(activateCard(N2, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps), /no coincide/);
});

test('activateCard: el admin elige el local', async () => {
  const { deps } = await setup();
  const card = await activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001', localId: 'BL' }, admin, deps);
  assert.equal(card.activatedLocalId, 'BL');
});

test('redeemCard: canje en el local desactiva el cupón', async () => {
  const { tn, deps, calls } = await setup();
  await activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps);
  const card = await redeemCard(N, { usedRef: 'S0999' }, { ...caja, name: 'Caro', localId: 'BL' }, deps);
  assert.equal(card.state, 'usada');
  assert.equal(card.usedChannel, 'local');
  assert.equal(card.usedBy, 'Caro');
  assert.equal(card.usedLocalId, 'BL');
  assert.equal(card.usedRef, 'S0999');
  assert.deepEqual(calls.setValid, [[tn.get(N).id, false]]);
  await assert.rejects(redeemCard(N, { usedRef: 'S0999' }, caja, deps), /ya se usó en el local BL/);
});

test('redeemCard: si ya se usó en la web, la marca y rechaza', async () => {
  const { db, tn, deps, calls } = await setup();
  await activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps);
  tn.get(N).used = 1;
  await assert.rejects(redeemCard(N, { usedRef: 'S0999' }, caja, deps), /ya se usó en la tienda online/);
  const s = await stored(db);
  assert.equal(s.state, 'usada');
  assert.equal(s.usedChannel, 'web');
  assert.deepEqual(calls.setValid, []);
});

test('redeemCard: si no se puede desactivar el cupón, sigue activa', async () => {
  const { db, deps } = await setup();
  await activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps);
  deps.setCouponValid = async () => { throw new Error('timeout'); };
  await assert.rejects(redeemCard(N, { usedRef: 'S0999' }, caja, deps), /sigue activa/);
  assert.equal((await stored(db)).state, 'activa');
});

test('redeemCard: tarjeta sin activar', async () => {
  const { deps } = await setup();
  await assert.rejects(redeemCard(N, { usedRef: 'S0999' }, caja, deps), /todavía no fue activada/);
});

test('getCard y listCards se sincronizan con Tiendanube', async () => {
  const { tn, deps } = await setup();
  await activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps);
  await activateCard(N2, { amount: 2000, email: 'c@d.com', odooRef: 'S0001' }, caja, deps);
  assert.equal((await getCard(N, deps)).state, 'activa');
  tn.get(N).used = 1;
  const list = await listCards({}, deps);
  assert.deepEqual(list.counts, { activa: 1, usada: 1 });
  assert.deepEqual(list.amounts, { activa: 2000, usada: 1000 });
  assert.equal(list.cards.find((c) => c.number === N).usedChannel, 'web');
  assert.equal((await listCards({ q: 'c@d' }, deps)).cards.length, 1);
  assert.equal((await listCards({ state: 'usada' }, deps)).cards[0].number, N);
  assert.equal((await getCard(N, deps)).state, 'usada');
});

test('listCards: si Tiendanube falla devuelve la lista con aviso', async () => {
  const { deps } = await setup();
  await activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps);
  deps.findCouponsByQuery = async () => { throw new Error('caído'); };
  const list = await listCards({}, deps);
  assert.equal(list.cards.length, 1);
  assert.match(list.syncError, /caído/);
});

test('updateCard: corrige monto en Tiendanube y mail', async () => {
  const { tn, deps, calls } = await setup();
  await activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps);
  const card = await updateCard(N, { amount: 1500, email: 'x@y.com', odooRef: 'S0001' }, admin, deps);
  assert.equal(card.amount, 1500);
  assert.equal(card.sku, 'GFT002');
  assert.equal(card.email, 'x@y.com');
  assert.deepEqual(calls.update, [[tn.get(N).id, { value: '1500.00' }]]);
});

test('listGiftSkus: SKUs ordenados por monto', async () => {
  const skus = await listGiftSkus({ findGiftCardProducts: async () => PRODUCTS });
  assert.deepEqual(skus.map((x) => x.amount), [1000, 1500, 2000, 50000]);
  assert.equal(skus[0].sku, 'GFT001');
});

test('activateCard: guarda el SKU y rechaza montos sin SKU', async () => {
  const { db, deps, calls } = await setup();
  const card = await activateCard(N, { amount: 2000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps);
  assert.equal(card.sku, 'GFT003');
  await assert.rejects(activateCard(N2, { amount: 1234, email: 'a@b.com', odooRef: 'S0001' }, caja, deps), /No hay SKU de gift card en Odoo/);
  assert.equal((await stored(db, N2)).state, 'disponible');
  assert.equal(calls.create, 1);
});

test('activateCard: si Odoo no responde, activa igual sin SKU', async () => {
  const { deps } = await setup();
  deps.findGiftCardProducts = async () => { throw new Error('odoo caído'); };
  const card = await activateCard(N, { amount: 1234, email: 'a@b.com', odooRef: 'S0001' }, caja, deps);
  assert.equal(card.state, 'activa');
  assert.equal(card.sku, null);
});

test('activateCard: el número de venta de Odoo es obligatorio', async () => {
  const { db, deps, calls } = await setup();
  await assert.rejects(activateCard(N, { amount: 1000, email: 'a@b.com' }, caja, deps), /Falta el número de venta de Odoo/);
  await assert.rejects(activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: '  ' }, caja, deps), /Falta el número de venta de Odoo/);
  assert.equal((await stored(db)).state, 'disponible');
  assert.equal(calls.create, 0);
});

test('redeemCard: el número de venta de Odoo del canje es obligatorio', async () => {
  const { db, deps, calls } = await setup();
  await activateCard(N, { amount: 1000, email: 'a@b.com', odooRef: 'S0001' }, caja, deps);
  await assert.rejects(redeemCard(N, {}, caja, deps), /Falta el número de venta de Odoo del canje/);
  await assert.rejects(redeemCard(N, { usedRef: ' ' }, caja, deps), /Falta el número de venta de Odoo del canje/);
  assert.equal((await stored(db)).state, 'activa');
  assert.deepEqual(calls.setValid, []);
});
