import { idsEqual } from '../../utils/entityIds.js';
import { GeoCity } from '../geo/geo.model.js';
import { HqMaster } from '../deviceSchedule/hq.model.js';
import { ClientHq } from '../clientOne/clientHq.model.js';

function trimStr(value) {
  return value == null ? '' : String(value).trim();
}

function normalizeCityIdList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const id = trimStr(raw);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

/** Intersection of two city-id lists (case-insensitive). */
export function coveringCityOverlap(aIds, bIds) {
  const left = normalizeCityIdList(aIds);
  const right = normalizeCityIdList(bIds);
  if (!left.length || !right.length) return [];
  const rightKeys = new Set(right.map((id) => id.toLowerCase()));
  return left.filter((id) => rightKeys.has(id.toLowerCase()));
}

export function hasCoveringCityOverlap(aIds, bIds) {
  return coveringCityOverlap(aIds, bIds).length > 0;
}

export function cityInCoveringSet(cityId, coveringIds) {
  const cid = trimStr(cityId);
  if (!cid) return false;
  return normalizeCityIdList(coveringIds).some((id) => idsEqual(id, cid));
}

export async function loadDeviceBase(baseId) {
  if (!baseId) return null;
  return HqMaster.findOne({ _id: baseId, isDeleted: false, isActive: true });
}

export async function loadClientHqsByIds(ids = []) {
  const list = (ids || []).map(String).filter(Boolean);
  if (!list.length) return [];
  const rows = await ClientHq.find({ isDeleted: false, isActive: true });
  return (rows || []).filter((row) => list.some((id) => idsEqual(row._id, id)));
}

/**
 * Explicit city ids stored on territories (no district expansion).
 */
export function unionClientHqCoveringCities(clientHqs = []) {
  const out = [];
  const seen = new Set();
  for (const hq of clientHqs || []) {
    for (const id of normalizeCityIdList(hq.cityIds)) {
      const key = id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(id);
    }
  }
  return out;
}

function unionDistrictIds(clientHqs = []) {
  const out = [];
  const seen = new Set();
  for (const hq of clientHqs || []) {
    for (const raw of Array.isArray(hq.districtIds) ? hq.districtIds : []) {
      const id = trimStr(raw);
      if (!id) continue;
      const key = id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(id);
    }
  }
  return out;
}

/**
 * Effective covering cities = explicit cities ∪ all cities under linked districts.
 */
export async function resolveClientTerritoryCityIds(clientHqs = []) {
  const out = [];
  const seen = new Set();
  const push = (id) => {
    const value = trimStr(id);
    if (!value) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(value);
  };

  for (const id of unionClientHqCoveringCities(clientHqs)) push(id);

  const districtIds = unionDistrictIds(clientHqs);
  if (districtIds.length) {
    const cities = await GeoCity.find({
      isDeleted: false,
      isActive: true,
      districtId: { $in: districtIds },
    });
    for (const city of cities || []) push(city._id);
  }

  return out;
}

/**
 * Device base ↔ Client Territory geo gate.
 * Returns overlap city ids, or empty if no match / missing masters.
 */
export async function resolveDeviceClientGeoOverlap({
  deviceBaseId,
  clientHqIds = [],
} = {}) {
  const base = await loadDeviceBase(deviceBaseId);
  if (!base) {
    return {
      ok: false,
      reason: 'DEVICE_BASE_MISSING',
      overlapCityIds: [],
      deviceBase: null,
      clientHqs: [],
    };
  }
  const clientHqs = await loadClientHqsByIds(clientHqIds);
  if (!clientHqs.length) {
    return {
      ok: false,
      reason: 'CLIENT_HQ_MISSING',
      overlapCityIds: [],
      deviceBase: base,
      clientHqs: [],
    };
  }
  const clientCities = await resolveClientTerritoryCityIds(clientHqs);
  const overlapCityIds = coveringCityOverlap(base.cityIds, clientCities);
  return {
    ok: overlapCityIds.length > 0,
    reason: overlapCityIds.length ? 'OVERLAP' : 'NO_CITY_OVERLAP',
    overlapCityIds,
    deviceBase: base,
    clientHqs,
  };
}

/**
 * Camp city must sit in the Device base ∩ Client Territory overlap.
 */
export function assertCampCityInOverlap(campCityId, overlapCityIds) {
  const cityId = trimStr(campCityId);
  if (!cityId) {
    return { ok: false, reason: 'CAMP_CITY_REQUIRED' };
  }
  if (!cityInCoveringSet(cityId, overlapCityIds)) {
    return { ok: false, reason: 'CAMP_CITY_OUTSIDE_OVERLAP' };
  }
  return { ok: true, reason: 'CAMP_CITY_OK' };
}

export { normalizeCityIdList, trimStr };
