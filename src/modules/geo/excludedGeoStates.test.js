import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EXCLUDED_GEO_STATE_NAMES,
  filterExcludedFromGeoSeedPayload,
  isExcludedGeoStateName,
} from './excludedGeoStates.js';

describe('excluded geo states (out-of-ops UTs)', () => {
  it('recognises Andaman, Lakshadweep, and Dadra/Daman aliases', () => {
    assert.equal(isExcludedGeoStateName('Andaman and Nicobar Islands'), true);
    assert.equal(isExcludedGeoStateName('Lakshadweep'), true);
    assert.equal(isExcludedGeoStateName('Dadra and Nagar Haveli and Daman and Diu'), true);
    assert.equal(isExcludedGeoStateName('Dadra & Nagar Haveli and Daman & Diu'), true);
    assert.equal(isExcludedGeoStateName('Maharashtra'), false);
  });

  it('strips excluded states and dependent rows from seed payload', () => {
    const filtered = filterExcludedFromGeoSeedPayload({
      states: [
        { _id: 'st_andaman', name: 'Andaman and Nicobar Islands' },
        { _id: 'st_mh', name: 'Maharashtra' },
        { _id: 'st_ld', name: 'Lakshadweep' },
        { _id: 'st_dnh', name: 'Dadra and Nagar Haveli and Daman and Diu' },
      ],
      districts: [
        { _id: 'd1', stateId: 'st_andaman', stateName: 'Andaman and Nicobar Islands', name: 'Nicobar' },
        { _id: 'd2', stateId: 'st_mh', stateName: 'Maharashtra', name: 'Thane' },
      ],
      cities: [
        { _id: 'c1', stateId: 'st_andaman', districtId: 'd1', stateName: 'Andaman and Nicobar Islands', name: 'Port Blair' },
        { _id: 'c2', stateId: 'st_mh', districtId: 'd2', stateName: 'Maharashtra', name: 'Thane' },
      ],
    });

    assert.equal(filtered.states.length, 1);
    assert.equal(filtered.states[0].name, 'Maharashtra');
    assert.equal(filtered.districts.length, 1);
    assert.equal(filtered.districts[0].name, 'Thane');
    assert.equal(filtered.cities.length, 1);
    assert.equal(filtered.cities[0].name, 'Thane');
    assert.deepEqual(filtered.meta.excludedStates, [...EXCLUDED_GEO_STATE_NAMES]);
  });
});
