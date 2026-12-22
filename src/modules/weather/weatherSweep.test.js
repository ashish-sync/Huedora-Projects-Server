import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, beforeEach, describe, it } from 'node:test';

process.env.WEATHER_API_KEY = 'test-key-123';
process.env.WEATHER_FORECAST_DAYS = '3';

const { configurePersistence } = await import('../../store/persistence.js');
const { CampOpsCamp } = await import('../campOps/campOps.model.js');
const { User } = await import('../users/user.model.js');
const { Notification } = await import('../notifications/notification.model.js');
const { WeatherForecast, getCachedForecast, resetWeatherCacheForTests, weatherCallStats } = await import('./weatherCache.js');
const { buildWeatherWatch, buildCampWeather } = await import('./campWeather.service.js');
const { runWeatherSweep } = await import('./weatherAlerts.js');
const { rawForecast, fakeFetch } = await import('./weatherTestFixtures.js');

// 08:30 IST on 24 Dec 2026: the forecast window is 24–26 Dec.
const NOW = new Date('2026-12-24T03:00:00Z');
const DATES = ['2026-12-24', '2026-12-25', '2026-12-26'];
const STORMY = rawForecast(DATES, (date, h) =>
  date === '2026-12-25' && h === 11
    ? { precip_mm: 12, chance_of_rain: 95, condition: { code: 1276, text: 'Heavy rain with thunder', icon: '' } }
    : {},
);

let owner;

async function makeCamp(over) {
  return CampOpsCamp.create({
    clientId: 'client-weather',
    clientName: 'Weather Test Pharma',
    campaignType: 'Screening',
    campaignName: 'BMD',
    startTime: '10:00',
    endTime: '13:00',
    city: 'Pune',
    state: 'Maharashtra',
    latitude: 18.5204,
    longitude: 73.8567,
    status: 'approved',
    createdById: owner._id,
    ...over,
  });
}

before(async () => {
  configurePersistence({ backend: 'file', dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-weather-')) });
  owner = await User.create({ fullName: 'Camp Owner', email: 'owner@weather.test', isActive: true });
  await makeCamp({ campId: 'CMP-W1', campDate: '2026-12-25' });
  await makeCamp({ campId: 'CMP-W2', campDate: '2026-12-24', latitude: 18.523, longitude: 73.861 });
  await makeCamp({ campId: 'CMP-W3', campDate: '2026-12-25', status: 'cancelled' });
  await makeCamp({ campId: 'CMP-W4', campDate: '2026-12-26', latitude: null, longitude: null, city: '', state: '' });
  await makeCamp({ campId: 'CMP-W5', campDate: '2026-12-29' });
});

beforeEach(async () => {
  resetWeatherCacheForTests();
  for (const row of await WeatherForecast.find({})) await WeatherForecast.deleteOne({ _id: row._id });
});

describe('forecast cache', () => {
  it('makes one WeatherAPI call for many requests at once, then answers from memory', async () => {
    const fetchImpl = fakeFetch(STORMY);
    const location = { key: 'geo_18.52_73.86', q: '18.52,73.86', label: 'Pune' };
    const rows = await Promise.all([1, 2, 3].map(() => getCachedForecast(location, { fetchImpl })));
    assert.equal(fetchImpl.calls.length, 1);
    assert.ok(rows.every((r) => r.forecast.days.length === 3));
    await getCachedForecast(location, { fetchImpl });
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(weatherCallStats().callsToday, 1);
  });

  it('reads the saved forecast after a restart instead of calling again', async () => {
    const location = { key: 'geo_18.52_73.86', q: '18.52,73.86', label: 'Pune' };
    await getCachedForecast(location, { fetchImpl: fakeFetch(STORMY) });
    resetWeatherCacheForTests();
    const fetchImpl = fakeFetch(STORMY);
    const row = await getCachedForecast(location, { fetchImpl });
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal(row.forecast.location.name, 'Pune');
  });

  it('remembers a location WeatherAPI cannot find, but never caches a bad key', async () => {
    const notFound = fakeFetch({ error: { code: 1006 } }, { status: 400 });
    const location = { key: 'place_nowhere_in', q: 'Nowhere, India', label: 'Nowhere' };
    const first = await getCachedForecast(location, { fetchImpl: notFound });
    assert.equal(first.errorCode, 'LOCATION_NOT_FOUND');
    await getCachedForecast(location, { fetchImpl: notFound });
    assert.equal(notFound.calls.length, 1);

    const badKey = fakeFetch({ error: { code: 2006 } }, { status: 401 });
    const other = { key: 'place_mumbai_maharashtra', q: 'Mumbai, Maharashtra, India', label: 'Mumbai' };
    await assert.rejects(() => getCachedForecast(other, { fetchImpl: badKey }), { code: 'KEY_INVALID' });
    await assert.rejects(() => getCachedForecast(other, { fetchImpl: badKey }), { code: 'KEY_INVALID' });
    assert.equal(badKey.calls.length, 2);
  });
});

describe('Weather Watch register', () => {
  it('lists upcoming active camps, worst risk first, with one call for nearby camps', async () => {
    const fetchImpl = fakeFetch(STORMY);
    const data = await buildWeatherWatch({}, { now: NOW, fetchImpl, dateTo: '2026-12-30' });
    const ids = data.rows.map((r) => r.campId);
    assert.deepEqual(ids.slice(0, 2), ['CMP-W1', 'CMP-W2']);
    assert.ok(!ids.includes('CMP-W3'), 'cancelled camps are left out');
    assert.equal(data.rows[0].weather.level, 'high');
    assert.equal(data.rows[1].weather.level, 'clear');
    assert.equal(data.rows.find((r) => r.campId === 'CMP-W4').weather.status, 'no_location');
    assert.equal(data.rows.find((r) => r.campId === 'CMP-W5').weather.status, 'beyond_horizon');
    assert.deepEqual(data.summary, { total: 4, high: 1, moderate: 0, low: 0, clear: 1, noForecast: 2 });
    assert.equal(fetchImpl.calls.length, 1);
  });

  it('filters by risk and search text', async () => {
    const fetchImpl = fakeFetch(STORMY);
    const attention = await buildWeatherWatch({}, { now: NOW, fetchImpl, risk: 'attention' });
    assert.deepEqual(attention.rows.map((r) => r.campId), ['CMP-W1']);
    const search = await buildWeatherWatch({}, { now: NOW, fetchImpl, q: 'cmp-w2' });
    assert.deepEqual(search.rows.map((r) => r.campId), ['CMP-W2']);
  });

  it('says forecasts are not set up when the key is wrong', async () => {
    const fetchImpl = fakeFetch({ error: { code: 2006 } }, { status: 401 });
    const data = await buildWeatherWatch({}, { now: NOW, fetchImpl });
    assert.match(data.setupError, /key/i);
    assert.equal(data.rows.find((r) => r.campId === 'CMP-W1').weather.status, 'unavailable');
  });

  it('gives one camp its hourly forecast for the slot', async () => {
    const camp = await CampOpsCamp.findOne({ campId: 'CMP-W1' });
    const data = await buildCampWeather({}, String(camp._id), { now: NOW, fetchImpl: fakeFetch(STORMY) });
    assert.equal(data.camp.weather.level, 'high');
    assert.deepEqual(data.camp.weather.hours.map((h) => h.hour), [9, 10, 11, 12]);
    assert.equal(data.camp.weather.day.date, '2026-12-25');
  });
});

describe('weather-risk sweep', () => {
  it('counts risks without alerting while alerts are switched off', async () => {
    const result = await runWeatherSweep({ now: NOW, fetchImpl: fakeFetch(STORMY), alertsEnabled: false });
    assert.equal(result.high, 1);
    assert.equal(result.alerted, 0);
    assert.equal(await Notification.countDocuments({ type: 'CAMP_WEATHER_RISK' }), 0);
  });

  it('alerts once per high-risk camp, falling back to whoever raised it', async () => {
    const first = await runWeatherSweep({ now: NOW, fetchImpl: fakeFetch(STORMY), alertsEnabled: true });
    assert.equal(first.alerted, 1);
    const rows = await Notification.find({ type: 'CAMP_WEATHER_RISK' });
    assert.equal(rows.length, 1);
    assert.equal(String(rows[0].userId), String(owner._id));
    assert.match(rows[0].title, /CMP-W1/);
    assert.match(rows[0].body, /Thunderstorm|Heavy rain/);

    const again = await runWeatherSweep({ now: NOW, fetchImpl: fakeFetch(STORMY), alertsEnabled: true });
    assert.equal(again.alerted, 0);
    assert.equal(await Notification.countDocuments({ type: 'CAMP_WEATHER_RISK' }), 1);
  });
});
