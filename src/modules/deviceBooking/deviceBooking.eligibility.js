import { idsEqual } from '../../utils/entityIds.js';
import { isUnderRepair } from '../assets/assetRepair.js';
import {
  BOOKABLE_ASSET_STATUSES,
  BOOKING_ALLOCATION_TYPES,
  BOOKING_ALLOCATION_TYPE_LIST,
  DEVICE_BOOKING_DEFAULTS,
  NON_BOOKABLE_ASSET_STATUSES,
  OUT_OF_USE_ASSET_STATUSES,
} from './deviceBooking.constants.js';

function trimStr(value) {
  return value == null ? '' : String(value).trim();
}

function normalizeIdList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const id = trimStr(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function normalizeBookingAllocationType(raw) {
  const value = trimStr(raw).toLowerCase();
  if (BOOKING_ALLOCATION_TYPE_LIST.includes(value)) return value;
  return DEVICE_BOOKING_DEFAULTS.allocationType;
}

/**
 * Asset status may appear on the Client One booking calendar.
 */
export function isAssetStatusBookable(status) {
  const s = trimStr(status);
  if (!s) return false;
  if (BOOKABLE_ASSET_STATUSES.some((ok) => ok.toLowerCase() === s.toLowerCase())) {
    return true;
  }
  if (NON_BOOKABLE_ASSET_STATUSES.some((bad) => bad.toLowerCase() === s.toLowerCase())) {
    return false;
  }
  return false;
}

/** Lost, untraceable or end of life in Asset One, whatever the lifecycle status still says. */
export function isAssetOutOfUse(asset) {
  const status = trimStr(asset?.agreementStatus).toLowerCase();
  return OUT_OF_USE_ASSET_STATUSES.some((s) => s.toLowerCase() === status);
}

/**
 * Explicit client authorisation on a serial.
 * - general + empty clients → any clientId (legacy open pool)
 * - general + clients → only listed (multi-select from Program Config)
 * - shared + empty clients → nobody
 * - shared + clients → only listed
 * - dedicated → exactly the assigned client (first/only id)
 */
export function isClientAuthorisedForAsset(asset, clientId) {
  const cid = trimStr(clientId);
  if (!cid || !asset) return false;

  const type = normalizeBookingAllocationType(asset.bookingAllocationType);
  const allowed = normalizeIdList(asset.bookingClientIds);

  if (type === BOOKING_ALLOCATION_TYPES.GENERAL) {
    if (!allowed.length) return true;
    return allowed.some((id) => idsEqual(id, cid));
  }
  if (type === BOOKING_ALLOCATION_TYPES.DEDICATED) {
    return allowed.length === 1 && idsEqual(allowed[0], cid);
  }
  // shared
  if (!allowed.length) return false;
  return allowed.some((id) => idsEqual(id, cid));
}

/**
 * Serial visibility for booking (allocation + status + optional Device base).
 * Geo overlap (Device base covering cities ∩ Client HQ covering cities) is applied
 * separately via assertAssetBookableForClientGeo when Client HQ mapping is present.
 */
export function assertAssetBookableForClient({
  asset,
  clientId,
  hqId = null,
  requireHq = true,
  /** When true, skip same-id HQ match (use covering-city overlap instead). */
  useCoveringCityOverlap = false,
} = {}) {
  const reasons = [];
  if (!asset || asset.isDeleted) {
    return { eligible: false, reasons: ['ASSET_MISSING'] };
  }
  if (!isAssetStatusBookable(asset.status)) {
    reasons.push('STATUS_NOT_BOOKABLE');
  }
  if (isUnderRepair(asset)) {
    reasons.push('UNDER_REPAIR');
  }
  if (isAssetOutOfUse(asset)) {
    reasons.push('OUT_OF_USE');
  }
  if (requireHq) {
    const hasState = Boolean(
      trimStr(asset.operationalStateId)
      || (Array.isArray(asset.operationalStateIds) && asset.operationalStateIds.some((id) => trimStr(id))),
    );
    const hasDistricts = Array.isArray(asset.operationalDistrictIds)
      && asset.operationalDistrictIds.some((id) => trimStr(id));
    const hasHq = Boolean(trimStr(asset.operationalHqId));
    if (!hasState && !hasDistricts && !hasHq) {
      reasons.push('DEVICE_BASE_MISSING');
    } else if (
      !useCoveringCityOverlap
      && !hasState
      && !hasDistricts
      && hqId
      && hasHq
      && !idsEqual(asset.operationalHqId, hqId)
    ) {
      reasons.push('DEVICE_BASE_MISMATCH');
    }
  }
  if (!isClientAuthorisedForAsset(asset, clientId)) {
    reasons.push('CLIENT_NOT_AUTHORISED');
  }
  return {
    eligible: reasons.length === 0,
    reasons,
    allocationType: normalizeBookingAllocationType(asset.bookingAllocationType),
  };
}

/**
 * Full gate: status + allocation (Clients / programmes) + Covering Districts overlap
 * with User Base / camp / Client Territory. Optional camp city must sit in overlap cities.
 */
export async function assertAssetBookableForClientGeo({
  asset,
  clientId,
  clientHqIds = [],
  campCityId = null,
  campDistrictId = null,
  memberDistrictIds = [],
  memberStateNames = [],
  memberCityNames = [],
  requireCampCity = false,
} = {}) {
  const base = assertAssetBookableForClient({
    asset,
    clientId,
    requireHq: true,
    useCoveringCityOverlap: true,
  });
  if (!base.eligible) return { ...base, overlapCityIds: [] };

  const {
    resolveDeviceClientCoverageOverlap,
    assertCampCityInOverlap,
  } = await import('./deviceBooking.geo.js');
  const geo = await resolveDeviceClientCoverageOverlap({
    asset,
    deviceBaseId: asset.operationalHqId,
    clientHqIds,
    campDistrictId,
    memberDistrictIds,
    memberStateNames,
    memberCityNames,
  });
  if (!geo.ok) {
    return {
      eligible: false,
      reasons: [...base.reasons, geo.reason || 'NO_CITY_OVERLAP'],
      allocationType: base.allocationType,
      overlapCityIds: [],
    };
  }

  if (requireCampCity || campCityId) {
    const campGate = assertCampCityInOverlap(campCityId, geo.overlapCityIds);
    if (!campGate.ok) {
      return {
        eligible: false,
        reasons: [...base.reasons, campGate.reason],
        allocationType: base.allocationType,
        overlapCityIds: geo.overlapCityIds,
      };
    }
  }

  return {
    eligible: true,
    reasons: [],
    allocationType: base.allocationType,
    overlapCityIds: geo.overlapCityIds,
  };
}

/**
 * Validate / normalise allocation payload before save.
 * Enforces: general / shared may be 0..n clients; dedicated must have exactly one.
 */
export function normalizeBookingAllocationPayload({
  bookingAllocationType,
  bookingClientIds,
} = {}) {
  const type = normalizeBookingAllocationType(bookingAllocationType);
  let clients = normalizeIdList(bookingClientIds);

  if (type === BOOKING_ALLOCATION_TYPES.DEDICATED) {
    if (clients.length === 0) {
      return {
        ok: false,
        error: 'Dedicated allocation requires exactly one client',
        code: 'DEDICATED_CLIENT_REQUIRED',
      };
    }
    if (clients.length > 1) {
      clients = [clients[0]];
    }
  }
  // general / shared: 0..n clients (multi-select from Program Config)

  return {
    ok: true,
    bookingAllocationType: type,
    bookingClientIds: clients,
  };
}

export {
  normalizeIdList,
};
