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
 * Day cells for a device type for a client.
 * Eligibility = status + Clients/programmes allocation + Covering Districts overlap
 * (User Base state/city, camp district, or Client Territory).
 */
export async function getTypeAvailabilityCalendar({
  clientId,
  clientHqIds = [],
  deviceMasterId,
  fromDate,
  toDate,
  campCityId = null,
  campDistrictId = null,
  memberDistrictIds = [],
  memberStateNames = [],
  memberCityNames = [],
}) {
  const cid = trimStr(clientId);
  const typeId = trimStr(deviceMasterId);
  const from = trimStr(fromDate).slice(0, 10);
  const to = trimStr(toDate).slice(0, 10);
  const hqIds = Array.isArray(clientHqIds)
    ? clientHqIds.map((id) => String(id || '').trim()).filter(Boolean)
    : String(clientHqIds || '').split(',').map((s) => s.trim()).filter(Boolean);

  if (!cid) throw new AppError('clientId is required', 400, 'VALIDATION_ERROR');
  if (!typeId) throw new AppError('deviceMasterId is required', 400, 'VALIDATION_ERROR');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw new AppError('fromDate and toDate must be YYYY-MM-DD', 400, 'VALIDATION_ERROR');
  }

  const hasClientGeo = Boolean(
    hqIds.length
    || trimStr(campDistrictId)
    || (Array.isArray(memberDistrictIds) && memberDistrictIds.some((id) => trimStr(id)))
    || (Array.isArray(memberStateNames) && memberStateNames.some((name) => trimStr(name)))
    || (Array.isArray(memberCityNames) && memberCityNames.some((name) => trimStr(name))),
  );
  if (!hasClientGeo) {
    throw new AppError(
      'Set User Base State/City (or Client Territory) before checking device availability',
      400,
      'CLIENT_GEO_REQUIRED',
    );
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
      campDistrictId,
      memberDistrictIds,
      memberStateNames,
      memberCityNames,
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
