import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { configurePersistence } from '../../store/persistence.js';
import { Asset } from '../assets/asset.model.js';
import { CampOpsCamp, CampOpsClient } from '../campOps/campOps.model.js';
import { HqMaster } from '../deviceSchedule/hq.model.js';
import { ClientHq } from '../clientOne/clientHq.model.js';
import { DeviceBookingReservation } from './deviceBooking.model.js';
import { createSoftLockHold } from './deviceBooking.allocate.js';
import {
  confirmHoldAsCamp,
  releaseDeviceBookingForCamp,
} from './deviceBooking.campBridge.js';

describe('deviceBooking Stage 4 camp bridge', () => {
  let dataDirectory;
  let client;
  let deviceBase;
  let clientHq;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'device-booking-bridge-'));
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
      Asset.deleteMany({}),
      CampOpsClient.deleteMany({}),
      CampOpsCamp.deleteMany({}),
      HqMaster.deleteMany({}),
      ClientHq.deleteMany({}),
      DeviceBookingReservation.deleteMany({}),
    ]);

    client = await CampOpsClient.create({
      name: 'Bridge Client',
      code: 'BRG',
      isActive: true,
    });
    deviceBase = await HqMaster.create({
      code: 'THN',
      name: 'Thane Base',
      cityIds: ['city-thane', 'city-mumbai'],
      cityNames: ['Thane', 'Mumbai'],
      isActive: true,
    });
    clientHq = await ClientHq.create({
      clientId: client._id,
      code: 'BOM',
      name: 'Mumbai Client HQ',
      cityIds: ['city-thane', 'city-mumbai'],
      cityNames: ['Thane', 'Mumbai'],
      isActive: true,
    });
    await Asset.create({
      serialNumber: 'SN-GL-01',
      deviceMasterId: 'type-glu',
      deviceNameSnapshot: 'Glucometer',
      status: 'Available',
      operationalHqId: deviceBase._id,
      bookingAllocationType: 'shared',
      bookingClientIds: [client._id],
      isDeleted: false,
    });
  });

  it('confirm creates Pending Confirmation camp and binds serials', async () => {
    const hold = await createSoftLockHold({
      clientId: client._id,
      clientHqIds: [clientHq._id],
      campDate: '2026-12-28',
      startTime: '09:00',
      endTime: '13:00',
      campCityId: 'city-thane',
      requirements: [{ deviceMasterId: 'type-glu', quantity: 1 }],
    });

    const result = await confirmHoldAsCamp({
      softLockToken: hold.softLockToken,
      camp: {
        clientId: client._id,
        cityId: 'city-thane',
        city: 'Thane',
        doctorName: 'Dr Bridge',
        campaignType: 'Diagnostics',
      },
    });

    assert.equal(result.camp.status, 'pending_review');
    assert.equal(result.camp.lifecycleStage, 'request');
    assert.equal(result.camp.paymentSubmitStatus, 'payment_not_checked');
    assert.equal(result.camp.deviceAllocationStatus, 'complete');
    assert.equal(result.hold.status, 'confirmed');
    assert.equal(result.hold.reservations[0].campId, result.camp.id);

    const liveCamp = await CampOpsCamp.findOne({ _id: result.camp.id });
    assert.ok(liveCamp);
    assert.equal(liveCamp.deviceRequirementsSnapshot?.[0]?.quantity, 1);
  });

  it('camp cancel frees device-booking serials', async () => {
    const hold = await createSoftLockHold({
      clientId: client._id,
      clientHqIds: [clientHq._id],
      campDate: '2026-12-29',
      startTime: '10:00',
      endTime: '14:00',
      campCityId: 'city-mumbai',
      requirements: [{ deviceMasterId: 'type-glu', quantity: 1 }],
    });
    const result = await confirmHoldAsCamp({
      softLockToken: hold.softLockToken,
      camp: {
        clientId: client._id,
        cityId: 'city-mumbai',
        city: 'Mumbai',
      },
    });

    const freed = await releaseDeviceBookingForCamp(result.camp.id, {
      reason: 'Cancelled by Client',
      channel: 'camp_terminal',
    });
    assert.equal(freed.cancelledCount, 1);
    assert.equal(freed.reservations[0].status, 'cancelled');
  });
});
