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
import { LogisticsProduct } from '../logistics/logistics.model.js';
import {
  assertClientAllowsDeviceType,
  assertClientAllowsHqCity,
  listDeviceTypeOptions,
  listDeviceMasterIdsForType,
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
      LogisticsProduct.deleteMany({}),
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

  it('lists one Device type option per product code even when many serials exist', async () => {
    const product = await LogisticsProduct.create({
      code: 'CON0003',
      name: 'Contour Plus',
      isActive: true,
      isDeleted: false,
    });
    await DeviceMaster.create({
      name: 'Contour Plus',
      productId: product._id,
      serialNumber: 'SN-1',
      isActive: true,
    });
    await DeviceMaster.create({
      name: 'Contour Plus',
      productId: product._id,
      serialNumber: 'SN-2',
      isActive: true,
    });
    await DeviceMaster.create({
      name: 'Contour Plus',
      productId: product._id,
      serialNumber: 'SN-3',
      isActive: true,
    });

    const options = await listDeviceTypeOptions();
    const contour = options.filter((row) => row.code === 'CON0003' || row.name === 'Contour Plus');
    assert.equal(contour.length, 1);
    assert.equal(contour[0].label, 'Contour Plus (CON0003)');

    const family = await listDeviceMasterIdsForType(contour[0]._id);
    assert.equal(family.length, 3);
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

  it('bookable programmes for one Glucometer serial appear on every serial of that product', async () => {
    const { CampOpsClientMaster } = await import('../campOps/campOps.model.js');
    const {
      replaceProgrammeDeviceRequirements,
      listBookableClientsForDeviceType,
    } = await import('./clientMapping.js');

    await CampOpsClient.updateOne(
      { _id: client._id },
      { $set: { name: 'Tiger Pharma' } },
    );

    const product = await LogisticsProduct.create({
      code: 'MD001',
      name: 'Glucometer',
      isActive: true,
      isDeleted: false,
    });
    const serialA = await DeviceMaster.create({
      name: 'Glucometer',
      productId: product._id,
      serialNumber: 'SN-A',
      isActive: true,
    });
    const serialB = await DeviceMaster.create({
      name: 'Glucometer',
      productId: product._id,
      serialNumber: 'SN-B',
      isActive: true,
    });
    await CampOpsClientMaster.create({
      _id: 'prog-tiger',
      clientId: client._id,
      clientName: 'Tiger Pharma',
      programName: 'Bone Health',
      campName: 'HCW',
      isDeleted: false,
    });
    await replaceProgrammeDeviceRequirements({
      clientMasterId: 'prog-tiger',
      clientId: client._id,
      requirements: [{ deviceMasterId: serialA._id, qty: 1, mandatory: true }],
      actor: { _id: 'u1' },
    });

    const forA = await listBookableClientsForDeviceType(serialA._id);
    const forB = await listBookableClientsForDeviceType(serialB._id);
    assert.equal(forA.length, 1);
    assert.equal(forB.length, 1);
    assert.equal(forA[0].clientId, String(client._id));
    assert.equal(forB[0].clientId, String(client._id));
    assert.match(forB[0].label, /Tiger Pharma/);
  });
});

