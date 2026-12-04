import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { configurePersistence } from '../../store/persistence.js';
import { HqMaster } from './hq.model.js';
import { Asset } from '../assets/asset.model.js';
import { AssetLocationVerification, AssetOperationalTransfer } from './deviceSchedule.model.js';
import { verifyAssetPhysicalLocation, transferAssetOperationalGeo } from './locationVerification.js';
import { assertAssetEligibleForAutoAllocation } from './allocationEligibility.js';
import { evaluateLogisticsReadiness } from './logisticsReadinessPort.js';

describe('deviceSchedule HQ-pool allocation eligibility', () => {
  let dataDirectory;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'device-schedule-'));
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
    await Asset.deleteMany({});
    await AssetLocationVerification.deleteMany({});
    await AssetOperationalTransfer.deleteMany({});
  });

  it('excludes Assigned status even with matching HQ', async () => {
    const hq = await HqMaster.create({
      code: 'PNQ',
      name: 'Pune HQ',
      cityIds: ['city-pune'],
      cityNames: ['Pune'],
      isActive: true,
    });
    const asset = await Asset.create({
      status: 'Assigned',
      operationalHqId: hq._id,
      assignedCityId: 'city-pune',
      serialNumber: 'SN-ASSIGNED-1',
      scheduleVersion: 0,
    });

    const result = await assertAssetEligibleForAutoAllocation({
      asset: await Asset.findOne({ _id: asset._id }),
      bookingHqId: hq._id,
    });
    assert.equal(result.eligible, false);
    assert.ok(result.reasons.includes('STATUS_NOT_ALLOCATABLE'));
  });

  it('allows Available + matching HQ without city or verification', async () => {
    const hq = await HqMaster.create({
      code: 'BOM',
      name: 'Mumbai HQ',
      cityIds: ['city-bom'],
      isActive: true,
    });
    const asset = await Asset.create({
      status: 'Available',
      operationalHqId: hq._id,
      serialNumber: 'SN-OK-1',
      scheduleVersion: 0,
    });

    const result = await assertAssetEligibleForAutoAllocation({
      asset: await Asset.findOne({ _id: asset._id }),
      bookingHqId: hq._id,
      bookingCityId: 'city-bom',
    });
    assert.equal(result.eligible, true);
    assert.ok(!result.reasons?.length);
  });

  it('rejects HQ mismatch', async () => {
    const hqA = await HqMaster.create({
      code: 'A',
      name: 'HQ A',
      isActive: true,
    });
    const hqB = await HqMaster.create({
      code: 'B',
      name: 'HQ B',
      isActive: true,
    });
    const asset = await Asset.create({
      status: 'Available',
      operationalHqId: hqA._id,
      serialNumber: 'SN-MISMATCH-1',
    });

    const result = await assertAssetEligibleForAutoAllocation({
      asset: await Asset.findOne({ _id: asset._id }),
      bookingHqId: hqB._id,
    });
    assert.equal(result.eligible, false);
    assert.ok(result.reasons.includes('OPERATIONAL_HQ_MISMATCH'));
  });

  it('still revokes verification on operational transfer (API retained)', async () => {
    const hqA = await HqMaster.create({
      code: 'A',
      name: 'HQ A',
      cityIds: ['c-a'],
      isActive: true,
    });
    const hqB = await HqMaster.create({
      code: 'B',
      name: 'HQ B',
      cityIds: ['c-b'],
      isActive: true,
    });
    const asset = await Asset.create({
      status: 'Available',
      operationalHqId: hqA._id,
      assignedCityId: 'c-a',
      serialNumber: 'SN-MOVE-1',
    });
    await verifyAssetPhysicalLocation({
      assetId: asset._id,
      hqId: hqA._id,
      cityId: 'c-a',
      actor: { _id: 'u1' },
    });

    await transferAssetOperationalGeo({
      assetId: asset._id,
      toHqId: hqB._id,
      toCityId: 'c-b',
      reason: 'Relocate for camps',
      actor: { _id: 'u1', email: 'ops@tylo.test' },
    });

    const readiness = await evaluateLogisticsReadiness({
      assetId: asset._id,
      requiredHqId: hqB._id,
      requiredCityId: 'c-b',
    });
    assert.equal(readiness.ready, false);
    assert.equal(readiness.reason, 'LOCATION_VERIFICATION_INVALID');

    // Allocate gate no longer depends on verification — HQ match alone is enough.
    const after = await assertAssetEligibleForAutoAllocation({
      asset: await Asset.findOne({ _id: asset._id }),
      bookingHqId: hqB._id,
    });
    assert.equal(after.eligible, true);
  });

  it('allows HQ-only transfer without city', async () => {
    const hq = await HqMaster.create({
      code: 'DEL',
      name: 'Delhi HQ',
      cityIds: ['city-del'],
      isActive: true,
    });
    const asset = await Asset.create({
      status: 'Available',
      serialNumber: 'SN-HQ-ONLY',
    });
    const { asset: updated } = await transferAssetOperationalGeo({
      assetId: asset._id,
      toHqId: hq._id,
      toCityId: '',
      reason: 'HQ pool assign',
      actor: { _id: 'u1' },
    });
    assert.equal(String(updated.operationalHqId), String(hq._id));
    assert.equal(updated.assignedCityId || '', '');
  });
});
