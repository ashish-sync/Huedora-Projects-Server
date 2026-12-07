import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GeoCity, GeoDistrict, GeoPinCode, GeoState, GeoZone } from './geo.model.js';
import { ensureGeoZoneSeed } from './geo.zones.seed.js';
import { DISTRICT_SUPPLEMENTS_BY_STATE } from './geo.districtSupplements.js';
import {
  EXCLUDED_GEO_STATE_NAMES,
  filterExcludedFromGeoSeedPayload,
  isExcludedGeoStateName,
} from './excludedGeoStates.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_PATH = path.resolve(__dirname, 'seed/india-geo.json');

function readGeoSeedPayload() {
  if (!fs.existsSync(SEED_PATH)) {
    return { error: 'SEED_MISSING', path: SEED_PATH };
  }
  const raw = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
  return { payload: filterExcludedFromGeoSeedPayload(raw) };
}

function stampGeoRows(rows, now = new Date().toISOString()) {
  return (rows || []).map((row) => ({
    ...row,
    createdAt: row.createdAt || now,
    updatedAt: row.updatedAt || now,
    isDeleted: false,
    isActive: row.isActive !== false,
  }));
}

async function writeGeoSeedPayload(payload) {
  const now = new Date().toISOString();
  await GeoState._write(stampGeoRows(payload.states, now));
  await GeoDistrict._write(stampGeoRows(payload.districts, now));
  await GeoCity._write(stampGeoRows(payload.cities, now));
  if ((await GeoPinCode.countDocuments({})) === 0) {
    await GeoPinCode._write([]);
  }
  return payload.meta?.counts || {
    states: payload.states?.length || 0,
    districts: payload.districts?.length || 0,
    cities: payload.cities?.length || 0,
  };
}

async function geoMasterLooksComplete() {
  const { payload, error } = readGeoSeedPayload();
  if (error) return true;

  const expected = payload.meta?.counts || {};
  const [states, districts, cities, zones] = await Promise.all([
    GeoState.countDocuments({ isDeleted: false }),
    GeoDistrict.countDocuments({ isDeleted: false }),
    GeoCity.countDocuments({ isDeleted: false }),
    GeoZone.countDocuments({ isDeleted: false }),
  ]);

  return (
    states >= (expected.states || 33) &&
    districts >= Math.floor((expected.districts || 680) * 0.95) &&
    // Exact city floor so city-master additions (e.g. Diamond Harbour) reseed on boot
    cities >= (expected.cities || 0) &&
    zones >= 6
  );
}

/**
 * Soft-delete out-of-ops UTs (Andaman, Lakshadweep, Dadra/Daman) and their
 * districts / cities / PIN rows so they never appear in pickers.
 */
export async function purgeExcludedGeoLocations() {
  const now = new Date().toISOString();
  const stateIds = new Set();
  let stateCount = 0;
  let districtCount = 0;
  let cityCount = 0;
  let pinCount = 0;

  const states = await GeoState.find({ isDeleted: false });
  for (const row of states || []) {
    if (!isExcludedGeoStateName(row.name)) continue;
    stateIds.add(String(row._id));
    row.isDeleted = true;
    row.isActive = false;
    row.updatedAt = now;
    await row.save();
    stateCount += 1;
  }

  const districtIds = new Set();
  const districts = await GeoDistrict.find({ isDeleted: false });
  for (const row of districts || []) {
    const hit = stateIds.has(String(row.stateId || ''))
      || isExcludedGeoStateName(row.stateName);
    if (!hit) continue;
    districtIds.add(String(row._id));
    row.isDeleted = true;
    row.isActive = false;
    row.updatedAt = now;
    await row.save();
    districtCount += 1;
  }

  const cities = await GeoCity.find({ isDeleted: false });
  for (const row of cities || []) {
    const hit = stateIds.has(String(row.stateId || ''))
      || districtIds.has(String(row.districtId || ''))
      || isExcludedGeoStateName(row.stateName);
    if (!hit) continue;
    row.isDeleted = true;
    row.isActive = false;
    row.updatedAt = now;
    await row.save();
    cityCount += 1;
  }

  const pins = await GeoPinCode.find({ isDeleted: false });
  for (const row of pins || []) {
    const hit = stateIds.has(String(row.stateId || ''))
      || districtIds.has(String(row.districtId || ''))
      || isExcludedGeoStateName(row.stateName);
    if (!hit) continue;
    row.isDeleted = true;
    row.isActive = false;
    row.updatedAt = now;
    await row.save();
    pinCount += 1;
  }

  if (stateCount || districtCount || cityCount || pinCount) {
    console.log(
      `[geo] Purged excluded locations: ${stateCount} states, ${districtCount} districts, ${cityCount} cities, ${pinCount} PIN codes`,
    );
  }

  return {
    states: stateCount,
    districts: districtCount,
    cities: cityCount,
    pinCodes: pinCount,
    excludedNames: [...EXCLUDED_GEO_STATE_NAMES],
  };
}

/**
 * Load India geography masters once from the bundled seed
 * (dr5hn CSC states/cities + open India districts). PIN codes stay empty.
 */
export async function ensureGeoSeed() {
  if (await geoMasterLooksComplete()) {
    const states = await GeoState.countDocuments({ isDeleted: false });
    return { seeded: false, states };
  }

  const { payload, error, path: seedPath } = readGeoSeedPayload();
  if (error) {
    console.warn('[geo] Seed file missing:', seedPath);
    return { seeded: false, error };
  }

  const existingStates = await GeoState.countDocuments({ isDeleted: false });
  if (existingStates > 0) {
    console.log('[geo] Incomplete geo master detected — reloading from bundled seed');
    return forceReseedGeoMasters();
  }

  const counts = await writeGeoSeedPayload(payload);
  console.log(
    `[geo] Seeded India masters: ${counts.states} states, ${counts.districts} districts, ${counts.cities} cities (PIN codes empty)`
  );
  await ensureGeoZoneSeed();
  return { seeded: true, counts };
}

/**
 * Overwrite states, districts, cities, and zones from the bundled seed.
 * Preserves admin-entered PIN code mappings.
 */
export async function forceReseedGeoMasters() {
  const { payload, error, path: seedPath } = readGeoSeedPayload();
  if (error) {
    throw new Error(`Geo seed file missing: ${seedPath}`);
  }

  const pinCodes = await GeoPinCode.find({ isDeleted: false });
  const counts = await writeGeoSeedPayload(payload);
  const purged = await purgeExcludedGeoLocations();
  const zoneResult = await ensureGeoZoneSeed({ force: true });
  console.log(
    `[geo] Force-reseeded India masters: ${counts.states} states, ${counts.districts} districts, ${counts.cities} cities; ${zoneResult.zones} zones; ${pinCodes.length} PIN codes preserved`
  );
  return {
    reseeded: true,
    counts,
    purged,
    zones: zoneResult.zones,
    pinCodesPreserved: pinCodes.length,
    sourcedAt: payload.meta?.sourcedAt || null,
  };
}

/** Add districts missing from the bundled seed (e.g. Delhi revenue districts for PIN import). */
export async function ensureDistrictSupplements() {
  let added = 0;
  for (const [stateKey, supplements] of Object.entries(DISTRICT_SUPPLEMENTS_BY_STATE)) {
    const state = await GeoState.findOne({
      isDeleted: false,
      name: new RegExp(`^${stateKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
    });
    if (!state) continue;

    for (const entry of supplements) {
      const existing = await GeoDistrict.findOne({
        isDeleted: false,
        stateId: state._id,
        name: entry.name,
      });
      if (existing) continue;

      await GeoDistrict.create({
        stateId: state._id,
        stateName: state.name,
        name: entry.name,
        isActive: true,
        isDeleted: false,
        source: 'geo-district-supplement',
      });
      added += 1;
    }
  }

  if (added > 0) {
    console.log(`[geo] Added ${added} supplemental district(s) for PIN import`);
  }
  return { added };
}

/** Ensure zone master exists even when geo states were seeded earlier. */
export async function ensureGeoMasters() {
  await ensureGeoSeed();
  await purgeExcludedGeoLocations();
  await ensureDistrictSupplements();
  await ensureGeoZoneSeed();
}
