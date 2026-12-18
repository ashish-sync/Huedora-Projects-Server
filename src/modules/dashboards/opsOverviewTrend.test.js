import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCampTrend, previousPeriod } from './opsOverviewTrend.js';

const sum = (trend, key) => trend.points.reduce((total, point) => total + point[key], 0);

test('previousPeriod is the equal-length window right before From', () => {
  assert.deepEqual(previousPeriod('2026-12-01', '2026-12-18'), { from: '2026-11-13', to: '2026-11-30', days: 18 });
  assert.deepEqual(previousPeriod('2026-03-01', '2026-03-01'), { from: '2026-02-28', to: '2026-02-28', days: 1 });
  assert.equal(previousPeriod('', '2026-12-18'), null);
  assert.equal(previousPeriod('2026-12-18', '2026-12-01'), null);
});

test('short ranges are daily with empty days kept', () => {
  const trend = buildCampTrend(
    [
      { date: '2026-12-01', cancelled: false },
      { date: '2026-12-01', cancelled: true },
      { date: '2026-12-03T00:00:00.000Z', cancelled: false },
      { date: 'not a date', cancelled: false },
    ],
    { fromIso: '2026-12-01', toIso: '2026-12-04' },
  );
  assert.equal(trend.unit, 'day');
  assert.deepEqual(trend.points.map((p) => [p.active, p.cancelled]), [[1, 1], [0, 0], [1, 0], [0, 0]]);
});

test('longer ranges roll up to weeks, then months, without losing camps', () => {
  const entries = ['2026-01-01', '2026-01-08', '2026-02-28', '2026-03-31'].map((date) => ({ date, cancelled: false }));
  const weekly = buildCampTrend(entries, { fromIso: '2026-01-01', toIso: '2026-03-31' });
  assert.equal(weekly.unit, 'week');
  assert.equal(sum(weekly, 'active'), 4);
  assert.equal(weekly.points.at(-1).to, '2026-03-31');

  const monthly = buildCampTrend(entries, { fromIso: '2026-01-15', toIso: '2026-12-31' });
  assert.equal(monthly.unit, 'month');
  assert.equal(monthly.points.length, 12);
  assert.equal(monthly.points[0].from, '2026-01-15');
  assert.equal(sum(monthly, 'active'), 2);
});

test('all time uses the camp dates and keeps the latest 24 months', () => {
  const trend = buildCampTrend([
    { date: '2019-05-05', cancelled: false },
    { date: '2026-12-10', cancelled: false },
  ]);
  assert.equal(trend.points.length, 24);
  assert.equal(trend.truncated, true);
  assert.equal(sum(trend, 'active'), 1);
  assert.deepEqual(buildCampTrend([]).points, []);
});
