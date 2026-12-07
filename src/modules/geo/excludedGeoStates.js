/**
 * Union territories Tylo One does not operate in — excluded from geo masters,
 * zone maps, and all State / District pickers.
 */
export const EXCLUDED_GEO_STATE_NAMES = Object.freeze([
  'Andaman and Nicobar Islands',
  'Dadra and Nagar Haveli and Daman and Diu',
  'Lakshadweep',
]);

const EXCLUDED_KEYS = new Set(
  EXCLUDED_GEO_STATE_NAMES.map((name) => normalizeGeoStateKey(name)),
);

export function normalizeGeoStateKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '');
}

export function isExcludedGeoStateName(value) {
  const key = normalizeGeoStateKey(value);
  if (!key) return false;
  if (EXCLUDED_KEYS.has(key)) return true;
  // Short / legacy aliases
  if (key === 'andaman' || key === 'andamannicobar' || key === 'andamannicobarislands') return true;
  if (key === 'lakshadweep' || key === 'laccadive') return true;
  if (
    key === 'dadraandnagarhaveli'
    || key === 'damananddiu'
    || key === 'dnhdd'
    || key === 'dadraandnagarhavelianddamananddiu'
  ) {
    return true;
  }
  return false;
}

/** Strip excluded states and their districts/cities from a bundled geo seed payload. */
export function filterExcludedFromGeoSeedPayload(payload = {}) {
  const states = (payload.states || []).filter(
    (row) => !isExcludedGeoStateName(row?.name),
  );
  const keepStateIds = new Set(states.map((row) => String(row._id)));
  const districts = (payload.districts || []).filter((row) => {
    if (isExcludedGeoStateName(row?.stateName)) return false;
    const stateId = String(row?.stateId || '');
    return !stateId || keepStateIds.has(stateId);
  });
  const keepDistrictIds = new Set(districts.map((row) => String(row._id)));
  const cities = (payload.cities || []).filter((row) => {
    if (isExcludedGeoStateName(row?.stateName)) return false;
    const stateId = String(row?.stateId || '');
    if (stateId && !keepStateIds.has(stateId)) return false;
    const districtId = String(row?.districtId || '');
    if (districtId && !keepDistrictIds.has(districtId)) return false;
    return true;
  });

  return {
    ...payload,
    states,
    districts,
    cities,
    meta: {
      ...(payload.meta || {}),
      counts: {
        states: states.length,
        districts: districts.length,
        cities: cities.length,
      },
      excludedStates: [...EXCLUDED_GEO_STATE_NAMES],
    },
  };
}
