/**
 * Weather Watch: upcoming camps with their forecast and weather risk.
 *
 * Camps are scoped exactly like Camp One (Client Master assignments), so a coordinator
 * sees only their own clients' camps. Cancelled, refused and finished camps are left out.
 */

import { env } from '../../config/env.js';
import { AppError } from '../../utils/helpers.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { istTodayIso } from '../campOps/istTime.js';
import { isCancelledForMonitoring } from '../campOps/campOps.monitoring.js';
import { isExecutionClosedOut } from '../campOps/campOps.lifecycle.js';
import { assertCampClientAccess, resolveCampClientScope } from '../campOps/campOps.clientAccess.js';
import { applyAssignedUserAssignmentsToFilter } from '../campOps/clientMaster.programScope.js';
import { isWeatherConfigured, WeatherApiError } from './weatherApi.client.js';
import { getCachedForecast } from './weatherCache.js';
import { resolveCampWeatherLocation } from './weatherLocation.js';
import { assessCampWeather, RISK_LEVEL, riskRank } from './weatherRisk.js';

export const MAX_WATCH_CAMPS = 1000;
const FETCH_CONCURRENCY = 4;
/** A page load waits at most this long for new forecasts; the rest keep loading. */
const REQUEST_FETCH_BUDGET_MS = 9000;

const CAMP_SELECT = [
  '_id',
  'campId',
  'campDate',
  'startTime',
  'endTime',
  'clientId',
  'clientName',
  'campaignType',
  'campaignName',
  'programName',
  'division',
  'campName',
  'hospitalName',
  'clinicName',
  'city',
  'district',
  'state',
  'stateName',
  'latitude',
  'longitude',
  'hcwName',
  'assignmentStatus',
  'status',
  'executionStatus',
  'createdById',
  'isDeleted',
].join(' ');

function trim(value) {
  return value == null ? '' : String(value).trim();
}

function addDaysIso(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Forecast window in IST dates: today … today + (days − 1). */
export function forecastWindow(now = new Date(), days = env.weatherForecastDays) {
  const from = istTodayIso(now);
  return { from, to: addDaysIso(from, Math.max(1, days) - 1) };
}

function isoDay(value) {
  const v = trim(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '';
}

/** Camps that can still be affected by weather. */
export function isWeatherWatchCamp(camp = {}) {
  if (!camp || camp.isDeleted) return false;
  if (isCancelledForMonitoring(camp)) return false;
  if (isExecutionClosedOut(camp.executionStatus)) return false;
  return Boolean(isoDay(String(camp.campDate || '').slice(0, 10)));
}

async function scopedFilter(user, filter) {
  const scoped = await resolveCampClientScope(user);
  return scoped ? applyAssignedUserAssignmentsToFilter(filter, scoped) : filter;
}

/** Load upcoming camps for one user (or for everyone when `user` is null, for the sweep). */
export async function loadWatchCamps({ user = null, dateFrom, dateTo, limit = MAX_WATCH_CAMPS } = {}) {
  let filter = {
    isDeleted: false,
    campDate: dateFrom === dateTo ? dateFrom : { $gte: dateFrom, $lte: dateTo },
  };
  if (user) filter = await scopedFilter(user, filter);
  const rows = await CampOpsCamp.find(filter).select(CAMP_SELECT).limit(limit + 1).maxTime(8000);
  const camps = (rows || []).map((row) => (row?.toObject ? row.toObject() : row));
  const truncated = camps.length > limit;
  return { camps: camps.slice(0, limit).filter(isWeatherWatchCamp), truncated };
}

async function runLimited(items, limit, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

/**
 * Forecast rows for a set of locations. Setup errors (no key, bad key, quota) stop the run
 * and are returned as `setupError`.
 */
export async function loadForecasts(locations, { budgetMs = Infinity, fetchImpl, force = false } = {}) {
  const byKey = new Map();
  let setupError = null;
  const started = Date.now();
  const unique = [...new Map(locations.map((loc) => [loc.key, loc])).values()];

  const work = runLimited(unique, FETCH_CONCURRENCY, async (location) => {
    if (setupError) return;
    try {
      byKey.set(location.key, await getCachedForecast(location, { fetchImpl, force }));
    } catch (err) {
      if (err instanceof WeatherApiError) setupError = err;
      else throw err;
    }
  });

  if (Number.isFinite(budgetMs)) {
    const timer = new Promise((resolve) => setTimeout(resolve, Math.max(0, budgetMs - (Date.now() - started))));
    await Promise.race([work.catch(() => {}), timer]);
    // Anything still loading keeps going and lands in the cache for the next refresh.
    work.catch((err) => console.warn('[weather] background forecast load failed:', err?.message || err));
  } else {
    await work;
  }
  return { byKey, setupError };
}

function campRow(camp, location, cacheRow, { withHours = false } = {}) {
  const base = {
    _id: String(camp._id),
    campId: trim(camp.campId),
    campDate: String(camp.campDate || '').slice(0, 10),
    startTime: trim(camp.startTime),
    endTime: trim(camp.endTime),
    clientId: trim(camp.clientId),
    clientName: trim(camp.clientName),
    programName: trim(camp.programName) || trim(camp.campaignType),
    campaignName: trim(camp.campaignName),
    venue: trim(camp.hospitalName) || trim(camp.clinicName),
    city: trim(camp.city) || trim(camp.district),
    state: trim(camp.state) || trim(camp.stateName),
    hcwName: trim(camp.hcwName),
    assignmentStatus: trim(camp.assignmentStatus),
    location: location ? { label: location.label, source: location.source } : null,
    fetchedAt: cacheRow?.fetchedAt || null,
  };

  if (!location) {
    return { ...base, weather: { status: 'no_location', level: null, risks: [], summary: null } };
  }
  if (!cacheRow) {
    return { ...base, weather: { status: 'loading', level: null, risks: [], summary: null } };
  }
  if (!cacheRow.forecast) {
    return {
      ...base,
      weather: {
        status: cacheRow.errorCode === 'LOCATION_NOT_FOUND' ? 'location_not_found' : 'unavailable',
        message: cacheRow.errorMessage || '',
        level: null,
        risks: [],
        summary: null,
      },
    };
  }
  const assessed = assessCampWeather(camp, cacheRow.forecast);
  const weather = {
    status: assessed.status,
    level: assessed.level,
    risks: assessed.risks,
    summary: assessed.summary,
  };
  if (withHours) {
    weather.hours = assessed.hours;
    weather.day = (cacheRow.forecast.days || []).find((d) => d.date === base.campDate) || null;
    if (weather.day) weather.day = { ...weather.day, hours: undefined };
    weather.place = cacheRow.forecast.location || null;
  }
  return { ...base, weather };
}

export function summarizeWatchRows(rows = []) {
  const summary = { total: rows.length, high: 0, moderate: 0, low: 0, clear: 0, noForecast: 0 };
  for (const row of rows) {
    const level = row.weather?.level;
    if (level && summary[level] !== undefined) summary[level] += 1;
    else summary.noForecast += 1;
  }
  return summary;
}

function sortWatchRows(rows) {
  return rows.sort((a, b) => {
    const byRisk = riskRank(b.weather?.level) - riskRank(a.weather?.level);
    if (byRisk) return byRisk;
    const byDate = a.campDate.localeCompare(b.campDate);
    return byDate || a.startTime.localeCompare(b.startTime);
  });
}

/**
 * Weather Watch register for one user.
 * @param {object} user
 * @param {{ dateFrom?: string, dateTo?: string, risk?: string, q?: string, now?: Date, fetchImpl?: typeof fetch, budgetMs?: number }} [opts]
 */
export async function buildWeatherWatch(user, opts = {}) {
  const now = opts.now || new Date();
  const window = forecastWindow(now);
  let dateFrom = isoDay(opts.dateFrom) || window.from;
  let dateTo = isoDay(opts.dateTo) || window.to;
  if (dateTo < dateFrom) [dateFrom, dateTo] = [dateTo, dateFrom];
  if (dateFrom < window.from) dateFrom = window.from;
  const lastDay = addDaysIso(window.from, 13);
  if (dateTo > lastDay) dateTo = lastDay;
  if (dateTo < dateFrom) dateTo = dateFrom;

  const base = {
    configured: isWeatherConfigured(),
    forecastDays: env.weatherForecastDays,
    window,
    dateFrom,
    dateTo,
  };
  if (!base.configured) {
    return { ...base, setupError: 'Weather forecasts are not set up: add WEATHER_API_KEY on the server', truncated: false, summary: summarizeWatchRows([]), rows: [] };
  }

  const { camps, truncated } = await loadWatchCamps({ user, dateFrom, dateTo });
  const located = camps.map((camp) => ({ camp, location: resolveCampWeatherLocation(camp) }));
  const inWindow = located.filter(({ camp, location }) => location && String(camp.campDate).slice(0, 10) <= window.to);

  const { byKey, setupError } = await loadForecasts(
    inWindow.map(({ location }) => location),
    { budgetMs: opts.budgetMs ?? REQUEST_FETCH_BUDGET_MS, fetchImpl: opts.fetchImpl },
  );

  let rows = located.map(({ camp, location }) => {
    if (location && String(camp.campDate).slice(0, 10) > window.to) {
      return campRow(camp, location, { forecast: { days: [] } });
    }
    const cached = location ? byKey.get(location.key) : null;
    if (location && !cached && setupError) {
      return campRow(camp, location, { forecast: null, errorCode: setupError.code, errorMessage: setupError.message });
    }
    return campRow(camp, location, cached);
  });

  const summary = summarizeWatchRows(rows);

  const risk = trim(opts.risk).toLowerCase();
  if (risk === 'attention') rows = rows.filter((r) => [RISK_LEVEL.HIGH, RISK_LEVEL.MODERATE].includes(r.weather?.level));
  else if (risk === 'none') rows = rows.filter((r) => !r.weather?.level);
  else if (Object.values(RISK_LEVEL).includes(risk)) rows = rows.filter((r) => r.weather?.level === risk);

  const q = trim(opts.q).toLowerCase();
  if (q) {
    rows = rows.filter((r) =>
      [r.campId, r.clientName, r.city, r.state, r.hcwName, r.venue, r.programName]
        .some((v) => String(v || '').toLowerCase().includes(q)),
    );
  }

  return {
    ...base,
    setupError: setupError ? setupError.message : '',
    truncated,
    summary,
    rows: sortWatchRows(rows),
  };
}

/** One camp's forecast with the hourly detail for its slot. */
export async function buildCampWeather(user, campId, { fetchImpl, now = new Date() } = {}) {
  const camp = await CampOpsCamp.findById(campId).select(CAMP_SELECT);
  const plain = camp?.toObject ? camp.toObject() : camp;
  if (!plain || plain.isDeleted) throw new AppError('Camp not found', 404, 'NOT_FOUND');
  await assertCampClientAccess(user, plain);

  const window = forecastWindow(now);
  const location = resolveCampWeatherLocation(plain);
  const base = { configured: isWeatherConfigured(), forecastDays: env.weatherForecastDays, window };
  if (!base.configured) {
    return { ...base, setupError: 'Weather forecasts are not set up: add WEATHER_API_KEY on the server', camp: campRow(plain, location, null) };
  }
  const campDate = String(plain.campDate || '').slice(0, 10);
  if (!location || campDate < window.from || campDate > window.to) {
    return { ...base, setupError: '', camp: campRow(plain, location, location ? { forecast: { days: [] } } : null) };
  }
  try {
    const cacheRow = await getCachedForecast(location, { fetchImpl });
    return { ...base, setupError: '', camp: campRow(plain, location, cacheRow, { withHours: true }) };
  } catch (err) {
    if (err instanceof WeatherApiError) {
      return { ...base, setupError: err.message, camp: campRow(plain, location, null) };
    }
    throw err;
  }
}
