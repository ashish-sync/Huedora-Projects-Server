/**
 * Forecast cache for WeatherAPI.
 *
 *  1. In memory (bounded, newest kept): answers repeat page loads without a database read.
 *  2. Saved in `weather_forecasts`: survives restarts and deploys, so a deploy does not
 *     re-spend calls.
 *  3. Calls in flight are shared: twenty camps in one city make one WeatherAPI call.
 *
 * Forecasts are kept 3 hours (WeatherAPI refreshes its model roughly hourly; camp plans do
 * not need fresher). A location WeatherAPI cannot find is remembered for a day; a timeout
 * or outage for 10 minutes. A daily call cap protects the plan's quota.
 */

import { defineCollection } from '../../store/filedb.js';
import { aggregateCollection } from '../../store/persistence.js';
import { env } from '../../config/env.js';
import { istTodayIso } from '../campOps/istTime.js';
import { fetchForecast, WeatherApiError } from './weatherApi.client.js';

export const WeatherForecast = defineCollection('weather_forecasts', {
  q: '',
  label: '',
  forecast: null,
  days: 0,
  fetchedAt: null,
  expiresAt: null,
  errorCode: '',
  errorMessage: '',
});

export const FORECAST_TTL_MS = 3 * 60 * 60 * 1000;
export const NOT_FOUND_TTL_MS = 24 * 60 * 60 * 1000;
export const TRANSIENT_ERROR_TTL_MS = 10 * 60 * 1000;
/** Saved rows older than this are removed by the sweep. */
export const STALE_ROW_MS = 2 * 24 * 60 * 60 * 1000;
const MEMORY_MAX = 300;

/** @type {Map<string, any>} */
const memory = new Map();
/** @type {Map<string, Promise<any>>} */
const inFlight = new Map();
const callCounter = { day: '', count: 0, lastError: '', lastErrorAt: null };

function remember(key, row) {
  memory.delete(key);
  memory.set(key, row);
  while (memory.size > MEMORY_MAX) memory.delete(memory.keys().next().value);
}

function isFresh(row, now, maxAgeMs = Infinity) {
  if (!row?.expiresAt || new Date(row.expiresAt).getTime() <= now) return false;
  if (!Number.isFinite(maxAgeMs)) return true;
  if (row.forecast && !row.forecast.current) return false;
  return now - new Date(row.fetchedAt || 0).getTime() < maxAgeMs;
}

function plain(row) {
  return row?.toObject ? row.toObject() : row;
}

export function weatherCallStats(now = new Date()) {
  const day = istTodayIso(now);
  return {
    day,
    callsToday: callCounter.day === day ? callCounter.count : 0,
    dailyLimit: env.weatherDailyCallLimit,
    lastError: callCounter.lastError,
    lastErrorAt: callCounter.lastErrorAt,
    cachedLocations: memory.size,
  };
}

function takeCall(now) {
  const day = istTodayIso(now);
  if (callCounter.day !== day) {
    callCounter.day = day;
    callCounter.count = 0;
  }
  if (callCounter.count >= env.weatherDailyCallLimit) {
    throw new WeatherApiError('Today’s weather lookup limit is used up; forecasts refresh tomorrow', {
      code: 'DAILY_LIMIT',
    });
  }
  callCounter.count += 1;
}

async function saveRow(key, fields) {
  const row = { ...fields, updatedAt: new Date().toISOString() };
  try {
    await WeatherForecast.findOneAndUpdate({ _id: key }, { $set: row }, { upsert: true });
  } catch (err) {
    console.warn('[weather] could not save forecast cache:', err?.message || err);
  }
  return { _id: key, ...row };
}

async function fetchAndStore(location, { fetchImpl, now }) {
  const at = new Date(now);
  try {
    takeCall(now);
    const forecast = await fetchForecast(location.q, { fetchImpl });
    const row = await saveRow(location.key, {
      q: location.q,
      label: location.label,
      forecast,
      days: forecast.days.length,
      fetchedAt: at.toISOString(),
      expiresAt: new Date(now + FORECAST_TTL_MS).toISOString(),
      errorCode: '',
      errorMessage: '',
    });
    remember(location.key, row);
    return row;
  } catch (err) {
    const code = err instanceof WeatherApiError ? err.code : 'WEATHER_ERROR';
    const message = err instanceof WeatherApiError ? err.message : 'WeatherAPI could not return a forecast';
    callCounter.lastError = message;
    callCounter.lastErrorAt = at.toISOString();
    // Setup problems are not cached: fixing the key should work straight away.
    if (['NOT_CONFIGURED', 'KEY_INVALID', 'KEY_DISABLED', 'QUOTA_EXCEEDED', 'DAILY_LIMIT'].includes(code)) {
      throw err;
    }
    const ttl = code === 'LOCATION_NOT_FOUND' ? NOT_FOUND_TTL_MS : TRANSIENT_ERROR_TTL_MS;
    const row = await saveRow(location.key, {
      q: location.q,
      label: location.label,
      forecast: null,
      days: 0,
      fetchedAt: at.toISOString(),
      expiresAt: new Date(now + ttl).toISOString(),
      errorCode: code,
      errorMessage: message,
    });
    remember(location.key, row);
    return row;
  }
}

/**
 * Cached forecast row for a location: `{ forecast, fetchedAt, errorCode, errorMessage }`.
 * Throws WeatherApiError only for setup problems (no key, bad key, quota).
 * @param {{ key: string, q: string, label: string }} location
 * @param {{ fetchImpl?: typeof fetch, now?: number, force?: boolean, maxAgeMs?: number }} [opts]
 *   maxAgeMs: also refetch when older than this (used for current conditions).
 */
export async function getCachedForecast(location, { fetchImpl, now = Date.now(), force = false, maxAgeMs = Infinity } = {}) {
  const key = location.key;
  if (!force) {
    const hot = memory.get(key);
    if (isFresh(hot, now, maxAgeMs)) return hot;
    const saved = plain(await WeatherForecast.findById(key).exec().catch(() => null));
    if (isFresh(saved, now, maxAgeMs)) {
      remember(key, saved);
      return saved;
    }
  }
  if (inFlight.has(key)) return inFlight.get(key);
  const job = fetchAndStore(location, { fetchImpl, now }).finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

/** A saved forecast up to this old is still good enough to warn with. */
const USABLE_MS = 12 * 60 * 60 * 1000;

/**
 * Forecasts already saved for these locations, by key. Reads only: nothing is fetched.
 * Only the asked days and hours are read, because a saved forecast holds two weeks hour by hour.
 * @param {{ dates: string[], fromHour: number, toHour: number }} span
 */
export async function readSavedForecasts(keys, { dates, fromHour, toHour }, now = Date.now()) {
  const found = new Map();
  const use = (key, row) => {
    if (!row?.forecast || now - new Date(row.fetchedAt || 0).getTime() >= USABLE_MS) return false;
    found.set(key, row.forecast);
    return true;
  };
  const wanted = [...new Set(keys)].filter((key) => !use(key, memory.get(key)));
  if (!wanted.length) return found;
  const days = {
    $map: {
      input: { $filter: { input: { $ifNull: ['$forecast.days', []] }, as: 'day', cond: { $in: ['$$day.date', [...new Set(dates)]] } } },
      as: 'day',
      in: {
        $mergeObjects: ['$$day', {
          hours: { $filter: { input: { $ifNull: ['$$day.hours', []] }, as: 'h', cond: { $and: [{ $gte: ['$$h.hour', fromHour] }, { $lte: ['$$h.hour', toHour] }] } } },
        }],
      },
    },
  };
  const rows = (await aggregateCollection('weather_forecasts', [
    { $match: { _id: { $in: wanted }, forecast: { $ne: null } } },
    { $project: { fetchedAt: 1, forecast: { alerts: '$forecast.alerts', days } } },
  ])) ?? (await WeatherForecast.find({ _id: { $in: wanted } }).limit(wanted.length)).map(plain);
  for (const row of rows) use(String(row._id), row);
  return found;
}

/** Remove saved forecasts nobody has refreshed for two days. */
export async function pruneStaleForecasts(now = Date.now()) {
  const cutoff = new Date(now - STALE_ROW_MS).toISOString();
  const rows = await WeatherForecast.find({ fetchedAt: { $lt: cutoff } }).select('_id').limit(500);
  let removed = 0;
  for (const row of rows || []) {
    const result = await WeatherForecast.deleteOne({ _id: row._id });
    memory.delete(String(row._id));
    removed += result?.deletedCount || 0;
  }
  return removed;
}

/** Tests only. */
export function resetWeatherCacheForTests() {
  memory.clear();
  inFlight.clear();
  callCounter.day = '';
  callCounter.count = 0;
  callCounter.lastError = '';
  callCounter.lastErrorAt = null;
}
