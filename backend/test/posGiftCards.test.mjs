// test/posGiftCards.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeGiftCode, isGiftCode, giftCouponError, giftAmountOf, giftTotal, giftNoteFor,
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
test('giftTotal suma montos', () => {
  assert.equal(giftTotal([{ amount: 100.5 }, { amount: 200.25 }]), 300.75);
  assert.equal(giftTotal([]), 0);
});
test('giftNoteFor: códigos y montos para la nota del pedido', () => {
  assert.equal(giftNoteFor([]), null);
  assert.equal(giftNoteFor([{ code: 'GF1234567890', amount: 50000 }, { code: 'GF129BB2E0', amount: 100000 }]), 'Gift card: GF1234567890 ($ 50.000), GF129BB2E0 ($ 100.000)');
});
