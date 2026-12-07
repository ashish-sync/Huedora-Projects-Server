import { randomBytes } from 'crypto';
import { AppError } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { idsEqual } from '../../utils/entityIds.js';
import { Asset } from '../assets/asset.model.js';
import { DeviceMaster } from '../devices/device.model.js';
import {
  DeviceAllocationBatch,
  DeviceLock,
  DeviceReservation,
  DeviceCalendarBlock,
  DeviceScheduleOutbox,
} from './deviceSchedule.model.js';
import { assertAssetEligibleForAutoAllocation } from './allocationEligibility.js';
import { DEVICE_SCHEDULE_DEFAULTS } from './deviceSchedule.config.js';
import { intervalConflicts } from './timeWindows.js';
import { findAssetForScheduleCas, runSchedulingAtomic } from './schedulingTx.js';
import { campRequiresDeviceAllocation } from './serviceModel.js';

function oid() {
  return randomBytes(12).toString('hex');
}

function trimStr(v) {
  return v == null ? '' : String(v).trim();
}

function plain(doc) {
  if (!doc) return null;
  if (typeof doc.toObject === 'function') return doc.toObject();
  return JSON.parse(JSON.stringify(doc));
}

function lockTtlMs(minutes = DEVICE_SCHEDULE_DEFAULTS.lockTtlMinutes) {
  const n = Number(minutes);
  return (Number.isFinite(n) && n > 0 ? n : 10) * 60 * 1000;
}

async function loadBusyWindowsForAsset(assetId, { excludeLockIds = [], excludeReservationIds = [] } = {}) {
  const [locks, reservations, blocks] = await Promise.all([
    DeviceLock.find({ assetId, status: 'active', isDeleted: false }),
    DeviceReservation.find({
      assetId,
      status: { $in: ['confirmed'] },
      isDeleted: false,
    }),
    DeviceCalendarBlock.find({
      scope: 'serial',
      assetId,
      isActive: true,
      isDeleted: false,
    }),
  ]);
  const busy = [];
  for (const row of locks || []) {
    if (excludeLockIds.some((id) => idsEqual(id, row._id))) continue;
    if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) continue;
    busy.push({ startAt: row.startAt, endAt: row.endAt, kind: 'lock' });
  }
  for (const row of reservations || []) {
    if (excludeReservationIds.some((id) => idsEqual(id, row._id))) continue;
    busy.push({ startAt: row.startAt, endAt: row.endAt, kind: 'reservation' });
  }
  for (const row of blocks || []) {
    busy.push({ startAt: row.startAt, endAt: row.endAt, kind: 'block' });
  }
  return busy;
}

async function resolveTurnaroundMinutes(deviceMasterId, asset) {
  const override = asset?.scheduleOverrides?.turnaroundMinutes;
  if (override != null && Number.isFinite(Number(override))) return Number(override);
  const master = deviceMasterId
    ? await DeviceMaster.findOne({ _id: deviceMasterId, isDeleted: false })
    : null;
  const fromMaster = master?.schedule?.turnaroundMinutes;
  if (fromMaster != null && Number.isFinite(Number(fromMaster))) return Number(fromMaster);
  return 30;
}

function buildPolicySnapshot({ deviceMaster, asset, bookingHqId, bookingCityId, serviceModel }) {
  const schedule = {
    ...(deviceMaster?.schedule || {}),
    ...(asset?.scheduleOverrides || {}),
  };
  return {
    deviceMasterId: deviceMaster?._id || asset?.deviceMasterId || null,
    maxCampsPerDay: schedule.maxCampsPerDay ?? null,
    operatingHours: schedule.operatingHours || null,
    minDurationMinutes: schedule.minDurationMinutes ?? null,
    turnaroundMinutes: schedule.turnaroundMinutes ?? 30,
    allocationStrategy: schedule.allocationStrategy || 'geo_lru_serial',
    hqId: bookingHqId || asset?.operationalHqId || null,
    cityId: bookingCityId || asset?.assignedCityId || null,
    serviceModel: serviceModel || '',
    assetScheduleOverridesApplied: Boolean(asset?.scheduleOverrides),
    capturedAt: new Date().toISOString(),
  };
}

/**
 * Expire active locks past expiresAt (lazy + usable by sweeper).
 */
export async function expireStaleLocks({ now = new Date() } = {}) {
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const active = await DeviceLock.find({ status: 'active', isDeleted: false });
  const stale = (active || []).filter((row) => {
    const exp = Date.parse(row.expiresAt || '');
    return Number.isFinite(exp) && exp <= nowMs;
  });
  if (!stale?.length) return { expired: 0 };
  const upserts = [];
  for (const lock of stale) {
    const doc = plain(lock);
    doc.status = 'expired';
    doc.updatedAt = nowIso;
    upserts.push(doc);
  }
  await runSchedulingAtomic(async () => ({
    upserts: [{ collection: 'device_locks', docs: upserts, replace: true }],
    result: { expired: upserts.length },
  }));
  return { expired: upserts.length };
}

/**
 * Auto-select Asset Serials for a camp from programme requirements, then lock.
 * Admin maps types/places; engine picks serials. Need-basis: no requirements → error.
 */
export async function allocateAndLockBatch({
  campId,
  clientRequestId,
  holderUserId,
  holderChannel = 'tylo',
  lockTtlMinutes = DEVICE_SCHEDULE_DEFAULTS.lockTtlMinutes,
  confirm = false,
  actor,
  requestId,
  clientOneAccess: _clientOneAccess = null,
}) {
  const { CampOpsCamp } = await import('../campOps/campOps.model.js');
  const { syncCampDeviceRequirementSnapshot } = await import('./clientMapping.js');
  const { campWindowToUtcIso } = await import('./timeWindows.js');
  // HQ-pool model: Client One geo narrowing is not an allocate gate (param retained for API compat).

  const camp = await CampOpsCamp.findOne({ _id: campId, isDeleted: false });
  if (!camp) throw new AppError('Camp not found', 404, 'NOT_FOUND');
  await syncCampDeviceRequirementSnapshot(camp);

  if (camp.deviceAllocationStatus === 'blocked_config'
    || camp.serviceModelMappingStatus === 'blocked_unmapped') {
    throw new AppError(
      'Service Model / programme device mapping is incomplete',
      400,
      'CONFIG_REQUIRED',
    );
  }
  if (camp.deviceAllocationStatus === 'not_required') {
    throw new AppError('This camp does not require device allocation', 400, 'NOT_REQUIRED');
  }

  const requirements = Array.isArray(camp.deviceRequirementsSnapshot)
    ? camp.deviceRequirementsSnapshot
    : [];
  const mandatory = requirements.filter((r) => r.mandatory !== false);
  if (!mandatory.length) {
    throw new AppError('No mandatory device requirements to allocate', 400, 'VALIDATION_ERROR');
  }

  // HQ-pool model: camp HQ is the only geo gate. City / client geo grants are not required.
  const bookingHqId = camp.hqId;
  const bookingCityId = camp.cityId || null;
  if (!bookingHqId) {
    throw new AppError('Camp HQ is required for allocation', 400, 'VALIDATION_ERROR');
  }

  const window = campWindowToUtcIso(camp.campDate, camp.startTime, camp.endTime);
  if (!window) throw new AppError('Camp schedule is incomplete for allocation', 400, 'VALIDATION_ERROR');

  const lines = [];
  const usedAssetIds = new Set();

  for (const req of mandatory) {
    const qty = Math.max(1, Number(req.qty) || 1);

    // Programme selects a product type; assets are serial units under that product.
    const { listDeviceMasterIdsForType } = await import('./clientMapping.js');
    const typeFamilyIds = await listDeviceMasterIdsForType(req.deviceMasterId);
    const candidates = await Asset.find({
      deviceMasterId: { $in: typeFamilyIds },
      isDeleted: false,
      status: { $in: [...DEVICE_SCHEDULE_DEFAULTS.autoAllocateStatuses] },
      operationalHqId: bookingHqId,
    });
    // Prefer lower scheduleVersion / older update as a simple LRU stand-in.
    const sorted = (candidates || []).slice().sort((a, b) => {
      const va = Number(a.scheduleVersion) || 0;
      const vb = Number(b.scheduleVersion) || 0;
      if (va !== vb) return va - vb;
      return String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''));
    });

    let picked = 0;
    for (const asset of sorted) {
      if (picked >= qty) break;
      if (usedAssetIds.has(String(asset._id))) continue;
      const eligibility = await assertAssetEligibleForAutoAllocation({
        asset,
        bookingHqId,
      });
      if (!eligibility.eligible) continue;
      const turnaround = await resolveTurnaroundMinutes(req.deviceMasterId, asset);
      const busy = await loadBusyWindowsForAsset(asset._id);
      if (intervalConflicts(
        { startAt: window.startAt, endAt: window.endAt },
        busy,
        turnaround,
      )) continue;
      usedAssetIds.add(String(asset._id));
      lines.push({ deviceMasterId: req.deviceMasterId, assetId: asset._id });
      picked += 1;
    }
    if (picked < qty) {
      throw new AppError(
        `Insufficient available devices for ${req.deviceMasterName || req.deviceMasterId} (need ${qty}, found ${picked})`,
        409,
        'INSUFFICIENT_DEVICES',
      );
    }
  }

  const locked = await createLockBatch({
    campId: camp._id,
    lines,
    startAt: window.startAt,
    endAt: window.endAt,
    clientRequestId,
    holderUserId,
    holderChannel,
    bookingHqId,
    bookingCityId,
    lockTtlMinutes,
    actor,
    requestId,
  });

  if (!confirm) return locked;

  const campPatch = typeof camp.toObject === 'function' ? camp.toObject() : { ...camp };
  return confirmLockBatch({
    batchId: locked.batch._id,
    clientRequestId: `${trimStr(clientRequestId)}:confirm`,
    bookingHqId,
    bookingCityId,
    serviceModel: camp.serviceModelCanonical || '',
    actor,
    requestId,
    campPatch,
  });
}

/**
 * Create an atomic multi-device lock batch for a camp window.
 * lines: [{ deviceMasterId, assetId }] — caller pre-selects serials (or use allocateAndLockBatch).
 */
export async function createLockBatch({
  campId,
  lines,
  startAt,
  endAt,
  clientRequestId,
  holderUserId,
  holderChannel = 'tylo',
  bookingHqId,
  bookingCityId,
  lockTtlMinutes = DEVICE_SCHEDULE_DEFAULTS.lockTtlMinutes,
  actor,
  requestId,
}) {
  const idem = trimStr(clientRequestId);
  if (!idem) throw new AppError('clientRequestId is required', 400, 'VALIDATION_ERROR');
  if (!campId) throw new AppError('campId is required', 400, 'VALIDATION_ERROR');
  if (!Array.isArray(lines) || !lines.length) {
    throw new AppError('At least one device line is required', 400, 'VALIDATION_ERROR');
  }
  if (!startAt || !endAt || Date.parse(endAt) <= Date.parse(startAt)) {
    throw new AppError('Invalid booking window', 400, 'VALIDATION_ERROR');
  }

  const existing = await DeviceAllocationBatch.findOne({
    clientRequestId: idem,
    isDeleted: false,
  });
  if (existing) {
    const locks = await DeviceLock.find({ batchId: existing._id, isDeleted: false });
    return { batch: existing, locks, idempotent: true };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + lockTtlMs(lockTtlMinutes)).toISOString();
  const batchId = oid();
  const lockDocs = [];
  const assetDocs = [];
  const lineResults = [];
  const expectedVersions = new Map();

  // Lazy-expire stale locks for candidate assets in the SAME scheduling transaction.
  const staleLockDocs = [];
  const candidateAssetIds = lines.map((line) => String(line.assetId));
  const activeLocks = await DeviceLock.find({
    assetId: { $in: candidateAssetIds },
    status: 'active',
    isDeleted: false,
  });
  for (const lock of activeLocks || []) {
    const exp = Date.parse(lock.expiresAt || '');
    if (Number.isFinite(exp) && exp <= now.getTime()) {
      const doc = plain(lock);
      doc.status = 'expired';
      doc.updatedAt = nowIso;
      staleLockDocs.push(doc);
    }
  }
  const expiredLockIds = new Set(staleLockDocs.map((row) => String(row._id)));

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const asset = await Asset.findOne({ _id: line.assetId, isDeleted: false });
    if (!asset) throw new AppError(`Asset not found for line ${i + 1}`, 404, 'NOT_FOUND');

    const eligibility = await assertAssetEligibleForAutoAllocation({
      asset,
      bookingHqId: bookingHqId || asset.operationalHqId,
    });
    if (!eligibility.eligible) {
      throw new AppError(
        `Asset not allocatable: ${(eligibility.reasons || []).join(', ')}`,
        409,
        'ASSET_NOT_ALLOCATABLE',
      );
    }

    const turnaround = await resolveTurnaroundMinutes(line.deviceMasterId || asset.deviceMasterId, asset);
    const busy = await loadBusyWindowsForAsset(asset._id, {
      excludeLockIds: [...expiredLockIds],
    });
    if (intervalConflicts({ startAt, endAt }, busy, turnaround)) {
      throw new AppError('Device slot conflict', 409, 'DEVICE_SLOT_CONFLICT');
    }

    const expectedVersion = Number(asset.scheduleVersion) || 0;
    expectedVersions.set(String(asset._id), expectedVersion);
    const nextAsset = plain(asset);
    nextAsset.scheduleVersion = expectedVersion + 1;
    nextAsset.updatedAt = nowIso;
    assetDocs.push(nextAsset);

    const lockId = oid();
    lockDocs.push({
      _id: lockId,
      batchId,
      campId,
      deviceMasterId: line.deviceMasterId || asset.deviceMasterId || null,
      assetId: asset._id,
      startAt,
      endAt,
      expiresAt,
      status: 'active',
      clientRequestId: `${idem}:line:${i}`,
      holderUserId: holderUserId || null,
      holderChannel,
      assetScheduleVersionAtLock: expectedVersion,
      isDeleted: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      createdBy: actor?._id || null,
      updatedBy: actor?._id || null,
    });
    lineResults.push({
      lineId: `L${i + 1}`,
      deviceMasterId: line.deviceMasterId || asset.deviceMasterId || null,
      assetId: asset._id,
      lockId,
      status: 'locked',
    });
  }

  const batchDoc = {
    _id: batchId,
    campId,
    clientRequestId: idem,
    status: 'locked',
    holderUserId: holderUserId || null,
    holderChannel,
    expiresAt,
    lines: lineResults,
    isDeleted: false,
    createdAt: nowIso,
    updatedAt: nowIso,
    createdBy: actor?._id || null,
    updatedBy: actor?._id || null,
  };

  const outbox = {
    _id: oid(),
    eventVersion: 1,
    eventType: 'device_schedule.locks_created',
    payload: { batchId, campId, assetIds: lockDocs.map((l) => l.assetId) },
    status: 'pending',
    createdAt: nowIso,
    isDeleted: false,
  };

  const result = await runSchedulingAtomic(async ({ session } = {}) => {
    // Re-check versions inside the atomic unit (CAS) using the shared session.
    for (const next of assetDocs) {
      const live = await findAssetForScheduleCas(next._id, session);
      const liveVer = Number(live?.scheduleVersion) || 0;
      const expected = expectedVersions.get(String(next._id));
      if (liveVer !== expected || liveVer !== (Number(next.scheduleVersion) - 1)) {
        throw new AppError('Device schedule version conflict', 409, 'DEVICE_SLOT_CONFLICT');
      }
    }
    return {
      upserts: [
        { collection: 'device_allocation_batches', docs: [batchDoc], replace: true },
        {
          collection: 'device_locks',
          docs: [...staleLockDocs, ...lockDocs],
          replace: true,
        },
        { collection: 'assets', docs: assetDocs, replace: true },
        { collection: 'device_schedule_outbox', docs: [outbox], replace: true },
      ],
      result: { batch: batchDoc, locks: lockDocs, idempotent: false },
    };
  });

  await writeAudit({
    actorId: actor?._id,
    actorEmail: actor?.email,
    action: 'DEVICE_SCHEDULE.LOCK_BATCH',
    entityType: 'DeviceAllocationBatch',
    entityId: batchId,
    after: { campId, lines: lineResults.length, expiresAt },
    requestId,
  });

  return result;
}

/**
 * Confirm all locks in a batch → reservations (all-or-nothing). Revalidates eligibility.
 */
export async function confirmLockBatch({
  batchId,
  clientRequestId,
  bookingHqId,
  bookingCityId,
  serviceModel = '',
  actor,
  requestId,
  campPatch = null,
}) {
  const idem = trimStr(clientRequestId);
  const batch = batchId
    ? await DeviceAllocationBatch.findOne({ _id: batchId, isDeleted: false })
    : await DeviceAllocationBatch.findOne({ clientRequestId: idem, isDeleted: false });
  if (!batch) throw new AppError('Allocation batch not found', 404, 'NOT_FOUND');

  if (batch.status === 'confirmed') {
    const reservations = await DeviceReservation.find({ batchId: batch._id, isDeleted: false });
    return { batch, reservations, idempotent: true };
  }

  if (batch.status !== 'locked') {
    throw new AppError(`Batch cannot be confirmed from status ${batch.status}`, 409, 'INVALID_BATCH_STATE');
  }
  if (batch.expiresAt && Date.parse(batch.expiresAt) <= Date.now()) {
    throw new AppError('Lock batch expired', 409, 'LOCK_EXPIRED');
  }

  const locks = await DeviceLock.find({ batchId: batch._id, status: 'active', isDeleted: false });
  if (!locks?.length || locks.length !== (batch.lines || []).length) {
    throw new AppError('Active locks missing for batch', 409, 'LOCK_EXPIRED');
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const reservationDocs = [];
  const lockDocs = [];
  const assetDocs = [];
  let slaAnchorAt = null;
  const existingCampRes = await DeviceReservation.find({
    campId: batch.campId,
    status: 'confirmed',
    isDeleted: false,
  });
  if (existingCampRes?.length) {
    slaAnchorAt = existingCampRes[0].slaAnchorAt || existingCampRes[0].createdAt || nowIso;
  } else {
    slaAnchorAt = nowIso;
  }

  for (const lock of locks) {
    if (lock.expiresAt && Date.parse(lock.expiresAt) <= Date.now()) {
      throw new AppError('Lock expired', 409, 'LOCK_EXPIRED');
    }
    const asset = await Asset.findOne({ _id: lock.assetId, isDeleted: false });
    if (!asset) throw new AppError('Asset not found during confirm', 404, 'NOT_FOUND');

    const eligibility = await assertAssetEligibleForAutoAllocation({
      asset,
      bookingHqId: bookingHqId || asset.operationalHqId,
    });
    if (!eligibility.eligible) {
      throw new AppError(
        `Confirm revalidation failed: ${(eligibility.reasons || []).join(', ')}`,
        409,
        'CONFIRM_REVALIDATION_FAILED',
      );
    }

    const turnaround = await resolveTurnaroundMinutes(lock.deviceMasterId, asset);
    const busy = await loadBusyWindowsForAsset(asset._id, { excludeLockIds: [lock._id] });
    if (intervalConflicts({ startAt: lock.startAt, endAt: lock.endAt }, busy, turnaround)) {
      throw new AppError('Device slot conflict at confirm', 409, 'DEVICE_SLOT_CONFLICT');
    }

    const deviceMaster = lock.deviceMasterId
      ? await DeviceMaster.findOne({ _id: lock.deviceMasterId, isDeleted: false })
      : null;

    const expectedVersion = Number(asset.scheduleVersion) || 0;
    const nextAsset = plain(asset);
    nextAsset.scheduleVersion = expectedVersion + 1;
    nextAsset.updatedAt = nowIso;
    assetDocs.push(nextAsset);

    const reservationId = oid();
    reservationDocs.push({
      _id: reservationId,
      batchId: batch._id,
      lockId: lock._id,
      campId: batch.campId,
      deviceMasterId: lock.deviceMasterId,
      assetId: lock.assetId,
      startAt: lock.startAt,
      endAt: lock.endAt,
      status: 'confirmed',
      clientRequestId: idem || `confirm:${batch._id}:${lock._id}`,
      policySnapshot: buildPolicySnapshot({
        deviceMaster,
        asset,
        bookingHqId,
        bookingCityId,
        serviceModel,
      }),
      slaAnchorAt,
      isDeleted: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      createdBy: actor?._id || null,
      updatedBy: actor?._id || null,
    });

    const lockDoc = plain(lock);
    lockDoc.status = 'converted';
    lockDoc.updatedAt = nowIso;
    lockDocs.push(lockDoc);
  }

  const batchDoc = plain(batch);
  batchDoc.status = 'confirmed';
  batchDoc.updatedAt = nowIso;
  batchDoc.lines = (batchDoc.lines || []).map((line, idx) => ({
    ...line,
    reservationId: reservationDocs[idx]?._id,
    status: 'confirmed',
  }));

  const campUpserts = [];
  if (campPatch && campPatch._id) {
    const nextCamp = { ...campPatch };
    nextCamp.deviceAllocationStatus = computeDeviceAllocationStatus(nextCamp, reservationDocs);
    nextCamp.updatedAt = nowIso;
    campUpserts.push({ collection: 'camp_ops_camps', docs: [nextCamp], replace: true });
  }

  const outbox = {
    _id: oid(),
    eventVersion: 1,
    eventType: 'device_schedule.batch_confirmed',
    payload: {
      batchId: batch._id,
      campId: batch.campId,
      reservationIds: reservationDocs.map((r) => r._id),
    },
    status: 'pending',
    createdAt: nowIso,
    isDeleted: false,
  };

  const confirmExpected = new Map(
    assetDocs.map((doc) => [String(doc._id), Number(doc.scheduleVersion) - 1]),
  );

  const result = await runSchedulingAtomic(async ({ session } = {}) => {
    for (const next of assetDocs) {
      const live = await findAssetForScheduleCas(next._id, session);
      const liveVer = Number(live?.scheduleVersion) || 0;
      const expected = confirmExpected.get(String(next._id));
      if (liveVer !== expected) {
        throw new AppError('Device schedule version conflict', 409, 'DEVICE_SLOT_CONFLICT');
      }
    }
    return {
      upserts: [
        { collection: 'device_allocation_batches', docs: [batchDoc], replace: true },
        { collection: 'device_locks', docs: lockDocs, replace: true },
        { collection: 'device_reservations', docs: reservationDocs, replace: true },
        { collection: 'assets', docs: assetDocs, replace: true },
        { collection: 'device_schedule_outbox', docs: [outbox], replace: true },
        ...campUpserts,
      ],
      result: { batch: batchDoc, reservations: reservationDocs, idempotent: false },
    };
  });

  await writeAudit({
    actorId: actor?._id,
    actorEmail: actor?.email,
    action: 'DEVICE_SCHEDULE.CONFIRM_BATCH',
    entityType: 'DeviceAllocationBatch',
    entityId: batch._id,
    after: { campId: batch.campId, reservations: reservationDocs.length },
    requestId,
  });

  return result;
}

/**
 * Release all confirmed reservations + locks for a camp (reject/cancel/SLA).
 * Optionally upserts campPatch in the same scheduling transaction.
 */
export async function releaseCampDeviceAllocations({
  campId,
  reason = 'released',
  terminalStatus = 'released',
  campPatch = null,
  actor,
  requestId,
}) {
  if (!campId) throw new AppError('campId is required', 400, 'VALIDATION_ERROR');
  const nowIso = new Date().toISOString();
  const [reservations, locks, batches] = await Promise.all([
    DeviceReservation.find({ campId, status: 'confirmed', isDeleted: false }),
    DeviceLock.find({ campId, status: 'active', isDeleted: false }),
    DeviceAllocationBatch.find({
      campId,
      status: { $in: ['locking', 'locked'] },
      isDeleted: false,
    }),
  ]);

  const reservationDocs = (reservations || []).map((row) => {
    const doc = plain(row);
    doc.status = terminalStatus === 'cancelled' ? 'cancelled' : 'released';
    doc.updatedAt = nowIso;
    doc.releaseReason = reason;
    return doc;
  });
  const lockDocs = (locks || []).map((row) => {
    const doc = plain(row);
    doc.status = 'released';
    doc.updatedAt = nowIso;
    return doc;
  });
  const batchDocs = (batches || []).map((row) => {
    const doc = plain(row);
    doc.status = 'released';
    doc.updatedAt = nowIso;
    return doc;
  });

  const assetIds = new Set([
    ...reservationDocs.map((r) => String(r.assetId)),
    ...lockDocs.map((l) => String(l.assetId)),
  ]);
  const assetDocs = [];
  for (const id of assetIds) {
    const asset = await Asset.findOne({ _id: id, isDeleted: false });
    if (!asset) continue;
    const doc = plain(asset);
    doc.scheduleVersion = (Number(doc.scheduleVersion) || 0) + 1;
    doc.updatedAt = nowIso;
    assetDocs.push(doc);
  }

  const outbox = {
    _id: oid(),
    eventVersion: 1,
    eventType: 'device_schedule.camp_released',
    payload: { campId, reason, reservationIds: reservationDocs.map((r) => r._id) },
    status: 'pending',
    createdAt: nowIso,
    isDeleted: false,
  };

  const campUpserts = campPatch?._id
    ? [{ collection: 'camp_ops_camps', docs: [campPatch], replace: true }]
    : [];

  if (!reservationDocs.length && !lockDocs.length && !batchDocs.length && !campUpserts.length) {
    return { releasedReservations: 0, releasedLocks: 0 };
  }

  // Release must not block camp cancel/refuse when Mongo cannot open replica-set TX.
  await runSchedulingAtomic(async () => ({
    upserts: [
      { collection: 'device_reservations', docs: reservationDocs, replace: true },
      { collection: 'device_locks', docs: lockDocs, replace: true },
      { collection: 'device_allocation_batches', docs: batchDocs, replace: true },
      { collection: 'assets', docs: assetDocs, replace: true },
      { collection: 'device_schedule_outbox', docs: [outbox], replace: true },
      ...campUpserts,
    ],
    result: {
      releasedReservations: reservationDocs.length,
      releasedLocks: lockDocs.length,
    },
  }), { allowFallback: true });

  await writeAudit({
    actorId: actor?._id,
    actorEmail: actor?.email,
    action: 'DEVICE_SCHEDULE.RELEASE_CAMP',
    entityType: 'CampOpsCamp',
    entityId: campId,
    after: { reason, releasedReservations: reservationDocs.length },
    requestId,
  });

  return {
    releasedReservations: reservationDocs.length,
    releasedLocks: lockDocs.length,
  };
}

export async function listConfirmedReservationsForCamp(campId) {
  return DeviceReservation.find({ campId, status: 'confirmed', isDeleted: false });
}

export function computeDeviceAllocationStatus(camp, reservations = []) {
  const mappingStatus = camp?.serviceModelMappingStatus || '';
  if (mappingStatus === 'blocked_unmapped') return 'blocked_config';
  // Camp One: only Client Master Service Model HCW + Device (Light/Heavy) needs devices.
  // Client One booking uses device_only. Programme requirement rows alone do not.
  if (!campRequiresDeviceAllocation(camp)) return 'not_required';
  const requirements = Array.isArray(camp?.deviceRequirementsSnapshot)
    ? camp.deviceRequirementsSnapshot
    : [];
  const mandatory = requirements.filter((r) => r.mandatory !== false);
  const confirmed = (reservations || []).filter((r) => r.status === 'confirmed');
  if (!mandatory.length) {
    return confirmed.length ? 'complete' : 'pending';
  }
  if (confirmed.length >= mandatory.length) return 'complete';
  if (confirmed.length > 0) return 'partial';
  return 'pending';
}

export { plain as plainDoc };
