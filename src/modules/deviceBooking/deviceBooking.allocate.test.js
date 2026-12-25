import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { configurePersistence } from '../../store/persistence.js';
import { Asset } from '../assets/asset.model.js';
import { CampOpsClient } from '../campOps/campOps.model.js';
import { HqMaster } from '../deviceSchedule/hq.model.js';
import { ClientHq } from '../clientOne/clientHq.model.js';
import { getTypeAvailabilityCalendar } from './deviceBooking.availability.js';
import { DeviceBookingReservation } from './deviceBooking.model.js';
import {
  confirmSoftLockHold,
  createSoftLockHold,
  releaseSoftLockHold,
} from './deviceBooking.allocate.js';

describe('deviceBooking Stage 3 allocate + soft lock', () => {
  let dataDirectory;
  let client;
  let deviceBase;
  let clientHq;
  let assetA;
  let assetB;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'device-booking-alloc-'));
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
      HqMaster.deleteMany({}),
      ClientHq.deleteMany({}),
      DeviceBookingReservation.deleteMany({}),
    ]);

    client = await CampOpsClient.create({
      name: 'Alloc Client',
      code: 'ALC',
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
    assetA = await Asset.create({
      serialNumber: 'SN-BP-01',
      deviceMasterId: 'type-bp',
      deviceNameSnapshot: 'BP',
      status: 'Available',
      operationalHqId: deviceBase._id,
      bookingAllocationType: 'shared',
      bookingClientIds: [client._id],
      isDeleted: false,
    });
    assetB = await Asset.create({
      serialNumber: 'SN-BP-02',
      deviceMasterId: 'type-bp',
      deviceNameSnapshot: 'BP',
      status: 'Available',
      operationalHqId: deviceBase._id,
      bookingAllocationType: 'shared',
      bookingClientIds: [client._id],
      isDeleted: false,
    });
  });

  for (const agreementStatus of ['Lost/Stolen', 'Untraceable', 'End of Life']) {
    it(`never offers or confirms a machine marked ${agreementStatus} in Asset One`, async () => {
      const booking = {
        clientId: client._id,
        clientHqIds: [clientHq._id],
        campDate: '2026-12-20',
        startTime: '09:00',
        endTime: '11:00',
        requirements: [{ deviceMasterId: 'type-bp', quantity: 1 }],
      };
      const calendar = async () => (await getTypeAvailabilityCalendar({
        clientId: client._id, clientHqIds: [clientHq._id], deviceMasterId: 'type-bp',
        fromDate: '2026-12-21', toDate: '2026-12-21',
      })).days[0].available;
      const mark = (asset, status) => Asset.updateOne({ _id: asset._id }, { $set: { agreementStatus: status } });

      assert.equal(await calendar(), 2);
      const hold = await createSoftLockHold(booking);
      const heldId = hold.reservations[0].assetId;
      const [held, other] = String(assetA._id) === heldId ? [assetA, assetB] : [assetB, assetA];

      await mark(held, agreementStatus);
      assert.equal(await calendar(), 1);
      await assert.rejects(confirmSoftLockHold({ softLockToken: hold.softLockToken }), { code: 'DEVICE_OUT_OF_USE' });

      await mark(other, agreementStatus);
      assert.equal(await calendar(), 0);
      await assert.rejects(createSoftLockHold(booking), { code: 'INSUFFICIENT_SERIALS' });

      await mark(other, 'Tylo Office');
      assert.equal(await calendar(), 1);
    });
  }

  it('auto-picks serials and soft-locks the window', async () => {
    const hold = await createSoftLockHold({
      clientId: client._id,
      clientHqIds: [clientHq._id],
      campDate: '2026-12-20',
      startTime: '09:00',
      endTime: '13:00',
      campCityId: 'city-thane',
      requirements: [{ deviceMasterId: 'type-bp', quantity: 2 }],
      softLockMinutes: 2,
    });

    assert.ok(hold.softLockToken);
    assert.equal(hold.reservations.length, 2);
    assert.equal(hold.reservations.every((r) => r.status === 'soft_lock'), true);
    const serials = [String(assetA._id), String(assetB._id)].sort();
    const picked = hold.reservations.map((r) => r.assetId).sort();
    assert.deepEqual(picked, serials);
  });

  it('rejects when not enough free serials', async () => {
    await assert.rejects(
      () => createSoftLockHold({
        clientId: client._id,
        clientHqIds: [clientHq._id],
        campDate: '2026-12-20',
        startTime: '09:00',
        endTime: '13:00',
        campCityId: 'city-thane',
        requirements: [{ deviceMasterId: 'type-bp', quantity: 3 }],
      }),
      (err) => err?.code === 'INSUFFICIENT_SERIALS' || err?.statusCode === 409,
    );
  });

  it('confirm converts soft_lock to confirmed; release cancels', async () => {
    const hold = await createSoftLockHold({
      clientId: client._id,
      clientHqIds: [clientHq._id],
      campDate: '2026-12-21',
      startTime: '10:00',
      endTime: '12:00',
      campCityId: 'city-mumbai',
      requirements: [{ deviceMasterId: 'type-bp', quantity: 1 }],
    });

    const confirmed = await confirmSoftLockHold({ softLockToken: hold.softLockToken });
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.reservations[0].status, 'confirmed');

    const hold2 = await createSoftLockHold({
      clientId: client._id,
      clientHqIds: [clientHq._id],
      campDate: '2026-12-22',
      startTime: '10:00',
      endTime: '12:00',
      campCityId: 'city-mumbai',
      requirements: [{ deviceMasterId: 'type-bp', quantity: 1 }],
    });
    const released = await releaseSoftLockHold({ softLockToken: hold2.softLockToken });
    assert.equal(released.status, 'cancelled');
    assert.equal(released.reservations[0].status, 'cancelled');
  });

  it('blocks a second soft lock that conflicts with an active hold', async () => {
    await createSoftLockHold({
      clientId: client._id,
      clientHqIds: [clientHq._id],
      campDate: '2026-12-23',
      startTime: '09:00',
      endTime: '13:00',
      campCityId: 'city-thane',
      requirements: [{ deviceMasterId: 'type-bp', quantity: 2 }],
    });

    await assert.rejects(
      () => createSoftLockHold({
        clientId: client._id,
        clientHqIds: [clientHq._id],
        campDate: '2026-12-23',
        startTime: '12:00',
        endTime: '15:00',
        campCityId: 'city-thane',
        requirements: [{ deviceMasterId: 'type-bp', quantity: 1 }],
      }),
      (err) => err?.code === 'INSUFFICIENT_SERIALS' || err?.statusCode === 409,
    );
  });
});
