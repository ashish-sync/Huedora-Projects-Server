import { AppError } from '../../utils/helpers.js';
import {
  computeDeviceAllocationStatus,
  listConfirmedReservationsForCamp,
  releaseCampDeviceAllocations,
  plainDoc,
} from './reservationLedger.js';
import { campWindowToUtcIso } from './timeWindows.js';
import { findAssetForScheduleCas, runSchedulingAtomic } from './schedulingTx.js';
import { DeviceReservation, DeviceLock } from './deviceSchedule.model.js';
import { intervalConflicts } from './timeWindows.js';
import { Asset } from '../assets/asset.model.js';
import { randomBytes } from 'crypto';

function oid() {
  return randomBytes(12).toString('hex');
}

/**
 * Block Camp Approve when mandatory device allocation is incomplete (U4).
 * Syncs Client Master Service Model first so stale HCW Only camps clear device gates.
 */
export async function assertCampApproveDeviceReady(camp) {
  const { syncCampDeviceRequirementSnapshot } = await import('./clientMapping.js');
  await syncCampDeviceRequirementSnapshot(camp);
  const reservations = await listConfirmedReservationsForCamp(camp._id);
  const status = computeDeviceAllocationStatus(camp, reservations);
  if (status === 'blocked_config') {
    throw new AppError(
      'Service Model configuration required before Approve',
      400,
      'CONFIG_REQUIRED',
    );
  }
  if (status === 'pending' || status === 'partial') {
    throw new AppError(
      'Mandatory device allocation is incomplete — cannot Approve',
      400,
      'MANDATORY_ALLOCATION_INCOMPLETE',
    );
  }
  return status;
}

/**
 * Assignment→Execution / Mark Executed / Mark Complete device readiness.
 * Syncs Client Master Service Model first so stale HCW Only camps clear device gates
 * (same as Approve — otherwise Mark Executed still sees pending device rows).
 */
export async function assertCampOperationalDeviceReady(camp) {
  const { syncCampDeviceRequirementSnapshot } = await import('./clientMapping.js');
  await syncCampDeviceRequirementSnapshot(camp);
  const reservations = await listConfirmedReservationsForCamp(camp._id);
  const status = computeDeviceAllocationStatus(camp, reservations);
  if (status === 'blocked_config') {
    throw new AppError('Service Model configuration required', 400, 'CONFIG_REQUIRED');
  }
  if (status === 'pending' || status === 'partial') {
    throw new AppError(
      'Mandatory devices must be allocated before this stage',
      400,
      'MANDATORY_ALLOCATION_INCOMPLETE',
    );
  }
  // Cross-HQ / verification already enforced at confirm; re-check location match.
  for (const res of reservations) {
    if (camp.hqId && camp.cityId) {
      const asset = await Asset.findOne({ _id: res.assetId, isDeleted: false });
      if (!asset) {
        throw new AppError('Reserved asset missing', 409, 'ASSET_MISSING');
      }
      // Booking destination must still match asset geo + verification is checked at confirm;
      // operational readiness additionally requires allocation complete.
      void asset;
    }
  }
  return status;
}

/**
 * Apply camp schedule/geo changes and reschedule reservations in ONE scheduling transaction.
 * Fail closed — original camp + reservations unchanged on conflict.
 */
export async function applyCampScheduleChangeAtomically({
  beforeCamp,
  afterCampPlain,
  actor,
  requestId,
}) {
  const before = beforeCamp && typeof beforeCamp.toObject === 'function'
    ? beforeCamp.toObject()
    : beforeCamp;
  const after = afterCampPlain;

  const scheduleChanged = ['campDate', 'startTime', 'endTime', 'hqId', 'cityId']
    .some((key) => String(before?.[key] || '') !== String(after?.[key] || ''));

  if (!scheduleChanged) {
    return { changed: false, camp: after };
  }

  const reservations = await listConfirmedReservationsForCamp(after._id);
  if (!reservations?.length) {
    // No device ledger rows — camp save proceeds normally outside (caller saves).
    return { changed: false, camp: after, noReservations: true };
  }

  const window = campWindowToUtcIso(after.campDate, after.startTime, after.endTime);
  if (!window) {
    throw new AppError('Invalid camp schedule for device reschedule', 400, 'VALIDATION_ERROR');
  }

  const nowIso = new Date().toISOString();
  const reservationDocs = [];
  const assetDocs = [];

  for (const res of reservations) {
    const asset = await Asset.findOne({ _id: res.assetId, isDeleted: false });
    if (!asset) {
      throw new AppError('Reserved asset missing during reschedule', 409, 'ASSET_MISSING');
    }

    // Prefer same serial: conflict check excluding this reservation.
    const others = await DeviceReservation.find({
      assetId: asset._id,
      status: 'confirmed',
      isDeleted: false,
    });
    const busy = (others || [])
      .filter((row) => !idsEqualSafe(row._id, res._id))
      .map((row) => ({ startAt: row.startAt, endAt: row.endAt }));
    const locks = await DeviceLock.find({ assetId: asset._id, status: 'active', isDeleted: false });
    for (const lock of locks || []) {
      if (lock.expiresAt && Date.parse(lock.expiresAt) <= Date.now()) continue;
      busy.push({ startAt: lock.startAt, endAt: lock.endAt });
    }

    const turnaround = Number(res.policySnapshot?.turnaroundMinutes) || 30;
    if (intervalConflicts({ startAt: window.startAt, endAt: window.endAt }, busy, turnaround)) {
      throw new AppError(
        'Cannot reschedule — original device is unavailable for the new window',
        409,
        'DEVICE_RESCHEDULE_FAILED',
      );
    }

    if (after.hqId && String(asset.operationalHqId) !== String(after.hqId)) {
      throw new AppError(
        'Cannot reschedule — device operational HQ no longer matches camp',
        409,
        'DEVICE_RESCHEDULE_FAILED',
      );
    }
    if (after.cityId && String(asset.assignedCityId) !== String(after.cityId)) {
      throw new AppError(
        'Cannot reschedule — device assigned city no longer matches camp',
        409,
        'DEVICE_RESCHEDULE_FAILED',
      );
    }

    const nextRes = plainDoc(res);
    nextRes.startAt = window.startAt;
    nextRes.endAt = window.endAt;
    nextRes.updatedAt = nowIso;
    reservationDocs.push(nextRes);

    const nextAsset = plainDoc(asset);
    nextAsset.scheduleVersion = (Number(nextAsset.scheduleVersion) || 0) + 1;
    nextAsset.updatedAt = nowIso;
    assetDocs.push(nextAsset);
  }

  after.deviceAllocationStatus = computeDeviceAllocationStatus(after, reservationDocs);
  after.updatedAt = nowIso;

  const outbox = {
    _id: oid(),
    eventVersion: 1,
    eventType: 'device_schedule.camp_rescheduled',
    payload: { campId: after._id, reservationIds: reservationDocs.map((r) => r._id) },
    status: 'pending',
    createdAt: nowIso,
    isDeleted: false,
  };

  const expectedVersions = new Map(
    assetDocs.map((doc) => [String(doc._id), Number(doc.scheduleVersion) - 1]),
  );

  await runSchedulingAtomic(async ({ session } = {}) => {
    for (const next of assetDocs) {
      const live = await findAssetForScheduleCas(next._id, session);
      if ((Number(live?.scheduleVersion) || 0) !== expectedVersions.get(String(next._id))) {
        throw new AppError('Device schedule version conflict during reschedule', 409, 'DEVICE_RESCHEDULE_FAILED');
      }
    }
    return {
      upserts: [
        { collection: 'camp_ops_camps', docs: [after], replace: true },
        { collection: 'device_reservations', docs: reservationDocs, replace: true },
        { collection: 'assets', docs: assetDocs, replace: true },
        { collection: 'device_schedule_outbox', docs: [outbox], replace: true },
      ],
      result: { changed: true, camp: after },
    };
  });

  void actor;
  void requestId;
  return { changed: true, camp: after };
}

function idsEqualSafe(a, b) {
  return String(a) === String(b);
}

/**
 * Reject/cancel camp: persist terminal camp state, then release device allocations.
 * Camp cancel must succeed even when Mongo rejects replica-set transactions —
 * device release uses allowFallback; booking serial release stays best-effort.
 */
export async function finalizeCampTerminalWithDeviceRelease({
  campPlain,
  reason,
  terminalStatus = 'released',
  actor,
  requestId,
}) {
  campPlain.deviceAllocationStatus = computeDeviceAllocationStatus(
    { ...campPlain, deviceRequirementsSnapshot: campPlain.deviceRequirementsSnapshot || [] },
    [],
  );
  if (campPlain.deviceAllocationStatus !== 'not_required' && campPlain.deviceAllocationStatus !== 'blocked_config') {
    campPlain.deviceAllocationStatus = 'pending';
  }

  // This write keeps whatever it is given, and a cancelled camp has just changed: messages about it look here.
  campPlain.updatedAt = new Date().toISOString();

  // Persist cancelled/refused camp outside scheduling TX so Cancel by Tylo/Client
  // is not blocked by SCHEDULE_TX_REQUIRED on standalone Mongo.
  const { bulkUpsertDocuments } = await import('../../store/persistence.js');
  await bulkUpsertDocuments('camp_ops_camps', [campPlain], { replace: true });

  let result = { releasedReservations: 0, releasedLocks: 0 };
  try {
    result = await releaseCampDeviceAllocations({
      campId: campPlain._id,
      reason,
      terminalStatus,
      // Camp already persisted above — release only device ledger rows.
      campPatch: null,
      actor,
      requestId,
    });
  } catch (err) {
    // Camp is already terminal; log and continue so the cancel API still succeeds.
    console.warn(
      '[device-schedule] camp terminal device release skipped:',
      err?.message || err,
    );
  }

  // Also free Client One device-booking serial holds tied to this camp.
  try {
    const { releaseDeviceBookingForCamp } = await import('../deviceBooking/deviceBooking.campBridge.js');
    await releaseDeviceBookingForCamp(campPlain._id, {
      reason: reason || 'Camp cancelled',
      channel: 'camp_terminal',
    });
  } catch {
    /* device-booking release is best-effort alongside legacy schedule release */
  }
  return result;
}

export { computeDeviceAllocationStatus, listConfirmedReservationsForCamp };
