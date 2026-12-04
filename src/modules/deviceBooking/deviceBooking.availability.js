import { AppError } from '../../utils/helpers.js';
import { Asset } from '../assets/asset.model.js';
import {
  loadReservationsByAssetIds,
  summarizeDayAvailability,
  assertBookingWallClockWindow,
  buildBookingUtcWindow,
} from './deviceBooking.calendar.js';
import { assertAssetBookableForClientGeo } from './deviceBooking.eligibility.js';

function trimStr(value) {
  return value == null ? '' : String(value).trim();
}

function eachDateInclusive(fromYmd, toYmd) {
  const out = [];
  const start = Date.parse(`${fromYmd}T00:00:00.000Z`);
  const end = Date.parse(`${toYmd}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return out;
  for (let t = start; t <= end; t += 24 * 60 * 60 * 1000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * Day cells for a device type for a client + their Client HQ mapping.
 * Eligibility = status + allocation + Device base covering cities ∩ Client HQ cities.
 */
export async function getTypeAvailabilityCalendar({
  clientId,
  clientHqIds = [],
  deviceMasterId,
  fromDate,
  toDate,
  campCityId = null,
}) {
  const cid = trimStr(clientId);
  const typeId = trimStr(deviceMasterId);
  const from = trimStr(fromDate).slice(0, 10);
  const to = trimStr(toDate).slice(0, 10);
  const hqIds = Array.isArray(clientHqIds)
    ? clientHqIds.map((id) => String(id || '').trim()).filter(Boolean)
    : String(clientHqIds || '').split(',').map((s) => s.trim()).filter(Boolean);

  if (!cid) throw new AppError('clientId is required', 400, 'VALIDATION_ERROR');
  if (!hqIds.length) {
    throw new AppError('clientHqIds are required (Client One user Client HQ mapping)', 400, 'VALIDATION_ERROR');
  }
  if (!typeId) throw new AppError('deviceMasterId is required', 400, 'VALIDATION_ERROR');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw new AppError('fromDate and toDate must be YYYY-MM-DD', 400, 'VALIDATION_ERROR');
  }

  const assets = await Asset.find({
    deviceMasterId: typeId,
    isDeleted: false,
  });

  const eligible = [];
  for (const asset of assets || []) {
    const gate = await assertAssetBookableForClientGeo({
      asset,
      clientId: cid,
      clientHqIds: hqIds,
      campCityId,
      requireCampCity: Boolean(campCityId),
    });
    if (gate.eligible) eligible.push(asset);
  }

  const assetIds = eligible.map((a) => a._id);
  const days = eachDateInclusive(from, to);
  const cells = [];

  for (const campDate of days) {
    const byAsset = await loadReservationsByAssetIds(assetIds, campDate);
    const summary = summarizeDayAvailability(eligible, byAsset);
    cells.push({
      date: campDate,
      ...summary,
    });
  }

  return {
    clientId: cid,
    clientHqIds: hqIds,
    deviceMasterId: typeId,
    fromDate: from,
    toDate: to,
    campCityId: campCityId || null,
    eligibleSerialCount: eligible.length,
    days: cells,
  };
}

/**
 * Probe whether a wall-clock window is valid (hours only) — Stage 2 helper.
 */
export function validateRequestedWindow({ campDate, startTime, endTime }) {
  const wall = assertBookingWallClockWindow({ startTime, endTime });
  if (!wall.ok) {
    throw new AppError(wall.message, 400, wall.code);
  }
  const built = buildBookingUtcWindow(campDate, startTime, endTime);
  if (!built.ok) {
    throw new AppError(built.message, 400, built.code);
  }
  return built;
}
