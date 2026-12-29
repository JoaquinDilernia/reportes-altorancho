import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { buildConsumos, getConsumos, prevMonth } from '../consumos.mjs';
import { app } from '../index.mjs';

const src = (id, docs, o = {}) => ({ id, label: id, updatedAt: '2026-12-03T11:00:00.000Z', docs, prevDocs: [], ...o });
const d = (date, spend) => ({ date, spend });

test('día por día con total y acumulado; hoy queda marcado como parcial y fuera del promedio', () => {
  const r = buildConsumos({ month: '2026-12', today: '2026-12-03', sources: [
    src('meta', [d('2026-12-01', 100), d('2026-12-02', 200), d('2026-12-03', 50)]),
    src('google', [d('2026-12-01', 10), d('2026-12-02', 20), d('2026-12-03', 5)]),
  ] });
  assert.deepEqual(r.days.map((x) => [x.total, x.accumulated, x.partial]), [[110, 110, false], [220, 330, false], [55, 385, true]]);
  assert.equal(r.total, 385);
  assert.equal(r.dailyAverage, 165);
  assert.deepEqual(r.platforms.map((p) => p.total), [350, 35]);
});

test('un día sin gasto es 0; un día que todavía no se leyó es null, no 0', () => {
  const r = buildConsumos({ month: '2026-12', today: '2026-12-03', sources: [
    src('meta', [d('2026-12-01', 100)], { updatedAt: '2026-12-02T15:00:00.000Z' }),
    src('google', [d('2026-12-03', 7)]),
  ] });
  assert.deepEqual(r.days.map((x) => x.spend.meta), [100, 0, null]);
  assert.equal(r.days[2].total, 7);
  assert.equal(r.days[2].incomplete, true);
});

test('la fecha de lectura es la argentina: 01:00 UTC todavía es el día anterior', () => {
  const r = buildConsumos({ month: '2026-12', today: '2026-12-03', sources: [src('meta', [], { updatedAt: '2026-12-03T01:00:00.000Z' })] });
  assert.deepEqual(r.days.map((x) => x.spend.meta), [0, 0, null]);
});

test('compara contra los mismos días del mes anterior, y el mes entero si ya cerró', () => {
  const prevDocs = [d('2026-11-01', 5), d('2026-11-03', 5), d('2026-11-04', 1000)];
  assert.equal(buildConsumos({ month: '2026-12', today: '2026-12-03', sources: [src('meta', [], { prevDocs })] }).prevTotal, 10);
  const closed = buildConsumos({ month: '2026-12', today: '2027-01-05', sources: [src('meta', [], { prevDocs, updatedAt: '2027-01-05T12:00:00Z' })] });
  assert.equal(closed.prevTotal, 1010);
  assert.equal(closed.days.length, 31);
  const march = buildConsumos({ month: '2027-03', today: '2027-03-31', sources: [src('meta', [])] });
  assert.equal(march.prevRange.end, '2027-02-28');
  assert.equal(prevMonth('2027-01'), '2026-12');
});

test('rechaza meses inválidos o futuros y la ruta pide sesión', async () => {
  for (const month of ['x', '2026-13', '2027-01', '2020-01']) {
    await assert.rejects(getConsumos({ month, today: '2026-12-03' }), (e) => e.status === 400);
  }
  assert.equal((await request(app).get('/api/consumos')).status, 401);
});

test('antes del primer día guardado no se inventa $0 ni se compara contra un mes incompleto', () => {
  const r = buildConsumos({ month: '2026-12', today: '2026-12-03', sources: [
    src('meta', [d('2026-12-01', 100)], { prevDocs: [d('2026-11-01', 50)] }),
    src('pinterest', [d('2026-12-02', 9)], { since: '2026-12-02', prevDocs: [] }),
  ] });
  assert.deepEqual(r.days.map((x) => x.spend.pinterest), [null, 9, 0]);
  assert.deepEqual(r.platforms.map((p) => p.prevTotal), [50, null]);
  assert.equal(r.prevTotal, null);
});
