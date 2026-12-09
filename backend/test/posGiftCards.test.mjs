// test/posGiftCards.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeGiftCode, isGiftCode, giftCouponError, giftAmountOf, pickGiftProduct,
  giftTotal, assignGiftsToGroups, giftOdooLine,
} from '../posGiftCards.mjs';

test('normaliza código con espacios y minúsculas', () => {
  assert.equal(normalizeGiftCode(' gf7d f5d4 3414 '), 'GF7DF5D43414');
  assert.equal(normalizeGiftCode('gf7d-f5d4-3414'), 'GF7DF5D43414');
  assert.equal(isGiftCode('GF7DF5D43414'), true);
  assert.equal(isGiftCode('GF129BB2E0'), true); // gifts viejas: GF + 8
  assert.equal(isGiftCode('GF129BB2E'), false);
  assert.equal(isGiftCode('GF129BB2E0A'), false);
  assert.equal(isGiftCode('VERANO10'), false);
});
test('giftCouponError', () => {
  const ok = { code: 'GFED1B5F91C0', type: 'absolute', value: '250000.00', valid: true, used: 0, max_uses: 1, start_date: null, end_date: null };
  assert.equal(giftCouponError(ok, '2026-12-09'), null);
  assert.equal(giftCouponError(null, '2026-12-09'), 'No existe una gift card con ese código');
  assert.equal(giftCouponError({ ...ok, type: 'percentage' }, '2026-12-09'), 'No es una gift card');
  assert.equal(giftCouponError({ ...ok, valid: false }, '2026-12-09'), 'Esta gift card ya fue usada o está desactivada');
  assert.equal(giftCouponError({ ...ok, used: 1 }, '2026-12-09'), 'Esta gift card ya fue usada o está desactivada');
  assert.equal(giftCouponError({ ...ok, used: '1', max_uses: '1' }, '2026-12-09'), 'Esta gift card ya fue usada o está desactivada');
  assert.equal(giftCouponError({ ...ok, used: 5, max_uses: null }, '2026-12-09'), null);
  assert.equal(giftCouponError({ ...ok, end_date: '2026-12-08' }, '2026-12-09'), 'Esta gift card está vencida');
  assert.equal(giftCouponError({ ...ok, start_date: '2026-12-10' }, '2026-12-09'), 'Esta gift card todavía no está vigente');
  assert.equal(giftCouponError({ ...ok, start_date: '2026-12-09', end_date: '2026-12-09' }, '2026-12-09'), null);
  assert.equal(giftAmountOf(ok), 250000);
});
test('pickGiftProduct por valor de la gift', () => {
  const ps = [{ id: 7, default_code: 'GFT014AN', lst_price: 250000 }, { id: 8, default_code: 'GFT008AR', lst_price: 100000 }];
  assert.deepEqual(pickGiftProduct(ps, 250000), { productId: 7, sku: 'GFT014AN' });
  assert.deepEqual(pickGiftProduct(ps, 100000), { productId: 8, sku: 'GFT008AR' });
  assert.equal(pickGiftProduct(ps, 121000), null);
  assert.equal(pickGiftProduct(ps, 123456), null);
  assert.equal(pickGiftProduct([{ id: 9, default_code: 'XYZ', lst_price: 250000 }], 250000), null);
});
test('giftTotal suma montos', () => {
  assert.equal(giftTotal([{ amount: 100.5 }, { amount: 200.25 }]), 300.75);
  assert.equal(giftTotal([]), 0);
});
test('assignGiftsToGroups: cada gift entera al pedido con más lugar', () => {
  const m = assignGiftsToGroups([{ group: 'local', amount: 20000 }, { group: 'rolon', amount: 200000 }], [{ code: 'GFA', amount: 100000 }]);
  assert.deepEqual(m.get('rolon'), ['GFA']);
  assert.deepEqual(m.get('local') ?? [], []);
  assert.throws(() => assignGiftsToGroups([{ group: 'local', amount: 60000 }, { group: 'rolon', amount: 60000 }], [{ code: 'GFA', amount: 100000 }]), /no entra en ningún pedido/);
});
test('giftOdooLine', () => {
  assert.deepEqual(giftOdooLine({ code: 'GFED1B5F91C0', amount: 250000, productId: 7 }),
    { productId: 7, qty: -1, unitPrice: 206611.57, discountPct: 0, name: 'GIFT CARD GFED1B5F91C0' });
});
