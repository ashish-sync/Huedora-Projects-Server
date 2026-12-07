import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configurePersistence } from '../../store/persistence.js';
import { HqMaster } from './hq.model.js';
import { Asset } from '../assets/asset.model.js';
import { DeviceMaster } from '../devices/device.model.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import {
  AssetLocationVerification,
  DeviceAllocationBatch,
  DeviceLock,
  DeviceReservation,
  DeviceScheduleOutbox,
} from './deviceSchedule.model.js';
import { transferAssetOperationalGeo } from './locationVerification.js';
import {
  createLockBatch,
  confirmLockBatch,
  expireStaleLocks,
  releaseCampDeviceAllocations,
  listConfirmedReservationsForCamp,
} from './reservationLedger.js';
import {
  applyCampScheduleChangeAtomically,
  assertCampApproveDeviceReady,
  finalizeCampTerminalWithDeviceRelease,
} from './campDeviceCoordinator.js';
import { sweepPendingCampReservationSla } from './sla.js';
import { requireMongoTransactionsForScheduling } from './deviceSchedule.config.js';
import { runSchedulingAtomic } from './schedulingTx.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(__dirname, 'reservationLedger.concurrency.worker.js');

describe('deviceSchedule V1.1 reservation ledger + V1.2 camp coordinator', () => {
  let dataDirectory;
  let hq;
  let deviceMaster;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'device-ledger-'));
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
      HqMaster.deleteMany({}),
      Asset.deleteMany({}),
      DeviceMaster.deleteMany({}),
      CampOpsCamp.deleteMany({}),
      AssetLocationVerification.deleteMany({}),
      DeviceAllocationBatch.deleteMany({}),
      DeviceLock.deleteMany({}),
      DeviceReservation.deleteMany({}),
      DeviceScheduleOutbox.deleteMany({}),
    ]);
    hq = await HqMaster.create({
      code: 'DEL',
      name: 'Delhi HQ',
      cityIds: ['city-del'],
      cityNames: ['Delhi'],
      isActive: true,
    });
    deviceMaster = await DeviceMaster.create({
      name: 'ECG Cart',
      schedule: { turnaroundMinutes: 30, maxCampsPerDay: 2 },
    });
  });

  async function seedEligibleAsset(serial, overrides = {}) {
    // HQ-pool model: Available + operational HQ is enough (no city/verify gate).
    const asset = await Asset.create({
      status: 'Available',
      operationalHqId: hq._id,
      serialNumber: serial,
      deviceMasterId: deviceMaster._id,
      scheduleVersion: 0,
      ...overrides,
    });
    return Asset.findOne({ _id: asset._id });
  }

  async function seedCamp(overrides = {}) {
    return CampOpsCamp.create({
      campId: `CAMP-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      status: 'pending_review',
      lifecycleStage: 'request',
      campDate: '2026-12-15',
      startTime: '10:00',
      endTime: '12:00',
      hqId: hq._id,
      cityId: 'city-del',
      serviceModelCanonical: 'hcw_and_device',
      serviceModelMappingStatus: 'mapped',
      deviceAllocationStatus: 'pending',
      deviceRequirementsSnapshot: [
        { deviceMasterId: deviceMaster._id, qty: 1, mandatory: true },
      ],
      isDeleted: false,
      ...overrides,
    });
  }

  const window = {
    startAt: '2026-12-15T04:30:00.000Z', // 10:00 IST
    endAt: '2026-12-15T06:30:00.000Z', // 12:00 IST
  };

  it('locks and confirms a multi-device batch atomically with camp status', async () => {
    const a1 = await seedEligibleAsset('SN-L1');
    const a2 = await seedEligibleAsset('SN-L2');
    const camp = await seedCamp({
      deviceRequirementsSnapshot: [
        { deviceMasterId: deviceMaster._id, qty: 1, mandatory: true },
        { deviceMasterId: deviceMaster._id, qty: 1, mandatory: true },
      ],
    });

    const locked = await createLockBatch({
      campId: camp._id,
      lines: [
        { deviceMasterId: deviceMaster._id, assetId: a1._id },
        { deviceMasterId: deviceMaster._id, assetId: a2._id },
      ],
      ...window,
      clientRequestId: 'req-multi-1',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      actor: { _id: 'u1', email: 'ops@tylo.test' },
    });
    assert.equal(locked.idempotent, false);
    assert.equal(locked.locks.length, 2);

    const confirmed = await confirmLockBatch({
      batchId: locked.batch._id,
      clientRequestId: 'req-multi-1-confirm',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      serviceModel: 'hcw_and_device',
      actor: { _id: 'u1', email: 'ops@tylo.test' },
      campPatch: camp.toObject(),
    });
    assert.equal(confirmed.reservations.length, 2);

    const updatedCamp = await CampOpsCamp.findOne({ _id: camp._id });
    assert.equal(updatedCamp.deviceAllocationStatus, 'complete');
    await assertCampApproveDeviceReady(updatedCamp);
  });

  it('rolls back all three locks when the third device conflicts', async () => {
    const a1 = await seedEligibleAsset('SN-R1');
    const a2 = await seedEligibleAsset('SN-R2');
    const a3 = await seedEligibleAsset('SN-R3');
    const camp = await seedCamp();
    const otherCamp = await seedCamp({ campId: 'OTHER-BLOCK' });

    // Occupy a3 for the same window.
    await createLockBatch({
      campId: otherCamp._id,
      lines: [{ deviceMasterId: deviceMaster._id, assetId: a3._id }],
      ...window,
      clientRequestId: 'req-blocker',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      actor: { _id: 'u1' },
    });

    await assert.rejects(
      () => createLockBatch({
        campId: camp._id,
        lines: [
          { deviceMasterId: deviceMaster._id, assetId: a1._id },
          { deviceMasterId: deviceMaster._id, assetId: a2._id },
          { deviceMasterId: deviceMaster._id, assetId: a3._id },
        ],
        ...window,
        clientRequestId: 'req-3device-fail',
        bookingHqId: hq._id,
        bookingCityId: 'city-del',
        actor: { _id: 'u1' },
      }),
      (err) => err?.code === 'DEVICE_SLOT_CONFLICT',
    );

    const locks = await DeviceLock.find({ campId: camp._id, isDeleted: false });
    const batches = await DeviceAllocationBatch.find({
      clientRequestId: 'req-3device-fail',
      isDeleted: false,
    });
    assert.equal(locks.length, 0);
    assert.equal(batches.length, 0);
    const liveA1 = await Asset.findOne({ _id: a1._id });
    assert.equal(Number(liveA1.scheduleVersion), 0);
  });

  it('rejects confirm after lock expiry', async () => {
    const asset = await seedEligibleAsset('SN-EXP');
    const camp = await seedCamp();
    const locked = await createLockBatch({
      campId: camp._id,
      lines: [{ deviceMasterId: deviceMaster._id, assetId: asset._id }],
      ...window,
      clientRequestId: 'req-expire',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      lockTtlMinutes: 0.0001,
      actor: { _id: 'u1' },
    });

    // Force expiry in the past.
    const batch = await DeviceAllocationBatch.findOne({ _id: locked.batch._id });
    batch.expiresAt = new Date(Date.now() - 1000).toISOString();
    await batch.save();
    const lock = await DeviceLock.findOne({ batchId: batch._id });
    lock.expiresAt = batch.expiresAt;
    await lock.save();

    await expireStaleLocks();
    const expired = await DeviceLock.findOne({ _id: lock._id });
    assert.equal(expired.status, 'expired');

    await assert.rejects(
      () => confirmLockBatch({
        batchId: batch._id,
        clientRequestId: 'req-expire-confirm',
        bookingHqId: hq._id,
        bookingCityId: 'city-del',
        actor: { _id: 'u1' },
      }),
      (err) => err?.code === 'LOCK_EXPIRED' || err?.code === 'INVALID_BATCH_STATE',
    );
  });

  it('is idempotent for duplicate lock requests', async () => {
    const asset = await seedEligibleAsset('SN-IDEM');
    const camp = await seedCamp();
    const first = await createLockBatch({
      campId: camp._id,
      lines: [{ deviceMasterId: deviceMaster._id, assetId: asset._id }],
      ...window,
      clientRequestId: 'idem-lock-1',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      actor: { _id: 'u1' },
    });
    const second = await createLockBatch({
      campId: camp._id,
      lines: [{ deviceMasterId: deviceMaster._id, assetId: asset._id }],
      ...window,
      clientRequestId: 'idem-lock-1',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      actor: { _id: 'u1' },
    });
    assert.equal(second.idempotent, true);
    assert.equal(String(second.batch._id), String(first.batch._id));
    const allLocks = await DeviceLock.find({ assetId: asset._id, status: 'active', isDeleted: false });
    assert.equal(allLocks.length, 1);
  });

  it('releases devices on camp rejection and leaves none confirmed', async () => {
    const asset = await seedEligibleAsset('SN-REJ');
    const camp = await seedCamp();
    const locked = await createLockBatch({
      campId: camp._id,
      lines: [{ deviceMasterId: deviceMaster._id, assetId: asset._id }],
      ...window,
      clientRequestId: 'req-rej',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      actor: { _id: 'u1' },
    });
    await confirmLockBatch({
      batchId: locked.batch._id,
      clientRequestId: 'req-rej-confirm',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      campPatch: camp.toObject(),
      actor: { _id: 'u1' },
    });

    const plain = (await CampOpsCamp.findOne({ _id: camp._id })).toObject();
    plain.status = 'rejected';
    await finalizeCampTerminalWithDeviceRelease({
      campPlain: plain,
      reason: 'camp_rejected',
      terminalStatus: 'released',
      actor: { _id: 'u1' },
    });

    const remaining = await listConfirmedReservationsForCamp(camp._id);
    assert.equal(remaining.length, 0);
    const updated = await CampOpsCamp.findOne({ _id: camp._id });
    assert.equal(updated.status, 'rejected');
    assert.equal(updated.deviceAllocationStatus, 'pending');
  });

  it('rolls back camp schedule change when device reschedule conflicts', async () => {
    const asset = await seedEligibleAsset('SN-SCH');
    const camp = await seedCamp();
    const locked = await createLockBatch({
      campId: camp._id,
      lines: [{ deviceMasterId: deviceMaster._id, assetId: asset._id }],
      ...window,
      clientRequestId: 'req-sch',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      actor: { _id: 'u1' },
    });
    await confirmLockBatch({
      batchId: locked.batch._id,
      clientRequestId: 'req-sch-confirm',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      campPatch: camp.toObject(),
      actor: { _id: 'u1' },
    });

    const blockerCamp = await seedCamp({ campId: 'BLOCK-SCH', campDate: '2026-12-16' });
    const blockerWindow = {
      startAt: '2026-12-16T04:30:00.000Z',
      endAt: '2026-12-16T06:30:00.000Z',
    };
    const blockerLock = await createLockBatch({
      campId: blockerCamp._id,
      lines: [{ deviceMasterId: deviceMaster._id, assetId: asset._id }],
      ...blockerWindow,
      clientRequestId: 'req-sch-block',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      actor: { _id: 'u1' },
    });
    await confirmLockBatch({
      batchId: blockerLock.batch._id,
      clientRequestId: 'req-sch-block-confirm',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      campPatch: blockerCamp.toObject(),
      actor: { _id: 'u1' },
    });

    const before = (await CampOpsCamp.findOne({ _id: camp._id })).toObject();
    const after = { ...before, campDate: '2026-12-16', startTime: '10:00', endTime: '12:00' };

    await assert.rejects(
      () => applyCampScheduleChangeAtomically({
        beforeCamp: before,
        afterCampPlain: after,
        actor: { _id: 'u1' },
      }),
      (err) => err?.code === 'DEVICE_RESCHEDULE_FAILED',
    );

    const still = await CampOpsCamp.findOne({ _id: camp._id });
    assert.equal(still.campDate, '2026-12-15');
    const res = await listConfirmedReservationsForCamp(camp._id);
    assert.equal(res[0].startAt, window.startAt);
  });

  it('fails confirm after operational transfer revokes verification', async () => {
    const asset = await seedEligibleAsset('SN-XFER');
    const camp = await seedCamp();
    const otherHq = await HqMaster.create({
      code: 'BOM',
      name: 'Mumbai HQ',
      cityIds: ['city-bom'],
      isActive: true,
    });

    const locked = await createLockBatch({
      campId: camp._id,
      lines: [{ deviceMasterId: deviceMaster._id, assetId: asset._id }],
      ...window,
      clientRequestId: 'req-xfer',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      actor: { _id: 'u1' },
    });

    await transferAssetOperationalGeo({
      assetId: asset._id,
      toHqId: otherHq._id,
      toCityId: 'city-bom',
      toCityName: 'Mumbai',
      reason: 'ops move',
      actor: { _id: 'u1', email: 'ops@tylo.test' },
    });

    await assert.rejects(
      () => confirmLockBatch({
        batchId: locked.batch._id,
        clientRequestId: 'req-xfer-confirm',
        bookingHqId: hq._id,
        bookingCityId: 'city-del',
        actor: { _id: 'u1' },
      }),
      (err) => err?.code === 'CONFIRM_REVALIDATION_FAILED',
    );
  });

  it('sweeps 72h SLA for draft/pending camps only', async () => {
    const asset = await seedEligibleAsset('SN-SLA');
    const camp = await seedCamp({ status: 'pending_review' });
    const locked = await createLockBatch({
      campId: camp._id,
      lines: [{ deviceMasterId: deviceMaster._id, assetId: asset._id }],
      ...window,
      clientRequestId: 'req-sla',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      actor: { _id: 'u1' },
    });
    await confirmLockBatch({
      batchId: locked.batch._id,
      clientRequestId: 'req-sla-confirm',
      bookingHqId: hq._id,
      bookingCityId: 'city-del',
      campPatch: camp.toObject(),
      actor: { _id: 'u1' },
    });

    const reservations = await DeviceReservation.find({ campId: camp._id, status: 'confirmed' });
    for (const row of reservations) {
      row.slaAnchorAt = new Date(Date.now() - 73 * 60 * 60 * 1000).toISOString();
      await row.save();
    }

    const result = await sweepPendingCampReservationSla({ now: new Date(), slaHours: 72 });
    assert.equal(result.releasedCamps, 1);
    assert.equal((await listConfirmedReservationsForCamp(camp._id)).length, 0);
  });

  it('fail-closed when REQUIRE_SCHEDULE_TX is set on file backend', async () => {
    const prev = process.env.REQUIRE_SCHEDULE_TX;
    process.env.REQUIRE_SCHEDULE_TX = 'true';
    try {
      assert.equal(requireMongoTransactionsForScheduling(), true);
      await assert.rejects(
        () => runSchedulingAtomic(async () => ({
          upserts: [{ collection: 'device_locks', docs: [{ _id: 'x', status: 'active' }], replace: true }],
          result: true,
        })),
        (err) => err?.code === 'SCHEDULE_TX_REQUIRED',
      );
    } finally {
      if (prev == null) delete process.env.REQUIRE_SCHEDULE_TX;
      else process.env.REQUIRE_SCHEDULE_TX = prev;
    }
  });

  it('camp terminal cancel still persists when schedule TX is unavailable', async () => {
    const prev = process.env.REQUIRE_SCHEDULE_TX;
    process.env.REQUIRE_SCHEDULE_TX = 'true';
    try {
      const camp = await seedCamp({ status: 'approved', campId: 'CX-TERM-1' });
      const plain = (await CampOpsCamp.findOne({ _id: camp._id })).toObject();
      plain.status = 'cancelled';
      plain.lifecycleStage = 'financial';
      plain.executionStatus = 'Cancelled by Tylo';

      await finalizeCampTerminalWithDeviceRelease({
        campPlain: plain,
        reason: 'camp_closed',
        terminalStatus: 'cancelled',
        actor: { _id: 'u1' },
      });

      const updated = await CampOpsCamp.findOne({ _id: camp._id });
      assert.equal(updated.status, 'cancelled');
      assert.equal(updated.executionStatus, 'Cancelled by Tylo');
      assert.equal(updated.lifecycleStage, 'financial');
    } finally {
      if (prev == null) delete process.env.REQUIRE_SCHEDULE_TX;
      else process.env.REQUIRE_SCHEDULE_TX = prev;
    }
  });

  it('multi-process concurrency: only one lock batch wins for the same serial', async () => {
    const asset = await seedEligibleAsset('SN-RACE');
    const campA = await seedCamp({ campId: 'RACE-A' });
    const campB = await seedCamp({ campId: 'RACE-B' });

    const payload = {
      dataDirectory,
      assetId: asset._id,
      deviceMasterId: deviceMaster._id,
      hqId: hq._id,
      cityId: 'city-del',
      campIdA: campA._id,
      campIdB: campB._id,
      startAt: window.startAt,
      endAt: window.endAt,
    };

    const runWorker = (label, campId, clientRequestId) => new Promise((resolve) => {
      const child = spawn(process.execPath, [WORKER], {
        env: { ...process.env, DEVICE_SCHEDULE_WORKER_PAYLOAD: JSON.stringify({
          ...payload,
          label,
          campId,
          clientRequestId,
        }) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (buf) => { stdout += buf; });
      child.stderr.on('data', (buf) => { stderr += buf; });
      child.on('close', (code) => {
        resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
      });
    });

    const [left, right] = await Promise.all([
      runWorker('A', campA._id, 'race-a'),
      runWorker('B', campB._id, 'race-b'),
    ]);

    const parsed = [left, right].map((row) => {
      try {
        return JSON.parse(row.stdout || '{}');
      } catch {
        return { ok: false, error: row.stderr || row.stdout, code: row.code };
      }
    });

    const wins = parsed.filter((row) => row.ok);
    const losses = parsed.filter((row) => !row.ok);
    assert.equal(wins.length, 1, `expected one winner, got ${JSON.stringify(parsed)}`);
    assert.equal(losses.length, 1);

    const active = await DeviceLock.find({
      assetId: asset._id,
      status: 'active',
      isDeleted: false,
    });
    assert.equal(active.length, 1);
  });

  it('releaseCampDeviceAllocations is a no-op without ledger rows', async () => {
    const camp = await seedCamp();
    const result = await releaseCampDeviceAllocations({
      campId: camp._id,
      reason: 'noop',
    });
    assert.equal(result.releasedReservations, 0);
  });

  it('auto-allocates and confirms from programme requirements (HQ pool only)', async () => {
    const { allocateAndLockBatch } = await import('./reservationLedger.js');
    const { CampOpsClient } = await import('../campOps/campOps.model.js');
    const { replaceProgrammeDeviceRequirements } = await import('./clientMapping.js');

    const client = await CampOpsClient.create({ name: 'Auto Client', code: 'AUTO', isActive: true });
    await seedEligibleAsset('SN-AUTO-1');
    await seedEligibleAsset('SN-AUTO-2');

    await replaceProgrammeDeviceRequirements({
      clientMasterId: 'prog-auto',
      clientId: client._id,
      requirements: [{ deviceMasterId: deviceMaster._id, qty: 2, mandatory: true }],
      actor: { _id: 'u1' },
    });

    const camp = await seedCamp({
      clientId: client._id,
      cityId: '',
      deviceRequirementsSnapshot: [
        { deviceMasterId: deviceMaster._id, qty: 2, mandatory: true },
      ],
      deviceAllocationStatus: 'pending',
      serviceModelMappingStatus: 'mapped',
    });

    const result = await allocateAndLockBatch({
      campId: camp._id,
      clientRequestId: 'auto-alloc-1',
      confirm: true,
      actor: { _id: 'u1', email: 'ops@tylo.test' },
    });
    assert.equal(result.reservations.length, 2);
    const updated = await CampOpsCamp.findOne({ _id: camp._id });
    assert.equal(updated.deviceAllocationStatus, 'complete');
  });

  it('rejects allocate when camp HQ is missing', async () => {
    const { allocateAndLockBatch } = await import('./reservationLedger.js');
    await seedEligibleAsset('SN-NO-HQ');
    const camp = await seedCamp({
      hqId: null,
      cityId: '',
      deviceAllocationStatus: 'pending',
    });
    await assert.rejects(
      () => allocateAndLockBatch({
        campId: camp._id,
        clientRequestId: 'auto-no-hq',
        confirm: true,
        actor: { _id: 'u1' },
      }),
      (err) => err?.status === 400 && /Camp HQ/i.test(err.message),
    );
  });
});
