import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { configurePersistence } from '../../store/persistence.js';
import { CampOpsClient } from '../campOps/campOps.model.js';
import { DeviceMaster } from '../devices/device.model.js';
import { HqMaster } from './hq.model.js';
import {
  ClientDeviceGeoGrant,
  DeviceEntitlement,
  DeviceProgrammeRequirement,
} from './deviceSchedule.model.js';
import {
  assertClientAllowsDeviceType,
  assertClientAllowsHqCity,
  replaceClientDeviceEntitlements,
  replaceClientDeviceGeoGrants,
} from './clientMapping.js';

describe('client device mapping (Phase 3)', () => {
  let dataDirectory;
  let client;
  let hq;
  let typeA;
  let typeB;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'client-map-'));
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
      CampOpsClient.deleteMany({}),
      HqMaster.deleteMany({}),
      DeviceMaster.deleteMany({}),
      ClientDeviceGeoGrant.deleteMany({}),
      DeviceEntitlement.deleteMany({}),
      DeviceProgrammeRequirement.deleteMany({}),
    ]);
    client = await CampOpsClient.create({ name: 'Acme', code: 'ACME', isActive: true });
    hq = await HqMaster.create({
      code: 'DEL',
      name: 'Delhi HQ',
      cityIds: ['city-del'],
      cityNames: ['Delhi'],
      isActive: true,
    });
    typeA = await DeviceMaster.create({ name: 'ECG', isActive: true });
    typeB = await DeviceMaster.create({ name: 'Ultrasound', isActive: true });
  });

  it('allows all when no grants/entitlements configured (legacy need-basis)', async () => {
    const geo = await assertClientAllowsHqCity(client._id, hq._id, 'city-del');
    const type = await assertClientAllowsDeviceType(client._id, typeA._id);
    assert.equal(geo.allowed, true);
    assert.equal(type.allowed, true);
  });

  it('replaces geo grants and enforces them', async () => {
    await replaceClientDeviceGeoGrants({
      clientId: client._id,
      grants: [{ hqId: hq._id, cityId: 'city-del', cityName: 'Delhi' }],
      actor: { _id: 'u1', email: 'ops@tylo.test' },
    });
    assert.equal((await assertClientAllowsHqCity(client._id, hq._id, 'city-del')).allowed, true);
    assert.equal((await assertClientAllowsHqCity(client._id, hq._id, 'city-other')).allowed, false);
  });

  it('replaces entitlements at device-type level', async () => {
    await replaceClientDeviceEntitlements({
      clientId: client._id,
      deviceMasterIds: [typeA._id],
      actor: { _id: 'u1' },
    });
    assert.equal((await assertClientAllowsDeviceType(client._id, typeA._id)).allowed, true);
    assert.equal((await assertClientAllowsDeviceType(client._id, typeB._id)).allowed, false);
  });

  it('blocks removing an entitlement still required by a programme', async () => {
    await replaceClientDeviceEntitlements({
      clientId: client._id,
      deviceMasterIds: [typeA._id],
      actor: { _id: 'u1' },
    });
    await DeviceProgrammeRequirement.create({
      clientId: client._id,
      clientMasterId: 'prog-1',
      deviceMasterId: typeA._id,
      qty: 1,
      mandatory: true,
      isActive: true,
    });
    await assert.rejects(
      () => replaceClientDeviceEntitlements({
        clientId: client._id,
        deviceMasterIds: [],
        actor: { _id: 'u1' },
      }),
      (err) => err?.code === 'ENTITLEMENT_IN_USE',
    );
  });

  it('programme requirements save by type+qty without entitlement gate', async () => {
    const { replaceProgrammeDeviceRequirements } = await import('./clientMapping.js');
    const rows = await replaceProgrammeDeviceRequirements({
      clientMasterId: 'prog-1',
      clientId: client._id,
      requirements: [
        { deviceMasterId: typeA._id, qty: 2, mandatory: true },
        { deviceMasterId: typeB._id, qty: 1, mandatory: true },
      ],
      actor: { _id: 'u1' },
    });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].qty, 2);
  });
});

