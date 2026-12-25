import { randomBytes } from 'crypto';
import { AppError } from '../../utils/helpers.js';
import { idsEqual } from '../../utils/entityIds.js';
import { Asset } from '../assets/asset.model.js';
import { isUnderRepair } from '../assets/assetRepair.js';
import { CampOpsClient } from '../campOps/campOps.model.js';
import { DEVICE_BOOKING_DEFAULTS } from './deviceBooking.constants.js';
import { assertAssetBookableForClientGeo, isAssetOutOfUse } from './deviceBooking.eligibility.js';
import {
  assertSerialWindowFree,
  buildBookingUtcWindow,
  isActiveReservation,
} from './deviceBooking.calendar.js';
import { DeviceBookingReservation } from './deviceBooking.model.js';

function trimStr(value) {
  return value == null ? '' : String(value).trim();
}

function mintSoftLockToken() {
  return randomBytes(18).toString('base64url');
}

function normalizeRequirements(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const row of list) {
    const deviceMasterId = trimStr(row?.deviceMasterId || row?.deviceTypeId);
    const quantity = Math.floor(Number(row?.quantity ?? row?.qty ?? 0));
    if (!deviceMasterId || !Number.isFinite(quantity) || quantity < 1) {
      throw new AppError('Each requirement needs deviceMasterId and quantity ≥ 1', 400, 'VALIDATION_ERROR');
    }
    out.push({ deviceMasterId, quantity });
  }
  if (!out.length) {
    throw new AppError('At least one device type requirement is required', 400, 'VALIDATION_ERROR');
  }
  return out;
}

function normalizeClientHqIds(raw) {
  if (Array.isArray(raw)) {
    return raw.map((id) => trimStr(id)).filter(Boolean);
  }
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function publicReservationDto(row) {
  if (!row) return null;
  return {
    id: String(row._id),
    assetId: row.assetId ? String(row.assetId) : null,
    deviceMasterId: row.deviceMasterId ? String(row.deviceMasterId) : null,
    clientId: row.clientId ? String(row.clientId) : null,
    campId: row.campId ? String(row.campId) : null,
    campDate: row.campDate || '',
    startAt: row.startAt || null,
    endAt: row.endAt || null,
    startTime: row.startTime || '',
    endTime: row.endTime || '',
    status: row.status || '',
    softLockExpiresAt: row.softLockExpiresAt || null,
    softLockToken: row.softLockToken || '',
  };
}

/**
 * Eligible serials for one type, free for the requested window, stable sort by serial.
 */
export async function listFreeEligibleSerials({
  clientId,
  clientHqIds,
  deviceMasterId,
  campDate,
  startTime,
  endTime,
  campCityId = null,
  campDistrictId = null,
  memberDistrictIds = [],
  memberStateNames = [],
  memberCityNames = [],
  excludeAssetIds = [],
} = {}) {
  const assets = await Asset.find({
    deviceMasterId,
    isDeleted: false,
  });
  const exclude = new Set((excludeAssetIds || []).map(String));
  const free = [];

  for (const asset of assets || []) {
    if (exclude.has(String(asset._id))) continue;
    const gate = await assertAssetBookableForClientGeo({
      asset,
      clientId,
      clientHqIds,
      campCityId,
      campDistrictId,
      memberDistrictIds,
      memberStateNames,
      memberCityNames,
      requireCampCity: Boolean(campCityId),
    });
    if (!gate.eligible) continue;

    const slot = await assertSerialWindowFree({
      assetId: asset._id,
      campDate,
      startTime,
      endTime,
    });
    if (!slot.ok) continue;
    free.push(asset);
  }

  free.sort((a, b) => {
    const sa = String(a.serialNumber || '').localeCompare(String(b.serialNumber || ''), undefined, {
      numeric: true,
      sensitivity: 'base',
    });
    if (sa !== 0) return sa;
    return String(a._id).localeCompare(String(b._id));
  });

  return free;
}

/**
 * Auto-pick serials for type+qty and create soft_lock reservations under one token.
 */
export async function createSoftLockHold({
  clientId,
  clientHqIds = [],
  campDate,
  startTime,
  endTime,
  campCityId = null,
  campDistrictId = null,
  memberDistrictIds = [],
  memberStateNames = [],
  memberCityNames = [],
  requirements = [],
  holderId = null,
  softLockMinutes = DEVICE_BOOKING_DEFAULTS.softLockMinutes,
} = {}) {
  const cid = trimStr(clientId);
  if (!cid) throw new AppError('clientId is required', 400, 'VALIDATION_ERROR');

  const hqIds = normalizeClientHqIds(clientHqIds);
  const hasClientGeo = Boolean(
    hqIds.length
    || trimStr(campDistrictId)
    || (Array.isArray(memberDistrictIds) && memberDistrictIds.some((id) => trimStr(id)))
    || (Array.isArray(memberStateNames) && memberStateNames.some((name) => trimStr(name)))
    || (Array.isArray(memberCityNames) && memberCityNames.some((name) => trimStr(name))),
  );
  if (!hasClientGeo) {
    throw new AppError(
      'Set User Base State/City (or Client Territory) before booking devices',
      400,
      'CLIENT_GEO_REQUIRED',
    );
  }

  const client = await CampOpsClient.findOne({ _id: cid, isDeleted: false });
  if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');

  const built = buildBookingUtcWindow(campDate, startTime, endTime);
  if (!built.ok) {
    throw new AppError(built.message || 'Invalid booking window', 400, built.code || 'VALIDATION_ERROR');
  }

  const reqs = normalizeRequirements(requirements);
  const picked = [];
  const usedAssetIds = [];

  for (const req of reqs) {
    const free = await listFreeEligibleSerials({
      clientId: cid,
      clientHqIds: hqIds,
      deviceMasterId: req.deviceMasterId,
      campDate: String(campDate).slice(0, 10),
      startTime,
      endTime,
      campCityId,
      campDistrictId,
      memberDistrictIds,
      memberStateNames,
      memberCityNames,
      excludeAssetIds: usedAssetIds,
    });
    if (free.length < req.quantity) {
      throw new AppError(
        `Not enough free devices for type ${req.deviceMasterId}: need ${req.quantity}, found ${free.length}`,
        409,
        'INSUFFICIENT_SERIALS',
      );
    }
    const chosen = free.slice(0, req.quantity);
    for (const asset of chosen) {
      usedAssetIds.push(String(asset._id));
      picked.push({
        asset,
        deviceMasterId: req.deviceMasterId,
      });
    }
  }

  const token = mintSoftLockToken();
  const ttlMin = Number(softLockMinutes);
  const ttlMs = (Number.isFinite(ttlMin) && ttlMin > 0 ? ttlMin : DEVICE_BOOKING_DEFAULTS.softLockMinutes) * 60 * 1000;
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const nowIso = new Date().toISOString();
  const dateYmd = String(campDate).slice(0, 10);

  const created = [];
  for (const row of picked) {
    const reservation = await DeviceBookingReservation.create({
      assetId: row.asset._id,
      deviceMasterId: row.deviceMasterId,
      clientId: cid,
      clientMasterId: null,
      campId: null,
      campDate: dateYmd,
      startAt: built.startAt,
      endAt: built.endAt,
      startTime: trimStr(startTime),
      endTime: trimStr(endTime),
      status: 'soft_lock',
      softLockExpiresAt: expiresAt,
      softLockHolderId: holderId || null,
      softLockToken: token,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    created.push(reservation);
  }

  return {
    softLockToken: token,
    softLockExpiresAt: expiresAt,
    softLockMinutes: Number.isFinite(ttlMin) && ttlMin > 0 ? ttlMin : DEVICE_BOOKING_DEFAULTS.softLockMinutes,
    clientId: cid,
    clientHqIds: hqIds,
    campDate: dateYmd,
    campCityId: campCityId || null,
    startTime: trimStr(startTime),
    endTime: trimStr(endTime),
    startAt: built.startAt,
    endAt: built.endAt,
    reservations: created.map(publicReservationDto),
  };
}

async function loadActiveHoldByToken(token) {
  const softLockToken = trimStr(token);
  if (!softLockToken) {
    throw new AppError('softLockToken is required', 400, 'VALIDATION_ERROR');
  }
  const rows = await DeviceBookingReservation.find({
    softLockToken,
    status: 'soft_lock',
    isDeleted: false,
  });
  const now = Date.now();
  const active = (rows || []).filter((row) => isActiveReservation(row, now));
  if (!active.length) {
    throw new AppError('Soft lock not found or expired', 404, 'HOLD_NOT_FOUND');
  }
  return active;
}

/** A device can go for repair, or be marked lost, while a client is still filling in the booking form. */
export async function assertHeldDevicesAvailable(rows) {
  for (const row of rows || []) {
    const asset = await Asset.findOne({ _id: row.assetId, isDeleted: false });
    if (isUnderRepair(asset)) {
      throw new AppError(
        'A device in this booking has just gone for repair. Please choose your devices again.',
        409,
        'DEVICE_UNDER_REPAIR',
      );
    }
    if (isAssetOutOfUse(asset)) {
      throw new AppError(
        'A device in this booking is no longer available. Please choose your devices again.',
        409,
        'DEVICE_OUT_OF_USE',
      );
    }
  }
}

/**
 * Convert soft_lock → confirmed (camp bridge is Stage 4).
 */
export async function confirmSoftLockHold({ softLockToken, campId = null } = {}) {
  const rows = await loadActiveHoldByToken(softLockToken);
  const nowIso = new Date().toISOString();
  await assertHeldDevicesAvailable(rows);

  for (const row of rows) {
    const slot = await assertSerialWindowFree({
      assetId: row.assetId,
      campDate: row.campDate,
      startTime: row.startTime,
      endTime: row.endTime,
      excludeReservationId: row._id,
    });
    if (!slot.ok) {
      throw new AppError(
        slot.message || 'Device is no longer free for this window',
        409,
        slot.code || 'SLOT_CONFLICT',
      );
    }
  }

  const confirmed = [];
  for (const row of rows) {
    row.status = 'confirmed';
    row.softLockExpiresAt = null;
    row.softLockHolderId = null;
    if (campId) row.campId = campId;
    row.updatedAt = nowIso;
    await row.save();
    confirmed.push(row);
  }

  return {
    softLockToken: trimStr(softLockToken),
    status: 'confirmed',
    campId: campId || null,
    reservations: confirmed.map(publicReservationDto),
  };
}

/**
 * Release / cancel an active soft lock hold.
 */
export async function releaseSoftLockHold({ softLockToken, reason = '' } = {}) {
  const softLockTokenNorm = trimStr(softLockToken);
  if (!softLockTokenNorm) {
    throw new AppError('softLockToken is required', 400, 'VALIDATION_ERROR');
  }
  const rows = await DeviceBookingReservation.find({
    softLockToken: softLockTokenNorm,
    status: 'soft_lock',
    isDeleted: false,
  });
  if (!rows?.length) {
    throw new AppError('Soft lock not found', 404, 'HOLD_NOT_FOUND');
  }
  const nowIso = new Date().toISOString();
  const cancelled = [];
  for (const row of rows) {
    row.status = 'cancelled';
    row.cancelledAt = nowIso;
    row.cancelChannel = 'soft_lock_release';
    row.cancelReason = trimStr(reason) || 'Released soft lock';
    row.softLockExpiresAt = null;
    row.updatedAt = nowIso;
    await row.save();
    cancelled.push(row);
  }
  return {
    softLockToken: softLockTokenNorm,
    status: 'cancelled',
    reservations: cancelled.map(publicReservationDto),
  };
}

/**
 * Cancel confirmed (or soft_lock) reservations for a camp — frees serial slots.
 */
export async function cancelReservationsForCamp({ campId, reason = '', channel = 'camp_cancel' } = {}) {
  const id = trimStr(campId);
  if (!id) throw new AppError('campId is required', 400, 'VALIDATION_ERROR');
  const rows = await DeviceBookingReservation.find({
    campId: id,
    isDeleted: false,
    status: { $in: ['confirmed', 'soft_lock'] },
  });
  const nowIso = new Date().toISOString();
  const now = Date.now();
  const cancelled = [];
  for (const row of rows || []) {
    if (row.status === 'soft_lock' && !isActiveReservation(row, now)) continue;
    row.status = 'cancelled';
    row.cancelledAt = nowIso;
    row.cancelChannel = channel;
    row.cancelReason = trimStr(reason) || 'Camp cancelled';
    row.softLockExpiresAt = null;
    row.updatedAt = nowIso;
    await row.save();
    cancelled.push(row);
  }
  return {
    campId: id,
    cancelledCount: cancelled.length,
    reservations: cancelled.map(publicReservationDto),
  };
}

export { publicReservationDto, mintSoftLockToken, normalizeRequirements, idsEqual };
