/**
 * Camp Monitoring (Sab Theek?) — Basic V1 projection over existing camp fields.
 * Read-only: reuses GPS selfie + resolvePunctuality; does not change those rules.
 */

import { parseTimeToMinutes } from './campOps.helpers.js';
import { EXECUTOR_GPS_RADIUS_M, distanceMeters as gpsDistanceMeters } from './campExecute.service.js';
import { istMinutesOfDay, istTodayIso } from './istTime.js';
import {
  isExecutionCancellationStatus,
  isExecutionClosedOut,
  normalizeExecutionStatus,
  resolveInTimeSelfieUrl,
  resolvePunctuality,
} from './campOps.lifecycle.js';
import {
  normalizeClientId,
  normalizeClientNameKey,
} from './clientMaster.liveResolve.js';

export const MONITORING_MISSING_IN_SELFIE_GRACE_MINUTES = 5;

export const MONITORING_EXCEPTION = Object.freeze({
  GPS_MISMATCH: 'gps_mismatch',
  GPS_UNAVAILABLE: 'gps_unavailable',
  POOR_PUNCTUALITY: 'poor_punctuality',
  MISSING_IN_SELFIE: 'missing_in_selfie',
});

export const MONITORING_EXCEPTION_LABEL = Object.freeze({
  [MONITORING_EXCEPTION.GPS_MISMATCH]: 'GPS Mismatch',
  [MONITORING_EXCEPTION.GPS_UNAVAILABLE]: 'GPS Unavailable',
  [MONITORING_EXCEPTION.POOR_PUNCTUALITY]: 'Irregular Punctuality',
  [MONITORING_EXCEPTION.MISSING_IN_SELFIE]: 'Missing In Selfie',
});

function trim(value) {
  return value == null ? '' : String(value).trim();
}

function hasClinicGps(camp = {}) {
  if (camp.latitude == null || camp.longitude == null) return false;
  if (trim(camp.latitude) === '' || trim(camp.longitude) === '') return false;
  const lat = Number(camp.latitude);
  const lng = Number(camp.longitude);
  return Number.isFinite(lat) && Number.isFinite(lng);
}

function hasAssignedHcw(camp = {}) {
  if (trim(camp.assignmentStatus) === 'Assigned') return true;
  if (trim(camp.hcwContactId) || trim(camp.hcwName)) return true;
  return false;
}

export function isCancelledForMonitoring(camp = {}) {
  if (['cancelled', 'rejected'].includes(trim(camp.status).toLowerCase())) return true;
  if (isExecutionCancellationStatus(camp.executionStatus)) return true;
  if (isExecutionClosedOut(camp.executionStatus) && isExecutionCancellationStatus(camp.executionStatus)) {
    return true;
  }
  const exec = normalizeExecutionStatus(camp.executionStatus);
  return exec === 'Cancelled by Tylo' || exec === 'Cancelled by Client' || exec === 'Cancelled' || exec === 'Refused';
}

/** Same-day monitoring cohort: IST today, assigned HCW, not cancelled. */
export function isMonitoringCohortCamp(camp = {}, now = new Date(), { dateFrom = '', dateTo = '' } = {}) {
  if (!camp || camp.isDeleted) return false;
  const campDate = String(camp.campDate || '').slice(0, 10);
  if (dateFrom || dateTo) {
    // Optional IST date range (Sab Theek date filter); default stays same-day.
    if (!campDate) return false;
    if (dateFrom && campDate < dateFrom) return false;
    if (dateTo && campDate > dateTo) return false;
  } else if (campDate !== istTodayIso(now)) {
    return false;
  }
  if (isCancelledForMonitoring(camp)) return false;
  if (!hasAssignedHcw(camp)) return false;
  return true;
}

function resolveInSelfieMeta(camp = {}) {
  const url = resolveInTimeSelfieUrl(camp);
  const gps = camp.executorGps && typeof camp.executorGps === 'object' ? camp.executorGps : null;
  const docs = Array.isArray(camp.executionDocuments) ? camp.executionDocuments : [];
  const selfieDocs = docs
    .filter((d) => d?.docType === 'gps_selfie')
    .sort((a, b) => String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')));
  const latestDoc = selfieDocs[0] || null;
  const receivedAt = trim(gps?.capturedAt)
    || trim(latestDoc?.uploadedAt)
    || '';
  return {
    url: url || '',
    receivedAt,
    hasSelfie: Boolean(url || latestDoc?.url || gps?.capturedAt),
    gps,
  };
}

/**
 * Where the In Selfie was taken relative to the clinic.
 *
 * The selfie's GPS is checked against the clinic when it is uploaded. If the camp had no
 * coordinates at that moment (geotagged later), that check never ran (withinRadius null), so
 * check it now against the camp's current coordinates. A stored result is always respected.
 */
function resolveSelfieLocation(camp, gps, clinicGps) {
  if (!gps) return { checked: false, hasSelfieGps: false };
  if (gps.withinRadius === true || gps.withinRadius === false) {
    const d = Number(gps.distanceMeters);
    return {
      checked: true,
      hasSelfieGps: true,
      withinRadius: gps.withinRadius,
      distanceMeters: gps.distanceMeters != null && Number.isFinite(d) ? Math.round(d) : null,
      checkedLater: false,
    };
  }
  const lat = gps.latitude == null || gps.latitude === '' ? NaN : Number(gps.latitude);
  const lng = gps.longitude == null || gps.longitude === '' ? NaN : Number(gps.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { checked: false, hasSelfieGps: false };
  if (!clinicGps) return { checked: false, hasSelfieGps: true };
  const distance = Math.round(gpsDistanceMeters(Number(camp.latitude), Number(camp.longitude), lat, lng));
  return {
    checked: true,
    hasSelfieGps: true,
    withinRadius: distance <= EXECUTOR_GPS_RADIUS_M,
    distanceMeters: distance,
    checkedLater: true,
  };
}

function buildException(code, detail = '') {
  return {
    code,
    label: MONITORING_EXCEPTION_LABEL[code] || code,
    detail: trim(detail),
  };
}

/**
 * Derive monitoring statuses + exception tags for one camp.
 * @param {object} camp
 * @param {Date} [now]
 */
export function projectCampMonitoring(camp = {}, now = new Date()) {
  const selfie = resolveInSelfieMeta(camp);
  const clinicGps = hasClinicGps(camp);
  const startMins = parseTimeToMinutes(camp.startTime);
  // Past camp days are over (grace has passed); future days have not started yet.
  const campDay = String(camp.campDate || '').slice(0, 10);
  const today = istTodayIso(now);
  const nowMins = !campDay || campDay === today
    ? istMinutesOfDay(now)
    : campDay < today ? 48 * 60 : -1;
  const inTime = trim(camp.inTime);
  const punctuality = resolvePunctuality(camp.startTime, inTime || null);

  const selfieLocation = resolveSelfieLocation(camp, selfie.gps, clinicGps);
  const exceptions = [];

  // GPS Unavailable — system/data issue when clinic coords missing.
  if (!clinicGps) {
    exceptions.push(buildException(
      MONITORING_EXCEPTION.GPS_UNAVAILABLE,
      'Clinic GPS coordinates are missing; location verification cannot run',
    ));
  }

  // GPS Mismatch — selfie present but outside radius.
  if (selfie.hasSelfie && clinicGps && selfieLocation.checked && selfieLocation.withinRadius === false) {
    const meters = selfieLocation.distanceMeters;
    const detail = Number.isFinite(meters)
      ? `HCW is ${meters} m from the clinic (outside ${EXECUTOR_GPS_RADIUS_M} m)`
      : `HCW selfie GPS is outside the ${EXECUTOR_GPS_RADIUS_M} m camp radius`;
    exceptions.push(buildException(MONITORING_EXCEPTION.GPS_MISMATCH, detail));
  }

  // Missing In Selfie — after startTime + 5 minutes, no In Selfie yet.
  const pastGrace = startMins != null
    && nowMins != null
    && nowMins > startMins + MONITORING_MISSING_IN_SELFIE_GRACE_MINUTES;
  if (!selfie.hasSelfie && pastGrace) {
    exceptions.push(buildException(
      MONITORING_EXCEPTION.MISSING_IN_SELFIE,
      `No In Selfie within ${MONITORING_MISSING_IN_SELFIE_GRACE_MINUTES} minutes of scheduled start`,
    ));
  }

  // Irregular Punctuality — only when an arrival clock exists (orthogonal to Missing In Selfie).
  if (selfie.hasSelfie && punctuality === 'Irregular') {
    exceptions.push(buildException(
      MONITORING_EXCEPTION.POOR_PUNCTUALITY,
      'HCW punctuality is Irregular per Camp One rules',
    ));
  }

  let locationStatus = 'pending';
  let locationLabel = '—';
  let distanceMeters = null;
  if (!clinicGps) {
    locationStatus = 'unavailable';
    locationLabel = 'GPS unavailable';
  } else if (!selfie.hasSelfie) {
    locationStatus = 'pending';
    locationLabel = 'Awaiting selfie';
  } else if (selfieLocation.checked && selfieLocation.withinRadius === true) {
    locationStatus = 'matched';
    distanceMeters = selfieLocation.distanceMeters;
    locationLabel = distanceMeters != null ? `Matched · ${distanceMeters} m` : 'Matched';
  } else if (selfieLocation.checked && selfieLocation.withinRadius === false) {
    locationStatus = 'mismatch';
    distanceMeters = selfieLocation.distanceMeters;
    locationLabel = distanceMeters != null ? `Mismatch · ${distanceMeters} m` : 'Mismatch';
  } else {
    // Selfie exists but carried no GPS, so it cannot be compared with the clinic.
    locationStatus = 'no_selfie_gps';
    locationLabel = 'No GPS on selfie';
  }

  let attendanceStatus = 'awaiting';
  let attendanceLabel = 'Awaiting';
  if (!selfie.hasSelfie) {
    if (pastGrace) {
      attendanceStatus = 'investigate';
      attendanceLabel = 'Investigate';
    } else {
      attendanceStatus = 'awaiting';
      attendanceLabel = 'Awaiting';
    }
  } else if (punctuality === 'Irregular') {
    attendanceStatus = 'late';
    attendanceLabel = 'Late';
  } else {
    attendanceStatus = 'on_time';
    attendanceLabel = 'On Time';
  }

  const selfieStatus = selfie.hasSelfie ? 'uploaded' : (pastGrace ? 'missing' : 'awaiting');

  return {
    campId: camp.campId || '',
    _id: camp._id,
    clientId: camp.clientId || null,
    clientName: camp.clientName || '',
    clientCode: trim(camp.clientCode).toUpperCase(),
    programName: camp.programName || '',
    // Client Master Division / Therapy → camp.campaignType (programName is the same concept on masters).
    division: camp.division || camp.campaignType || camp.programName || '',
    campName: camp.campName || camp.campaignName || '',
    city: camp.city || '',
    state: camp.state || '',
    // For the map view: about 100 m is plenty for a dot on a country map.
    mapPoint: clinicGps
      ? { lat: Number(Number(camp.latitude).toFixed(3)), lng: Number(Number(camp.longitude).toFixed(3)) }
      : null,
    hcwContactId: camp.hcwContactId || null,
    hcwName: camp.hcwName || '',
    hcwCategory: camp.hcwCategory || '',
    doctorName: trim(camp.doctorName),
    scheduledStartTime: camp.startTime || '',
    campDate: String(camp.campDate || '').slice(0, 10),
    inTime: inTime,
    punctuality: punctuality || '',
    selfieStatus,
    selfieUploadedAt: selfie.receivedAt,
    inTimeSelfieUrl: selfie.url || '',
    locationStatus,
    locationLabel,
    distanceMeters,
    locationCheckedLater: Boolean(selfieLocation.checkedLater),
    attendanceStatus,
    attendanceLabel,
    exceptions,
    attentionRequired: exceptions.length > 0,
  };
}

export function emptyMonitoringSummary() {
  return {
    total: 0,
    selfiesUploaded: 0,
    awaitingUpload: 0,
    attentionRequired: 0,
    byException: {
      [MONITORING_EXCEPTION.GPS_MISMATCH]: 0,
      [MONITORING_EXCEPTION.GPS_UNAVAILABLE]: 0,
      [MONITORING_EXCEPTION.POOR_PUNCTUALITY]: 0,
      [MONITORING_EXCEPTION.MISSING_IN_SELFIE]: 0,
    },
  };
}

export function summarizeMonitoringRows(rows = []) {
  const summary = emptyMonitoringSummary();
  summary.total = rows.length;
  for (const row of rows) {
    if (row.selfieStatus === 'uploaded') summary.selfiesUploaded += 1;
    if (row.selfieStatus === 'awaiting' || row.selfieStatus === 'missing') summary.awaitingUpload += 1;
    if (row.attentionRequired) summary.attentionRequired += 1;
    for (const ex of row.exceptions || []) {
      if (summary.byException[ex.code] != null) summary.byException[ex.code] += 1;
    }
  }
  return summary;
}

/**
 * Stamp Client Master `code` onto camp rows for Division / Client Code.
 * Uses normalized clientId keys and falls back to unique client name matches.
 */
export function attachClientCodesToMonitoringCamps(camps = [], clients = []) {
  const list = Array.isArray(camps) ? camps : [];
  if (!list.length) return list;

  const codeById = new Map();
  const codeByName = new Map();
  for (const client of clients || []) {
    const plain = client?.toObject ? client.toObject() : client;
    const id = normalizeClientId(plain?._id || plain?.id);
    const code = trim(plain?.code || plain?.clientCode).toUpperCase();
    if (!code) continue;
    if (id) codeById.set(id, code);
    const nameKey = normalizeClientNameKey(plain?.name);
    if (nameKey) {
      if (!codeByName.has(nameKey)) codeByName.set(nameKey, code);
      else if (codeByName.get(nameKey) !== code) codeByName.set(nameKey, ''); // ambiguous
    }
  }

  for (const camp of list) {
    const id = normalizeClientId(camp?.clientId);
    const fromId = id ? codeById.get(id) : '';
    const fromName = !fromId
      ? (codeByName.get(normalizeClientNameKey(camp?.clientName)) || '')
      : '';
    camp.clientCode = fromId || fromName || trim(camp?.clientCode).toUpperCase() || '';
  }
  return list;
}

function matchesFilter(row, filters = {}) {
  const client = trim(filters.client || filters.clientId || filters.clientName).toLowerCase();
  if (client) {
    const hay = `${row.clientId || ''} ${row.clientName || ''} ${row.clientCode || ''}`.toLowerCase();
    if (!hay.includes(client)) return false;
  }
  const programme = trim(filters.programme || filters.programName).toLowerCase();
  if (programme) {
    const hay = `${row.division || ''} ${row.clientCode || ''} ${row.programName || ''} ${row.campName || ''}`.toLowerCase();
    if (!hay.includes(programme)) return false;
  }
  const city = trim(filters.city).toLowerCase();
  if (city && !String(row.city || '').toLowerCase().includes(city)) return false;
  const hcw = trim(filters.hcw || filters.hcwContactId || filters.hcwName).toLowerCase();
  if (hcw) {
    const hay = `${row.hcwContactId || ''} ${row.hcwName || ''}`.toLowerCase();
    if (!hay.includes(hcw)) return false;
  }
  const attendance = trim(filters.attendance || filters.attendanceStatus).toLowerCase();
  if (attendance && attendance !== 'all' && row.attendanceStatus !== attendance) return false;
  const selfie = trim(filters.selfie || filters.selfieStatus).toLowerCase();
  if (selfie && selfie !== 'all' && row.selfieStatus !== selfie) return false;
  const location = trim(filters.location || filters.locationStatus).toLowerCase();
  if (location && location !== 'all' && row.locationStatus !== location) return false;
  return true;
}

function startTimeSortKey(row) {
  const mins = parseTimeToMinutes(row.scheduledStartTime);
  return mins == null ? 24 * 60 : mins;
}

/**
 * Project + filter + sort a camp list for the monitoring register.
 */
export function buildMonitoringPayload(camps = [], { now = new Date(), filters = {}, dateFrom = '', dateTo = '' } = {}) {
  const rows = [];
  for (const camp of camps) {
    if (!isMonitoringCohortCamp(camp, now, { dateFrom, dateTo })) continue;
    const row = projectCampMonitoring(camp, now);
    if (!matchesFilter(row, filters)) continue;
    rows.push(row);
  }
  rows.sort((a, b) => {
    const byDate = String(a.campDate || '').localeCompare(String(b.campDate || ''));
    if (byDate !== 0) return byDate;
    const byTime = startTimeSortKey(a) - startTimeSortKey(b);
    if (byTime !== 0) return byTime;
    return String(a.campId || '').localeCompare(String(b.campId || ''));
  });
  return {
    date: istTodayIso(now),
    dateFrom: dateFrom || istTodayIso(now),
    dateTo: dateTo || dateFrom || istTodayIso(now),
    summary: summarizeMonitoringRows(rows),
    rows,
  };
}
