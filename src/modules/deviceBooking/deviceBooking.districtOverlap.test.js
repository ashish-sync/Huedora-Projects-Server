import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { configurePersistence } from '../../store/persistence.js';
import { GeoCity, GeoDistrict, GeoState } from '../geo/geo.model.js';
import {
  resolveClientCoverageDistrictIds,
  resolveDeviceClientCoverageOverlap,
} from './deviceBooking.geo.js';
import { assertAssetBookableForClientGeo } from './deviceBooking.eligibility.js';

describe('device booking Covering Districts + Clients/programmes match', () => {
  let dataDirectory;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'device-district-'));
    configurePersistence({ backend: 'file', dataDirectory });
  });

  after(() => {
    try {
      fs.rmSync(dataDirectory, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  beforeEach(async () => {
    await Promise.all([
      GeoState.deleteMany({}),
      GeoDistrict.deleteMany({}),
      GeoCity.deleteMany({}),
    ]);
  });

  it('matches Asset Covering Districts to User Base state coverage', async () => {
    await GeoState.create({ _id: 'st-br', name: 'Bihar', isActive: true });
    await GeoDistrict.create({ _id: 'd-arwal', name: 'Arwal', stateId: 'st-br', isActive: true });
    await GeoDistrict.create({ _id: 'd-patna', name: 'Patna', stateId: 'st-br', isActive: true });
    await GeoCity.create({
      _id: 'c-arwal',
      name: 'Arwal Town',
      districtId: 'd-arwal',
      stateId: 'st-br',
      isActive: true,
    });

    const clientDistricts = await resolveClientCoverageDistrictIds({
      memberStateNames: ['Bihar'],
    });
    assert.ok(clientDistricts.includes('d-arwal'));
    assert.ok(clientDistricts.includes('d-patna'));

    const asset = {
      status: 'Available',
      bookingAllocationType: 'shared',
      bookingClientIds: ['client-a'],
      operationalStateIds: ['st-br'],
      operationalDistrictIds: ['d-arwal'],
      isDeleted: false,
    };

    const geo = await resolveDeviceClientCoverageOverlap({
      asset,
      memberStateNames: ['Bihar'],
    });
    assert.equal(geo.ok, true);
    assert.equal(geo.reason, 'DISTRICT_OVERLAP');
    assert.deepEqual(geo.overlapDistrictIds, ['d-arwal']);

    const eligible = await assertAssetBookableForClientGeo({
      asset,
      clientId: 'client-a',
      memberStateNames: ['Bihar'],
    });
    assert.equal(eligible.eligible, true);

    const blockedClient = await assertAssetBookableForClientGeo({
      asset,
      clientId: 'client-other',
      memberStateNames: ['Bihar'],
    });
    assert.equal(blockedClient.eligible, false);
    assert.ok(blockedClient.reasons.includes('CLIENT_NOT_AUTHORISED'));
  });

  it('matches camp PIN district directly to Asset Covering Districts', async () => {
    const asset = {
      status: 'Available',
      bookingAllocationType: 'general',
      bookingClientIds: [],
      operationalDistrictIds: ['d-thane'],
      isDeleted: false,
    };
    const geo = await resolveDeviceClientCoverageOverlap({
      asset,
      campDistrictId: 'd-thane',
    });
    assert.equal(geo.ok, true);
    assert.deepEqual(geo.overlapDistrictIds, ['d-thane']);
  });
});
