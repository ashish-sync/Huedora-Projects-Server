import { idsEqual } from '../../utils/entityIds.js';
import { GeoCity, GeoDistrict, GeoState } from '../geo/geo.model.js';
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
 * Cities covered by selected Asset One districts (or all districts in a state).
 */
export async function resolveDeviceCoveringCityIdsFromDistricts(districtIds = []) {
  const ids = normalizeCityIdList(districtIds);
  if (!ids.length) return [];
  const cities = await GeoCity.find({
    isDeleted: false,
    isActive: true,
    districtId: { $in: ids },
  });
  return normalizeCityIdList((cities || []).map((row) => row._id));
}

function assetOperationalStateIds(asset = null) {
  const fromList = normalizeCityIdList(asset?.operationalStateIds);
  if (fromList.length) return fromList;
  const single = trimStr(asset?.operationalStateId);
  return single ? [single] : [];
}

/**
 * Cities covered by Asset One State selection(s) (all districts in those states).
 */
export async function resolveDeviceCoveringCityIdsFromState(stateId) {
  return resolveDeviceCoveringCityIdsFromStates(
    Array.isArray(stateId) ? stateId : [stateId],
  );
}

export async function resolveDeviceCoveringCityIdsFromStates(stateIds = []) {
  const ids = normalizeCityIdList(stateIds);
  if (!ids.length) return [];
  const districts = await GeoDistrict.find({
    stateId: { $in: ids },
    isDeleted: false,
    isActive: true,
  });
  const districtIds = (districts || []).map((row) => String(row._id)).filter(Boolean);
  return resolveDeviceCoveringCityIdsFromDistricts(districtIds);
}

/**
 * Device covering cities: prefer selected districts, else whole State(s), else legacy HQ base.
 */
export async function resolveDeviceCoveringCityIds(asset = null, deviceBaseId = null) {
  const selectedDistrictIds = normalizeCityIdList(asset?.operationalDistrictIds);
  if (selectedDistrictIds.length) {
    return resolveDeviceCoveringCityIdsFromDistricts(selectedDistrictIds);
  }
  const stateIds = assetOperationalStateIds(asset);
  if (stateIds.length) {
    return resolveDeviceCoveringCityIdsFromStates(stateIds);
  }
  const baseId = trimStr(deviceBaseId) || trimStr(asset?.operationalHqId);
  const base = await loadDeviceBase(baseId);
  return normalizeCityIdList(base?.cityIds);
}

/** Intersection of two district-id lists. */
export function coveringDistrictOverlap(aIds, bIds) {
  return coveringCityOverlap(aIds, bIds);
}

/**
 * Client-side covering districts from camp PIN district, User Base state/city,
 * and optional Client Territory rows.
 */
export async function resolveClientCoverageDistrictIds({
  clientHqIds = [],
  campDistrictId = null,
  memberDistrictIds = [],
  memberStateNames = [],
  memberCityNames = [],
} = {}) {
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

  push(campDistrictId);
  for (const id of normalizeCityIdList(memberDistrictIds)) push(id);

  const clientHqs = await loadClientHqsByIds(clientHqIds);
  for (const id of unionDistrictIds(clientHqs)) push(id);

  const cityNames = (memberCityNames || [])
    .map((name) => trimStr(name).toLowerCase())
    .filter(Boolean);
  if (cityNames.length) {
    const cities = await GeoCity.find({ isDeleted: false, isActive: true });
    const wanted = new Set(cityNames);
    for (const city of cities || []) {
      if (wanted.has(String(city.name || '').trim().toLowerCase())) {
        push(city.districtId);
      }
    }
  }

  const stateNames = (memberStateNames || [])
    .map((name) => trimStr(name).toLowerCase())
    .filter(Boolean);
  if (stateNames.length) {
    const states = await GeoState.find({ isDeleted: false, isActive: true });
    const wanted = new Set(stateNames);
    const stateIds = (states || [])
      .filter((row) => wanted.has(String(row.name || '').trim().toLowerCase()))
      .map((row) => String(row._id));
    if (stateIds.length) {
      const districts = await GeoDistrict.find({
        isDeleted: false,
        isActive: true,
        stateId: { $in: stateIds },
      });
      for (const row of districts || []) push(row._id);
    }
  }

  return out;
}

/**
 * Asset Covering Districts ∩ Client/User/Camp districts.
 * Falls back to legacy Device base ↔ Client Territory city overlap.
 */
export async function resolveDeviceClientCoverageOverlap({
  asset = null,
  deviceBaseId = null,
  clientHqIds = [],
  campDistrictId = null,
  memberDistrictIds = [],
  memberStateNames = [],
  memberCityNames = [],
} = {}) {
  const assetDistrictIds = normalizeCityIdList(asset?.operationalDistrictIds);
  if (assetDistrictIds.length) {
    const clientDistrictIds = await resolveClientCoverageDistrictIds({
      clientHqIds,
      campDistrictId,
      memberDistrictIds,
      memberStateNames,
      memberCityNames,
    });
    if (!clientDistrictIds.length) {
      return {
        ok: false,
        reason: 'CLIENT_GEO_REQUIRED',
        overlapCityIds: [],
        overlapDistrictIds: [],
        deviceBase: null,
        clientHqs: [],
      };
    }
    const overlapDistrictIds = coveringDistrictOverlap(assetDistrictIds, clientDistrictIds);
    if (!overlapDistrictIds.length) {
      return {
        ok: false,
        reason: 'NO_DISTRICT_OVERLAP',
        overlapCityIds: [],
        overlapDistrictIds: [],
        deviceBase: null,
        clientHqs: [],
      };
    }
    const overlapCityIds = await resolveDeviceCoveringCityIdsFromDistricts(overlapDistrictIds);
    return {
      ok: true,
      reason: 'DISTRICT_OVERLAP',
      overlapCityIds,
      overlapDistrictIds,
      deviceBase: null,
      clientHqs: [],
    };
  }

  return resolveDeviceClientGeoOverlap({
    deviceBaseId: deviceBaseId || asset?.operationalHqId,
    clientHqIds,
    asset,
  });
}

/**
 * Device coverage ↔ Client Territory geo gate (legacy city overlap).
 * Prefers Asset State/District city expansion; falls back to Device / HCW Base.
 */
export async function resolveDeviceClientGeoOverlap({
  deviceBaseId,
  clientHqIds = [],
  asset = null,
} = {}) {
  const stateIds = assetOperationalStateIds(asset);
  const hasDistricts = normalizeCityIdList(asset?.operationalDistrictIds).length > 0;
  const hasState = stateIds.length > 0 || hasDistricts;
  const baseId = trimStr(deviceBaseId) || trimStr(asset?.operationalHqId);
  const base = hasState ? null : await loadDeviceBase(baseId);
  const deviceCities = await resolveDeviceCoveringCityIds(asset, baseId);

  if (!hasState && !base) {
    return {
      ok: false,
      reason: 'DEVICE_BASE_MISSING',
      overlapCityIds: [],
      deviceBase: null,
      clientHqs: [],
    };
  }
  if (!deviceCities.length) {
    return {
      ok: false,
      reason: hasState ? 'STATE_DISTRICTS_EMPTY' : 'DEVICE_BASE_MISSING',
      overlapCityIds: [],
      deviceBase: base,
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
  const overlapCityIds = coveringCityOverlap(deviceCities, clientCities);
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
