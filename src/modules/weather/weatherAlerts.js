/**
 * Weather-risk sweep, every 3 hours.
 *
 * Refreshes forecasts for all upcoming camps (so Sab Theek? shows them instantly) and, when
 * WEATHER_ALERTS_ENABLED=true, sends one in-app alert per camp the first time it turns
 * high-risk within the next 3 days. Alerts go to the client's camp coordinators and their
 * managers (Client Master assigned users); if none are set, to whoever raised the camp.
 * In-app only: weather alerts are routine, not Email Centre material.
 */

import { defineCollection } from '../../store/filedb.js';
import { env } from '../../config/env.js';
import { formatDate, formatTime } from '../../utils/dateFormat.js';
import { notifyUser } from '../notifications/notifyEvent.js';
import { resolveCoordinatorStakeholders } from '../campOps/campOps.coordinatorNotify.js';
import { isWeatherConfigured } from './weatherApi.client.js';
import { pruneStaleForecasts } from './weatherCache.js';
import { resolveCampWeatherLocation } from './weatherLocation.js';
import { assessCampWeather, RISK_LEVEL } from './weatherRisk.js';
import { forecastWindow, loadForecasts, loadWatchCamps } from './campWeather.service.js';

export const CampWeatherAlert = defineCollection('camp_weather_alerts', {
  campId: '',
  campDate: '',
  level: '',
  notifiedAt: null,
  recipients: 0,
});

export const WEATHER_SWEEP_INTERVAL_MS = 3 * 60 * 60 * 1000;
/** Alert only for camps in the next 3 days (today, tomorrow, day after). */
export const ALERT_LEAD_DAYS = 3;
const MAX_SWEEP_CAMPS = 3000;
const ALERT_RECORD_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const lastSweep = { at: null, result: null, running: false };

export function weatherSweepState() {
  return { lastSweepAt: lastSweep.at, lastSweepResult: lastSweep.result, running: lastSweep.running };
}

function addDaysIso(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function buildWeatherAlertText(camp, assessed, location) {
  const top = assessed.risks.filter((r) => r.level === RISK_LEVEL.HIGH);
  const labels = top.map((r) => r.label).join(', ') || 'Severe weather';
  const when = [formatDate(camp.campDate), camp.startTime ? formatTime(camp.startTime) : ''].filter(Boolean).join(', ');
  const where = location?.label ? ` in ${location.label}` : '';
  const title = `Weather risk: ${camp.campId || 'Camp'} on ${formatDate(camp.campDate)}`;
  const detail = top.map((r) => r.detail).filter(Boolean).join('; ');
  const advice = top[0]?.advice || '';
  const body = `${labels}${where} (${when}). ${detail ? `${detail}. ` : ''}${advice}`.trim();
  return { title, body };
}

async function alertRecipients(camp) {
  const { coordinators, managers } = await resolveCoordinatorStakeholders(camp.clientId, camp);
  const ids = [...coordinators, ...managers].map((u) => String(u._id));
  if (!ids.length && camp.createdById) ids.push(String(camp.createdById));
  return [...new Set(ids)];
}

async function alertAlreadySent(key) {
  const row = await CampWeatherAlert.findById(key).exec().catch(() => null);
  return Boolean(row && (row.level === RISK_LEVEL.HIGH));
}

async function pruneAlertRecords(now) {
  const cutoff = new Date(now - ALERT_RECORD_KEEP_MS).toISOString();
  const rows = await CampWeatherAlert.find({ notifiedAt: { $lt: cutoff } }).select('_id').limit(500);
  for (const row of rows || []) await CampWeatherAlert.deleteOne({ _id: row._id });
}

/**
 * @param {{ now?: Date, fetchImpl?: typeof fetch, alertsEnabled?: boolean }} [opts]
 */
export async function runWeatherSweep({ now = new Date(), fetchImpl, alertsEnabled = env.weatherAlertsEnabled } = {}) {
  if (!isWeatherConfigured()) return { skipped: 'not_configured' };
  if (lastSweep.running) return { skipped: 'already_running' };
  lastSweep.running = true;
  try {
    const window = forecastWindow(now);
    const { camps } = await loadWatchCamps({ dateFrom: window.from, dateTo: window.to, limit: MAX_SWEEP_CAMPS });
    const located = camps
      .map((camp) => ({ camp, location: resolveCampWeatherLocation(camp) }))
      .filter((row) => row.location);

    const { byKey, setupError } = await loadForecasts(located.map((r) => r.location), { fetchImpl });
    const alertUntil = addDaysIso(window.from, ALERT_LEAD_DAYS - 1);

    const result = {
      camps: camps.length,
      located: located.length,
      locations: byKey.size,
      high: 0,
      moderate: 0,
      alertsEnabled,
      alerted: 0,
      notifications: 0,
      setupError: setupError ? setupError.message : '',
    };

    for (const { camp, location } of located) {
      const cached = byKey.get(location.key);
      if (!cached?.forecast) continue;
      const assessed = assessCampWeather(camp, cached.forecast);
      if (assessed.level === RISK_LEVEL.MODERATE) result.moderate += 1;
      if (assessed.level !== RISK_LEVEL.HIGH) continue;
      result.high += 1;

      const campDate = String(camp.campDate).slice(0, 10);
      if (!alertsEnabled || campDate > alertUntil) continue;
      const key = `${camp._id}_${campDate}`;
      if (await alertAlreadySent(key)) continue;

      const recipients = await alertRecipients(camp);
      const { title, body } = buildWeatherAlertText(camp, assessed, location);
      for (const userId of recipients) {
        await notifyUser(userId, {
          type: 'CAMP_WEATHER_RISK',
          title,
          body,
          entityType: 'camp_ops_camp',
          entityId: String(camp._id),
          channel: 'IN_APP',
          emailStatus: 'SKIPPED',
          includeWatchers: false,
          module: 'camp',
        });
      }
      await CampWeatherAlert.findOneAndUpdate(
        { _id: key },
        { $set: { campId: camp.campId || '', campDate, level: RISK_LEVEL.HIGH, notifiedAt: now.toISOString(), recipients: recipients.length } },
        { upsert: true },
      );
      result.alerted += 1;
      result.notifications += recipients.length;
    }

    await pruneStaleForecasts(now.getTime()).catch(() => 0);
    await pruneAlertRecords(now.getTime()).catch(() => {});

    lastSweep.at = now.toISOString();
    lastSweep.result = result;
    return result;
  } finally {
    lastSweep.running = false;
  }
}

/** Start the 3-hourly sweep on the web process. Does nothing without a key. */
export function startWeatherSweep() {
  if (!isWeatherConfigured()) {
    console.log('[weather] WEATHER_API_KEY not set: camp forecasts and weather alerts are off');
    return false;
  }
  const run = () =>
    runWeatherSweep()
      .then((r) => {
        if (r.skipped) return;
        console.warn(
          `[weather] sweep: camps=${r.camps} locations=${r.locations} high=${r.high} moderate=${r.moderate} alerted=${r.alerted}${r.alertsEnabled ? '' : ' (alerts off)'}${r.setupError ? ` error="${r.setupError}"` : ''}`,
        );
      })
      .catch((err) => console.error('[weather] sweep failed:', err?.message || err));
  setTimeout(run, 60_000);
  const t = setInterval(run, WEATHER_SWEEP_INTERVAL_MS);
  if (typeof t.unref === 'function') t.unref();
  return true;
}
