import { idsEqual } from '../../utils/entityIds.js';
import { campWindowToUtcIso, expandWindowWithTurnaround, windowsOverlap } from '../deviceSchedule/timeWindows.js';
import {
  BOOKING_DAY_END_MINUTES,
  BOOKING_DAY_START_MINUTES,
  BOOKING_GAP_MINUTES,
} from './deviceBooking.constants.js';
import { assertAssetBookableForClient } from './deviceBooking.eligibility.js';
import { DeviceBookingReservation } from './deviceBooking.model.js';

function trimStr(value) {
  return value == null ? '' : String(value).trim();
}

function parseHmToMinutes(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || '').trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

function minutesToHm(total) {
  const hh = Math.floor(total / 60);
  const mm = total % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * Validate wall-clock window against operating hours (no min duration).
 */
export function assertBookingWallClockWindow({
  startTime,
  endTime,
  dayStartMinutes = BOOKING_DAY_START_MINUTES,
  dayEndMinutes = BOOKING_DAY_END_MINUTES,
} = {}) {
  const startMin = parseHmToMinutes(startTime);
  const endMin = parseHmToMinutes(endTime);
  if (startMin == null || endMin == null) {
    return { ok: false, code: 'INVALID_TIME', message: 'Start and end times must be HH:mm' };
  }
  if (endMin <= startMin) {
    return { ok: false, code: 'INVALID_RANGE', message: 'End time must be after start time (same day)' };
  }
  if (startMin < dayStartMinutes) {
    return {
      ok: false,
      code: 'BEFORE_DAY_OPEN',
      message: `Start time cannot be earlier than ${minutesToHm(dayStartMinutes)}`,
    };
  }
  if (endMin > dayEndMinutes) {
    return {
      ok: false,
      code: 'AFTER_DAY_CLOSE',
      message: `End time cannot be later than ${minutesToHm(dayEndMinutes)}`,
    };
  }
  return { ok: true, startMin, endMin };
}

export function buildBookingUtcWindow(campDate, startTime, endTime) {
  const wall = assertBookingWallClockWindow({ startTime, endTime });
  if (!wall.ok) return { ok: false, ...wall };
  const window = campWindowToUtcIso(campDate, startTime, endTime);
  if (!window) {
    return { ok: false, code: 'INVALID_DATE', message: 'Camp date is invalid' };
  }
  return { ok: true, ...window, startMin: wall.startMin, endMin: wall.endMin };
}

function isActiveReservation(row, now = Date.now()) {
  if (!row || row.isDeleted) return false;
  const status = String(row.status || '');
  if (status === 'cancelled') return false;
  if (status === 'confirmed') return true;
  if (status === 'soft_lock') {
    const exp = Date.parse(row.softLockExpiresAt || '');
    return Number.isFinite(exp) && exp > now;
  }
  return false;
}

export async function listActiveReservationsForAsset(assetId, { campDate = '' } = {}) {
  const filter = {
    assetId,
    isDeleted: false,
    status: { $in: ['confirmed', 'soft_lock'] },
  };
  if (campDate) filter.campDate = String(campDate).slice(0, 10);
  const rows = await DeviceBookingReservation.find(filter);
  const now = Date.now();
  return (rows || []).filter((row) => isActiveReservation(row, now));
}

/**
 * True if candidate overlaps an existing booking or its mandatory post-camp gap.
 * Existing [start, end) blocks through end+gap; candidate is not expanded.
 */
export function reservationConflictsWithGap(candidate, existing, gapMinutes = BOOKING_GAP_MINUTES) {
  const left = expandWindowWithTurnaround(candidate.startAt, candidate.endAt, 0);
  if (!left) return true;
  for (const row of existing || []) {
    const right = expandWindowWithTurnaround(row.startAt, row.endAt, gapMinutes);
    if (!right) continue;
    if (windowsOverlap(left.startMs, left.endMs, right.startMs, right.endMs)) return true;
  }
  return false;
}

export async function assertSerialWindowFree({
  assetId,
  campDate,
  startTime,
  endTime,
  excludeReservationId = null,
  gapMinutes = BOOKING_GAP_MINUTES,
} = {}) {
  const built = buildBookingUtcWindow(campDate, startTime, endTime);
  if (!built.ok) return built;

  const existing = await listActiveReservationsForAsset(assetId, { campDate });
  const filtered = excludeReservationId
    ? existing.filter((row) => !idsEqual(row._id, excludeReservationId))
    : existing;

  if (reservationConflictsWithGap(
    { startAt: built.startAt, endAt: built.endAt },
    filtered,
    gapMinutes,
  )) {
    return {
      ok: false,
      code: 'SLOT_CONFLICT',
      message: 'Device is not free for this window (including the 1-hour gap)',
    };
  }
  return {
    ok: true,
    startAt: built.startAt,
    endAt: built.endAt,
    startMin: built.startMin,
    endMin: built.endMin,
  };
}

/**
 * Day cell aggregates for one device type at an HQ for a client.
 * available = eligible serials with zero active bookings that day
 * booked = eligible serials with ≥1 active booking that day
 */
export function summarizeDayAvailability(eligibleAssets, reservationsByAssetId) {
  let available = 0;
  let booked = 0;
  for (const asset of eligibleAssets || []) {
    const id = String(asset._id);
    const rows = reservationsByAssetId.get(id) || [];
    if (rows.length) booked += 1;
    else available += 1;
  }
  const total = available + booked;
  let tone = 'none';
  if (total > 0) {
    if (available === 0) tone = 'full';
    else if (booked === 0) tone = 'open';
    else tone = 'partial';
  }
  return { total, available, booked, tone };
}

export async function loadReservationsByAssetIds(assetIds, campDate) {
  const ids = (assetIds || []).map(String).filter(Boolean);
  const map = new Map(ids.map((id) => [id, []]));
  if (!ids.length || !campDate) return map;
  const rows = await DeviceBookingReservation.find({
    campDate: String(campDate).slice(0, 10),
    isDeleted: false,
    status: { $in: ['confirmed', 'soft_lock'] },
  });
  const now = Date.now();
  for (const row of rows || []) {
    if (!isActiveReservation(row, now)) continue;
    const aid = String(row.assetId || '');
    if (!map.has(aid)) continue;
    map.get(aid).push(row);
  }
  return map;
}

/**
 * Filter asset list to those bookable for client + HQ.
 */
export function filterEligibleAssets(assets, { clientId, hqId }) {
  return (assets || []).filter((asset) => {
    const result = assertAssetBookableForClient({
      asset,
      clientId,
      hqId,
      requireHq: true,
    });
    return result.eligible;
  });
}

export { parseHmToMinutes, minutesToHm, isActiveReservation, trimStr };
