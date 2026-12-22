import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.WEATHER_API_KEY = 'test-key-123';

const { fetchForecast, trimForecastResponse, describeWeatherApiError, WeatherApiError } = await import('./weatherApi.client.js');
const { resolveCampWeatherLocation } = await import('./weatherLocation.js');
const { rawForecast, fakeFetch } = await import('./weatherTestFixtures.js');

describe('WeatherAPI client', () => {
  it('keeps only daytime hours and the fields the risk rules use', () => {
    const trimmed = trimForecastResponse(rawForecast(['2026-12-24']));
    assert.equal(trimmed.location.name, 'Pune');
    assert.equal(trimmed.days.length, 1);
    const hours = trimmed.days[0].hours;
    assert.equal(hours[0].hour, 5);
    assert.equal(hours.at(-1).hour, 21);
    assert.deepEqual(Object.keys(hours[0]).sort(), [
      'aqi', 'chanceOfRain', 'condition', 'feelsLikeC', 'gustKph', 'heatIndexC', 'hour', 'humidity',
      'precipMm', 'tempC', 'time', 'uv', 'visKm', 'windKph',
    ]);
  });

  it('asks for forecast days, air quality and alerts, and returns the trimmed forecast', async () => {
    const fetchImpl = fakeFetch(rawForecast(['2026-12-24', '2026-12-25']));
    const result = await fetchForecast('18.52,73.86', { days: 2, fetchImpl });
    assert.equal(result.days.length, 2);
    const url = new URL(fetchImpl.calls[0]);
    assert.equal(url.origin + url.pathname, 'https://api.weatherapi.com/v1/forecast.json');
    assert.equal(url.searchParams.get('q'), '18.52,73.86');
    assert.equal(url.searchParams.get('days'), '2');
    assert.equal(url.searchParams.get('aqi'), 'yes');
    assert.equal(url.searchParams.get('alerts'), 'yes');
  });

  it('turns WeatherAPI errors into plain messages without the key', async () => {
    const fetchImpl = fakeFetch({ error: { code: 2006, message: 'API key provided is invalid' } }, { status: 401 });
    await assert.rejects(
      () => fetchForecast('Pune', { fetchImpl }),
      (err) => err instanceof WeatherApiError && err.code === 'KEY_INVALID' && !err.message.includes('test-key-123'),
    );
    assert.equal(describeWeatherApiError(400, { error: { code: 1006 } }).code, 'LOCATION_NOT_FOUND');
    assert.equal(describeWeatherApiError(403, { error: { code: 2007 } }).code, 'QUOTA_EXCEEDED');
    assert.equal(describeWeatherApiError(503, {}).retryable, true);
  });

  it('reports an unreachable service as retryable', async () => {
    const fetchImpl = async () => {
      throw Object.assign(new Error('socket hang up'), { name: 'FetchError' });
    };
    await assert.rejects(() => fetchForecast('Pune', { fetchImpl }), (err) => err.code === 'UPSTREAM_UNAVAILABLE' && err.retryable);
  });
});

describe('camp weather location', () => {
  it('prefers the map pin, rounded so nearby camps share a forecast', () => {
    const a = resolveCampWeatherLocation({ latitude: '18.5204', longitude: '73.8567', city: 'Pune', state: 'Maharashtra' });
    const b = resolveCampWeatherLocation({ latitude: 18.5231, longitude: 73.8612 });
    assert.equal(a.q, '18.52,73.86');
    assert.equal(a.source, 'map');
    assert.equal(a.label, 'Pune, Maharashtra');
    assert.equal(a.key, b.key);
  });

  it('falls back to city and state, then to nothing', () => {
    const loc = resolveCampWeatherLocation({ city: 'Navi Mumbai', state: 'Maharashtra', latitude: '0', longitude: '0' });
    assert.equal(loc.q, 'Navi Mumbai, Maharashtra, India');
    assert.equal(loc.key, 'place_navi-mumbai_maharashtra');
    assert.equal(resolveCampWeatherLocation({ pincode: '411001' }), null);
  });
});
