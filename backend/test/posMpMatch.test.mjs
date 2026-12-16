import test from 'node:test';
import assert from 'node:assert/strict';
import { docMatches, matchPosnet, matchTransfer, businessDeadline, MATCH_WINDOW } from '../posMpMatch.mjs';

const T0 = new Date('2026-12-15T15:00:00.000Z');
const min = (m) => new Date(T0.getTime() + m * 60000).toISOString();
const pay = (o) => ({ id: 'p', amount: 1000, status: 'approved', createdAt: min(0), kind: 'posnet', storeId: 'S1', payerDoc: null, ...o });
const posnet = { amount: 1000, operationNumber: '', storeId: 'S1', confirmedAt: T0 };
const transfer = { amount: 1000, customerDoc: '20123456786', operationNumber: '', soldAt: T0 };
const tp = (o) => pay({ kind: 'transfer', storeId: null, ...o });

test('docMatches: CUIT igual; DNI dentro del CUIL; DNI distinto; payer null → false', () => {
  assert.equal(docMatches('20-12345678-6', '20123456786'), true);
  assert.equal(docMatches('12345678', '20123456786'), true);
  assert.equal(docMatches('12345679', '20123456786'), false);
  assert.equal(docMatches('12345678', null), false);
});

test('matchPosnet: n° de operación de un pago del store y monto → verificado con ese id', () => {
  const r = matchPosnet({ ...posnet, operationNumber: '77' }, [pay({ id: '5' }), pay({ id: '77' })], new Set());
  assert.deepEqual(r, { status: 'verificado', paymentId: '77' });
});

test('matchPosnet: n° que no existe o de otro store → cae a candidatos; uno solo → verificado; dos → dudoso con los dos; ninguno → pendiente', () => {
  const op = { ...posnet, operationNumber: '99' };
  assert.deepEqual(matchPosnet(op, [pay({ id: '1' })], new Set()), { status: 'verificado', paymentId: '1' });
  assert.deepEqual(matchPosnet(op, [pay({ id: '99', storeId: 'S2' }), pay({ id: '1' })], new Set()), { status: 'verificado', paymentId: '1' });
  assert.deepEqual(matchPosnet(op, [pay({ id: '1' }), pay({ id: '2' })], new Set()), { status: 'dudoso', candidates: ['1', '2'] });
  assert.deepEqual(matchPosnet(op, [], new Set()), { status: 'pendiente' });
});

test('matchPosnet: fuera de ±60 min no es candidato; pagos usados no son candidatos', () => {
  assert.equal(MATCH_WINDOW.posnetMinutes, 60);
  assert.deepEqual(matchPosnet(posnet, [pay({ id: '1', createdAt: min(61) })], new Set()), { status: 'pendiente' });
  assert.deepEqual(matchPosnet(posnet, [pay({ id: '2', createdAt: min(-60) })], new Set()), { status: 'verificado', paymentId: '2' });
  assert.deepEqual(matchPosnet(posnet, [pay({ id: '3' })], new Set(['3'])), { status: 'pendiente' });
});

test('matchTransfer: uno por CUIT y monto → verificado', () => {
  const r = matchTransfer(transfer, [tp({ id: 't1', payerDoc: '20123456786' }), tp({ id: 't2', payerDoc: '27999999990' })], new Set());
  assert.deepEqual(r, { status: 'verificado', paymentId: 't1' });
});

test('matchTransfer: dos por CUIT y monto → dudoso', () => {
  const r = matchTransfer(transfer, [tp({ id: 't1', payerDoc: '20123456786' }), tp({ id: 't2', payerDoc: '20123456786' })], new Set());
  assert.deepEqual(r, { status: 'dudoso', candidates: ['t1', 't2'] });
});

test('matchTransfer: ninguno por CUIT pero uno solo con el monto de otro pagador o sin pagador → verificado (otherPayer); dos así → pendiente', () => {
  assert.deepEqual(matchTransfer(transfer, [tp({ id: 't1', payerDoc: '27999999990' })], new Set()), { status: 'verificado', paymentId: 't1', otherPayer: true });
  assert.deepEqual(matchTransfer(transfer, [tp({ id: 't1' })], new Set()), { status: 'verificado', paymentId: 't1', otherPayer: true });
  assert.deepEqual(matchTransfer(transfer, [tp({ id: 't1' }), tp({ id: 't2', payerDoc: '27999999990' })], new Set()), { status: 'pendiente' });
});

test('matchTransfer: n° de operación = id de una transferencia aprobada con ese monto → verificado aunque el CUIT no coincida', () => {
  const r = matchTransfer({ ...transfer, operationNumber: 't9' }, [tp({ id: 't9', payerDoc: '27999999990' }), tp({ id: 't1', payerDoc: '20123456786' })], new Set());
  assert.deepEqual(r, { status: 'verificado', paymentId: 't9' });
});

test('matchTransfer: monto distinto en $0,01 no es candidato', () => {
  assert.deepEqual(matchTransfer(transfer, [tp({ id: 't1', amount: 1000.01, payerDoc: '20123456786' })], new Set()), { status: 'pendiente' });
  assert.deepEqual(matchTransfer(transfer, [tp({ id: 't1', amount: 999.99, payerDoc: '20123456786' })], new Set()), { status: 'pendiente' });
});

test('businessDeadline: viernes 18:00 + 3 → miércoles 18:00; sábado + 3 → miércoles; domingo + 3 → miércoles (hora de Argentina, sin depender de TZ)', () => {
  const iso = (s) => businessDeadline(new Date(s)).toISOString();
  assert.equal(iso('2026-12-18T21:00:00Z'), '2026-12-23T21:00:00.000Z'); // vie 18:00 ART -> mié 18:00 ART
  assert.equal(iso('2026-12-19T00:30:00Z'), '2026-12-24T00:30:00.000Z'); // vie 21:30 ART -> mié 21:30 ART
  assert.equal(iso('2026-12-19T13:00:00Z'), '2026-12-23T13:00:00.000Z'); // sáb 10:00 ART -> mié 10:00 ART
  assert.equal(iso('2026-12-21T01:00:00Z'), '2026-12-24T01:00:00.000Z'); // dom 22:00 ART -> mié 22:00 ART
});

test('matchPosnet / matchTransfer: pagos sin fecha o con monto nulo, cero o negativo no son candidatos', () => {
  const bad = [pay({ id: 'a', createdAt: null }), pay({ id: 'b', amount: null }), pay({ id: 'c', amount: 0 }), pay({ id: 'd', amount: -1000 })];
  assert.deepEqual(matchPosnet({ ...posnet, operationNumber: 'a' }, bad, new Set()), { status: 'pendiente' });
  assert.deepEqual(matchPosnet({ ...posnet, amount: 0 }, bad, new Set()), { status: 'pendiente' });
  const badT = bad.map((p) => ({ ...p, kind: 'transfer', storeId: null, payerDoc: '20123456786' }));
  assert.deepEqual(matchTransfer(transfer, badT, new Set()), { status: 'pendiente' });
  assert.deepEqual(matchTransfer({ ...transfer, amount: 0 }, badT, new Set()), { status: 'pendiente' });
});
