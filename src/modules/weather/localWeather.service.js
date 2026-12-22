/**
 * "Weather where I am" for the home page header.
 *
 * The browser sends its location (only after the person allows it). We round it to about
 * 1 km before it reaches WeatherAPI or the cache, never store it against the person, and
 * reuse the camp forecast cache. Current conditions are refreshed every 30 minutes.
 */

import { isWeatherConfigured, WeatherApiError } from './weatherApi.client.js';
import { getCachedForecast } from './weatherCache.js';
import { parseCoords } from './weatherLocation.js';
import { istTodayIso } from '../campOps/istTime.js';

export const LOCAL_MAX_AGE_MS = 30 * 60 * 1000;

/**
 * @param {{ lat: unknown, lng: unknown, fetchImpl?: typeof fetch, now?: Date }} input
 */
export async function buildLocalWeather({ lat, lng, fetchImpl, now = new Date() } = {}) {
  if (!isWeatherConfigured()) return { configured: false };
  const coords = parseCoords(lat, lng);
  if (!coords) return { configured: true, error: 'Location not available' };

  const la = coords.latitude.toFixed(2);
  const lo = coords.longitude.toFixed(2);
  const location = { key: `geo_${la}_${lo}`, q: `${la},${lo}`, label: '' };

  let row;
  try {
    row = await getCachedForecast(location, { fetchImpl, maxAgeMs: LOCAL_MAX_AGE_MS, now: now.getTime() });
  } catch (err) {
    if (err instanceof WeatherApiError) return { configured: true, error: err.message };
    throw err;
  }
  const forecast = row?.forecast;
  if (!forecast) return { configured: true, error: row?.errorMessage || 'Weather is not available right now' };

  const todayIso = istTodayIso(now);
  const today = (forecast.days || []).find((d) => d.date === todayIso) || forecast.days?.[0] || null;
  return {
    configured: true,
    place: { name: forecast.location?.name || '', region: forecast.location?.region || '' },
    current: forecast.current || null,
    today: today
      ? {
          minTempC: today.minTempC,
          maxTempC: today.maxTempC,
          chanceOfRain: today.chanceOfRain,
          condition: today.condition,
        }
      : null,
    fetchedAt: row.fetchedAt,
  };
}
