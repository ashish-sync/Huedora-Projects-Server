import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, describe, it } from 'node:test';

process.env.WEATHER_API_KEY = 'test-key-123';

const { configurePersistence } = await import('../../store/persistence.js');
const { resetWeatherCacheForTests } = await import('./weatherCache.js');
const { buildLocalWeather } = await import('./localWeather.service.js');
const { rawForecast, fakeFetch } = await import('./weatherTestFixtures.js');

const NOW = new Date('2026-12-24T05:00:00Z');
const BODY = rawForecast(['2026-12-24', '2026-12-25']);

before(() => {
  configurePersistence({ backend: 'file', dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-weather-local-')) });
});

describe('weather where I am', () => {
  it('returns current conditions and today, asking WeatherAPI for a rounded location', async () => {
    resetWeatherCacheForTests();
    const fetchImpl = fakeFetch(BODY);
    const data = await buildLocalWeather({ lat: '18.520431', lng: '73.856743', fetchImpl, now: NOW });
    assert.equal(data.place.name, 'Pune');
    assert.equal(data.current.tempC, 24.3);
    assert.equal(data.current.condition.text, 'Partly cloudy');
    assert.equal(data.today.maxTempC, 31);
    assert.equal(new URL(fetchImpl.calls[0]).searchParams.get('q'), '18.52,73.86');
  });

  it('reuses the forecast for 30 minutes, then refreshes it', async () => {
    resetWeatherCacheForTests();
    const fetchImpl = fakeFetch(BODY);
    await buildLocalWeather({ lat: 19.07, lng: 72.88, fetchImpl, now: NOW });
    await buildLocalWeather({ lat: 19.07, lng: 72.88, fetchImpl, now: new Date(NOW.getTime() + 20 * 60 * 1000) });
    assert.equal(fetchImpl.calls.length, 1);
    await buildLocalWeather({ lat: 19.07, lng: 72.88, fetchImpl, now: new Date(NOW.getTime() + 40 * 60 * 1000) });
    assert.equal(fetchImpl.calls.length, 2);
  });

  it('says so when the location is missing or the key is wrong', async () => {
    resetWeatherCacheForTests();
    assert.equal((await buildLocalWeather({ lat: '', lng: '' })).error, 'Location not available');
    const data = await buildLocalWeather({ lat: 28.61, lng: 77.21, fetchImpl: fakeFetch({ error: { code: 2006 } }, { status: 401 }), now: NOW });
    assert.match(data.error, /key/i);
  });
});
