/** Zen's weather warnings: read from saved forecasts, only the days and hours camps need, on both stores. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { bothBackends, stopBackends, freshStore } from '../whatsapp/testing/harness.js';
import { getPersistenceMode } from '../../store/persistence.js';
import { savedCampWeather } from './campWeather.service.js';
import { readSavedForecasts, WeatherForecast } from './weatherCache.js';

const NOW = new Date('2026-12-24T10:45:00+05:30');
const KEY = 'geo_18.52_73.85';
const hours = (rain) => Array.from({ length: 24 }, (_, hour) => ({ hour, time: `2026-12-25 ${String(hour).padStart(2, '0')}:00`, tempC: 25, precipMm: rain(hour) ? 9 : 0, chanceOfRain: rain(hour) ? 95 : 5, condition: { code: 1000, text: 'x' } }));
const camp = (over) => ({ campDate: '2026-12-25', startTime: '10:00', endTime: '12:00', latitude: 18.52, longitude: 73.85, ...over });

test.after(stopBackends);

test('saved weather', (t) => bothBackends(t, 'warns only for rain in the camp’s own hours, and only from a recent forecast', async (backend) => {
  await freshStore(backend);
  assert.equal(getPersistenceMode(), backend);
  const days = [{ date: '2026-12-24', hours: hours(() => false) }, { date: '2026-12-25', totalPrecipMm: 20, hours: hours((h) => h >= 17) }, { date: '2026-12-26', hours: hours(() => true) }];
  const save = (_id, fetchedAt) => WeatherForecast.create({ _id, fetchedAt, expiresAt: fetchedAt, forecast: { days, alerts: [] } });
  await save(KEY, '2026-12-24T04:00:00.000Z');
  await save('geo_19.00_73.00', '2026-12-22T04:00:00.000Z');

  const evening = camp({ startTime: '18:00', endTime: '20:00' });
  const old = camp({ latitude: 19, longitude: 73, startTime: '18:00', endTime: '20:00' });
  const weatherFor = await savedCampWeather([camp(), evening, old, camp({ campDate: '2026-12-20' })], NOW);
  assert.equal(weatherFor(camp()), null, 'dry during the morning camp');
  assert.equal(weatherFor(evening).high, true);
  assert.equal(weatherFor(old), null, 'a two-day-old forecast is not used');
  assert.equal((await savedCampWeather([], NOW))(camp()), null);

  if (backend === 'mongo') {
    const read = (await readSavedForecasts([KEY], { dates: ['2026-12-25'], fromHour: 9, toHour: 11 }, NOW.getTime())).get(KEY);
    assert.deepEqual(read.days.map((d) => [d.date, d.totalPrecipMm, d.hours.length]), [['2026-12-25', 20, 3]]);
  }
}));
