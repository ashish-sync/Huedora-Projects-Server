/**
 * WeatherAPI.com forecast client (server-only key).
 *
 * One call per location returns every forecast day, hourly detail, air quality and
 * official weather alerts. We keep only the fields the camp risk rules use, so a cached
 * forecast is a few KB instead of ~100 KB.
 */

import { env } from '../../config/env.js';

const FORECAST_URL = 'https://api.weatherapi.com/v1/forecast.json';
const REQUEST_TIMEOUT_MS = 8000;
/** Camps run in daytime; hours outside this window are dropped from the cache. */
const KEEP_HOUR_FROM = 5;
const KEEP_HOUR_TO = 21;

export class WeatherApiError extends Error {
  /**
   * @param {string} message plain-language reason (safe to show staff)
   * @param {{ code?: string, status?: number, retryable?: boolean }} [info]
   */
  constructor(message, { code = 'WEATHER_ERROR', status = 0, retryable = false } = {}) {
    super(message);
    this.name = 'WeatherApiError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

export function isWeatherConfigured() {
  return Boolean(env.weatherApiKey);
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round1(value) {
  const n = num(value);
  return n == null ? null : Math.round(n * 10) / 10;
}

function condition(raw = {}) {
  const icon = String(raw?.icon || '');
  return {
    code: num(raw?.code),
    text: String(raw?.text || '').trim(),
    // WeatherAPI icons are protocol-relative (//cdn.weatherapi.com/...).
    icon: icon.startsWith('//') ? `https:${icon}` : icon,
  };
}

function epaIndex(airQuality) {
  const n = num(airQuality?.['us-epa-index']);
  return n == null ? null : n;
}

function trimHour(raw = {}) {
  const time = String(raw.time || '');
  return {
    time,
    hour: Number(time.slice(11, 13)),
    tempC: round1(raw.temp_c),
    feelsLikeC: round1(raw.feelslike_c),
    heatIndexC: round1(raw.heatindex_c),
    chanceOfRain: num(raw.chance_of_rain) ?? 0,
    precipMm: round1(raw.precip_mm) ?? 0,
    windKph: round1(raw.wind_kph) ?? 0,
    gustKph: round1(raw.gust_kph) ?? 0,
    visKm: round1(raw.vis_km),
    humidity: num(raw.humidity),
    uv: round1(raw.uv),
    aqi: epaIndex(raw.air_quality),
    condition: condition(raw.condition),
  };
}

function trimDay(raw = {}) {
  const day = raw.day || {};
  const hours = Array.isArray(raw.hour) ? raw.hour : [];
  return {
    date: String(raw.date || ''),
    minTempC: round1(day.mintemp_c),
    maxTempC: round1(day.maxtemp_c),
    chanceOfRain: num(day.daily_chance_of_rain) ?? 0,
    totalPrecipMm: round1(day.totalprecip_mm) ?? 0,
    maxWindKph: round1(day.maxwind_kph) ?? 0,
    avgVisKm: round1(day.avgvis_km),
    uv: round1(day.uv),
    aqi: epaIndex(day.air_quality),
    condition: condition(day.condition),
    hours: hours
      .map(trimHour)
      .filter((h) => Number.isFinite(h.hour) && h.hour >= KEEP_HOUR_FROM && h.hour <= KEEP_HOUR_TO),
  };
}

function trimCurrent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    tempC: round1(raw.temp_c),
    feelsLikeC: round1(raw.feelslike_c),
    humidity: num(raw.humidity),
    windKph: round1(raw.wind_kph),
    aqi: epaIndex(raw.air_quality),
    isDay: raw.is_day === 1,
    lastUpdated: String(raw.last_updated || ''),
    condition: condition(raw.condition),
  };
}

function trimAlert(raw = {}) {
  return {
    headline: String(raw.headline || raw.event || '').trim().slice(0, 240),
    event: String(raw.event || '').trim().slice(0, 120),
    severity: String(raw.severity || '').trim(),
    urgency: String(raw.urgency || '').trim(),
    effective: String(raw.effective || ''),
    expires: String(raw.expires || ''),
    instruction: String(raw.instruction || '').trim().slice(0, 500),
  };
}

/** Reduce a WeatherAPI forecast response to the fields the camp risk rules use. */
export function trimForecastResponse(body = {}) {
  const loc = body.location || {};
  const days = Array.isArray(body.forecast?.forecastday) ? body.forecast.forecastday : [];
  const alerts = Array.isArray(body.alerts?.alert) ? body.alerts.alert : [];
  return {
    location: {
      name: String(loc.name || '').trim(),
      region: String(loc.region || '').trim(),
      country: String(loc.country || '').trim(),
      lat: num(loc.lat),
      lon: num(loc.lon),
      tzId: String(loc.tz_id || '').trim(),
    },
    current: trimCurrent(body.current),
    days: days.map(trimDay).filter((d) => d.date),
    alerts: alerts.map(trimAlert).filter((a) => a.headline).slice(0, 10),
  };
}

/** Map a WeatherAPI error to a plain-language message. Never includes the key. */
export function describeWeatherApiError(status, body = {}) {
  const code = Number(body?.error?.code);
  if (code === 1006) {
    return new WeatherApiError('WeatherAPI could not find this location', { code: 'LOCATION_NOT_FOUND', status });
  }
  if (code === 2006 || code === 1002 || status === 401) {
    return new WeatherApiError('The WeatherAPI key is missing or not valid', { code: 'KEY_INVALID', status });
  }
  if (code === 2007) {
    return new WeatherApiError('The WeatherAPI monthly call limit has been reached', { code: 'QUOTA_EXCEEDED', status });
  }
  if (code === 2008 || code === 2009) {
    return new WeatherApiError('The WeatherAPI key is disabled or its plan does not allow this', {
      code: 'KEY_DISABLED',
      status,
    });
  }
  if (status >= 500 || status === 429) {
    return new WeatherApiError('WeatherAPI is not responding right now', { code: 'UPSTREAM_UNAVAILABLE', status, retryable: true });
  }
  return new WeatherApiError('WeatherAPI could not return a forecast', { code: 'WEATHER_ERROR', status });
}

/**
 * Fetch a trimmed forecast for a WeatherAPI `q` value ("lat,lng", a PIN, or "City, State, India").
 * @param {string} q
 * @param {{ days?: number, fetchImpl?: typeof fetch }} [opts]
 */
export async function fetchForecast(q, { days = env.weatherForecastDays, fetchImpl = globalThis.fetch } = {}) {
  if (!isWeatherConfigured()) {
    throw new WeatherApiError('Weather forecasts are not set up: add WEATHER_API_KEY on the server', {
      code: 'NOT_CONFIGURED',
    });
  }
  const query = String(q || '').trim();
  if (!query) throw new WeatherApiError('This camp has no location to forecast', { code: 'NO_LOCATION' });

  const params = new URLSearchParams({
    key: env.weatherApiKey,
    q: query,
    days: String(Math.min(14, Math.max(1, Number(days) || 3))),
    aqi: 'yes',
    alerts: 'yes',
  });

  let res;
  try {
    res = await fetchImpl(`${FORECAST_URL}?${params}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    throw new WeatherApiError(
      timedOut ? 'WeatherAPI took too long to answer' : 'Could not reach WeatherAPI',
      { code: 'UPSTREAM_UNAVAILABLE', retryable: true },
    );
  }

  let body = {};
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  if (!res.ok || body?.error) throw describeWeatherApiError(res.status, body);
  return trimForecastResponse(body);
}
