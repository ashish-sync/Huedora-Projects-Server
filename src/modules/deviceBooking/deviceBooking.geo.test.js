import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { configurePersistence } from '../../store/persistence.js';
import { HqMaster } from '../deviceSchedule/hq.model.js';
import { ClientHq } from '../clientOne/clientHq.model.js';
import { GeoCity } from '../geo/geo.model.js';
import {
  assertCampCityInOverlap,
  coveringCityOverlap,
  resolveDeviceClientGeoOverlap,
} from './deviceBooking.geo.js';
import { assertAssetBookableForClientGeo } from './deviceBooking.eligibility.js';

describe('deviceBooking geo — Device base ↔ Client Territory', () => {
  let dataDirectory;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'device-booking-geo-'));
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
    await HqMaster.deleteMany({});
    await ClientHq.deleteMany({});
    await GeoCity.deleteMany({});
  });

  it('computes covering city overlap', () => {
    const overlap = coveringCityOverlap(
      ['thane', 'mumbai', 'palghar', 'navi-mumbai'],
      ['Thane', 'Navi Mumbai', 'Mumbai'],
    );
    // idsEqual / case: our overlap is case-insensitive on string ids
    assert.equal(overlap.length, 2); // thane + mumbai (navi-mumbai !== navi mumbai without normalization)
  });

  it('matches Device base Thane with Client HQ Mumbai when cities overlap', async () => {
    const deviceBase = await HqMaster.create({
      code: 'THN',
      name: 'Thane Base',
      cityIds: ['city-thane', 'city-mumbai', 'city-palghar', 'city-navi'],
      cityNames: ['Thane', 'Mumbai', 'Palghar', 'Navi Mumbai'],
      isActive: true,
    });
    const clientHq = await ClientHq.create({
      clientId: 'client-a',
      code: 'BOM',
      name: 'Mumbai Client HQ',
      cityIds: ['city-thane', 'city-navi', 'city-mumbai'],
      cityNames: ['Thane', 'Navi Mumbai', 'Mumbai'],
      isActive: true,
    });

    const geo = await resolveDeviceClientGeoOverlap({
      deviceBaseId: deviceBase._id,
      clientHqIds: [clientHq._id],
    });
    assert.equal(geo.ok, true);
    assert.equal(geo.overlapCityIds.length, 3);

    const campOk = assertCampCityInOverlap('city-thane', geo.overlapCityIds);
    assert.equal(campOk.ok, true);
    const campBad = assertCampCityInOverlap('city-rewari', geo.overlapCityIds);
    assert.equal(campBad.ok, false);
  });

  it('assertAssetBookableForClientGeo requires overlap and camp city', async () => {
    const deviceBase = await HqMaster.create({
      code: 'THN2',
      name: 'Thane Base 2',
      cityIds: ['city-thane', 'city-mumbai'],
      isActive: true,
    });
    const clientHq = await ClientHq.create({
      clientId: 'client-a',
      code: 'BOM2',
      name: 'Mumbai HQ 2',
      cityIds: ['city-mumbai', 'city-thane'],
      isActive: true,
    });
    const asset = {
      _id: 'asset-1',
      status: 'Available',
      operationalHqId: deviceBase._id,
      bookingAllocationType: 'general',
      bookingClientIds: [],
      isDeleted: false,
    };

    const ok = await assertAssetBookableForClientGeo({
      asset,
      clientId: 'client-a',
      clientHqIds: [clientHq._id],
      campCityId: 'city-mumbai',
      requireCampCity: true,
    });
    assert.equal(ok.eligible, true);

    const noCamp = await assertAssetBookableForClientGeo({
      asset,
      clientId: 'client-a',
      clientHqIds: [clientHq._id],
      campCityId: 'city-other',
      requireCampCity: true,
    });
    assert.equal(noCamp.eligible, false);
    assert.ok(noCamp.reasons.includes('CAMP_CITY_OUTSIDE_OVERLAP'));
  });

  it('expands Client Territory districts into covering cities for overlap', async () => {
    await GeoCity.create({
      _id: 'city-thane',
      name: 'Thane',
      districtId: 'dist-thane',
      isActive: true,
    });
    await GeoCity.create({
      _id: 'city-kalyan',
      name: 'Kalyan',
      districtId: 'dist-thane',
      isActive: true,
    });
    await GeoCity.create({
      _id: 'city-other',
      name: 'Other',
      districtId: 'dist-other',
      isActive: true,
    });

    const deviceBase = await HqMaster.create({
      code: 'THN3',
      name: 'Thane Base 3',
      cityIds: ['city-thane', 'city-kalyan', 'city-other'],
      isActive: true,
    });
    const territory = await ClientHq.create({
      clientId: 'client-a',
      code: 'THN-T',
      name: 'Thane Territory',
      districtIds: ['dist-thane'],
      districtNames: ['Thane'],
      cityIds: [],
      cityNames: [],
      isActive: true,
    });

    const geo = await resolveDeviceClientGeoOverlap({
      deviceBaseId: deviceBase._id,
      clientHqIds: [territory._id],
    });
    assert.equal(geo.ok, true);
    assert.equal(geo.overlapCityIds.length, 2);
    assert.ok(geo.overlapCityIds.some((id) => String(id) === 'city-thane'));
    assert.ok(geo.overlapCityIds.some((id) => String(id) === 'city-kalyan'));
    assert.ok(!geo.overlapCityIds.some((id) => String(id) === 'city-other'));
  });
});
