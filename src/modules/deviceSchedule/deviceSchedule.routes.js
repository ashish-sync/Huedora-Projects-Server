import { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, AppError } from '../../utils/helpers.js';
import { PERMISSIONS } from '../../config/constants.js';
import { canRequestCamps } from '../campOps/campOps.auth.js';
import { Asset } from '../assets/asset.model.js';
import { AssetLocationVerification } from './deviceSchedule.model.js';
import { verifyAssetPhysicalLocation, transferAssetOperationalGeo } from './locationVerification.js';
import { assertAssetEligibleForAutoAllocation } from './allocationEligibility.js';
import { DEVICE_SCHEDULE_DEFAULTS, requireMongoTransactionsForScheduling } from './deviceSchedule.config.js';
import { env } from '../../config/env.js';
import {
  createLockBatch,
  confirmLockBatch,
  allocateAndLockBatch,
  expireStaleLocks,
  listConfirmedReservationsForCamp,
  computeDeviceAllocationStatus,
} from './reservationLedger.js';
import { sweepPendingCampReservationSla } from './sla.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { campWindowToUtcIso } from './timeWindows.js';
import {
  listBookableClientsForDeviceType,
  listClientDeviceEntitlements,
  listClientDeviceGeoGrants,
  listProgrammeDeviceRequirements,
  replaceClientDeviceEntitlements,
  replaceClientDeviceGeoGrants,
  replaceProgrammeDeviceRequirements,
} from './clientMapping.js';
import { DeviceMaster } from '../devices/device.model.js';

const router = Router();
router.use(authenticate);

/** Program Config editors use Camp system roles, not device-schedule:manage. */
function requireProgrammeDeviceEditor(req, res, next) {
  if (!req.user) return next(new AppError('Authentication required', 401, 'UNAUTHORIZED'));
  if (canRequestCamps(req.user)) return next();
  return requirePermission(
    PERMISSIONS.DEVICE_SCHEDULE_MANAGE,
    PERMISSIONS.CAMPS_APPROVE,
    PERMISSIONS.CAMPS_REQUEST,
    PERMISSIONS.HQ_MASTER,
    PERMISSIONS.DEVICES_WRITE,
  )(req, res, next);
}

router.get(
  '/meta',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ),
  asyncHandler(async (_req, res) => {
    res.json({
      data: {
        defaults: DEVICE_SCHEDULE_DEFAULTS,
        requireMongoTransactions: requireMongoTransactionsForScheduling(),
        isProd: env.isProd,
        v1: {
          autoAllocateStatuses: DEVICE_SCHEDULE_DEFAULTS.autoAllocateStatuses,
          locationSource: 'asset_one_verification',
          movementOne: 'deferred_to_v2',
          realtime: 'outbox_poll_etag',
        },
      },
    });
  }),
);

router.get(
  '/assets/:assetId/location-verification',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ, PERMISSIONS.ASSETS_READ),
  asyncHandler(async (req, res) => {
    const row = await AssetLocationVerification.findOne({
      assetId: req.params.assetId,
      isCurrent: true,
      isDeleted: false,
    });
    res.json({ data: row || null });
  }),
);

router.post(
  '/assets/:assetId/location-verification',
  requirePermission(
    PERMISSIONS.DEVICE_SCHEDULE_VERIFY_LOCATION,
    PERMISSIONS.DEVICE_SCHEDULE_MANAGE,
    PERMISSIONS.ASSETS_WRITE,
  ),
  asyncHandler(async (req, res) => {
    const row = await verifyAssetPhysicalLocation({
      assetId: req.params.assetId,
      hqId: req.body?.hqId,
      cityId: req.body?.cityId,
      cityName: req.body?.cityName,
      actor: req.user,
      requestId: req.id,
      validityDays: req.body?.validityDays,
    });
    res.status(201).json({ data: row });
  }),
);

router.post(
  '/assets/:assetId/operational-transfer',
  requirePermission(
    PERMISSIONS.DEVICE_SCHEDULE_TRANSFER,
    PERMISSIONS.DEVICE_SCHEDULE_MANAGE,
    PERMISSIONS.ASSETS_WRITE,
  ),
  asyncHandler(async (req, res) => {
    if (!String(req.body?.reason || '').trim()) {
      throw new AppError('Transfer reason is required', 400, 'VALIDATION_ERROR');
    }
    const result = await transferAssetOperationalGeo({
      assetId: req.params.assetId,
      toHqId: req.body?.toHqId,
      toCityId: req.body?.toCityId,
      toCityName: req.body?.toCityName,
      reason: req.body?.reason,
      actor: req.user,
      requestId: req.id,
    });
    res.json({ data: result });
  }),
);

/** Debug/ops helper: evaluate V1 auto-allocation eligibility for one asset. */
router.get(
  '/assets/:assetId/allocation-eligibility',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ _id: req.params.assetId, isDeleted: false });
    if (!asset) throw new AppError('Asset not found', 404, 'NOT_FOUND');
    const result = await assertAssetEligibleForAutoAllocation({
      asset,
      bookingHqId: req.query.hqId || asset.operationalHqId,
      bookingCityId: req.query.cityId || asset.assignedCityId,
    });
    res.json({ data: result });
  }),
);

router.post(
  '/camps/:campId/allocate',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_BOOK),
  asyncHandler(async (req, res) => {
    const result = await allocateAndLockBatch({
      campId: req.params.campId,
      clientRequestId: req.body?.clientRequestId || req.get('Idempotency-Key'),
      holderUserId: req.user?._id,
      holderChannel: req.body?.holderChannel || 'tylo',
      lockTtlMinutes: req.body?.lockTtlMinutes,
      confirm: req.body?.confirm !== false,
      actor: req.user,
      requestId: req.id,
    });
    res.status(result.idempotent ? 200 : 201).json({ data: result });
  }),
);

router.post(
  '/batches',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_BOOK),
  asyncHandler(async (req, res) => {
    const campId = req.body?.campId;
    const camp = await CampOpsCamp.findOne({ _id: campId, isDeleted: false });
    if (!camp) throw new AppError('Camp not found', 404, 'NOT_FOUND');

    let startAt = req.body?.startAt;
    let endAt = req.body?.endAt;
    if (!startAt || !endAt) {
      const window = campWindowToUtcIso(camp.campDate, camp.startTime, camp.endTime);
      if (!window) throw new AppError('Camp schedule is incomplete for booking', 400, 'VALIDATION_ERROR');
      startAt = window.startAt;
      endAt = window.endAt;
    }

    const result = await createLockBatch({
      campId: camp._id,
      lines: req.body?.lines || [],
      startAt,
      endAt,
      clientRequestId: req.body?.clientRequestId || req.get('Idempotency-Key'),
      holderUserId: req.user?._id,
      holderChannel: 'tylo',
      bookingHqId: req.body?.hqId || camp.hqId,
      bookingCityId: req.body?.cityId || camp.cityId,
      lockTtlMinutes: req.body?.lockTtlMinutes,
      actor: req.user,
      requestId: req.id,
    });
    res.status(result.idempotent ? 200 : 201).json({ data: result });
  }),
);

router.post(
  '/batches/:batchId/confirm',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_BOOK),
  asyncHandler(async (req, res) => {
    const campId = req.body?.campId;
    let campPatch = null;
    if (campId) {
      const camp = await CampOpsCamp.findOne({ _id: campId, isDeleted: false });
      if (!camp) throw new AppError('Camp not found', 404, 'NOT_FOUND');
      campPatch = typeof camp.toObject === 'function' ? camp.toObject() : { ...camp };
    }

    const result = await confirmLockBatch({
      batchId: req.params.batchId,
      clientRequestId: req.body?.clientRequestId || req.get('Idempotency-Key'),
      bookingHqId: req.body?.hqId || campPatch?.hqId,
      bookingCityId: req.body?.cityId || campPatch?.cityId,
      serviceModel: req.body?.serviceModel || campPatch?.serviceModelCanonical || '',
      actor: req.user,
      requestId: req.id,
      campPatch,
    });

    res.json({ data: result });
  }),
);

router.post(
  '/maintenance/expire-locks',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_MANAGE),
  asyncHandler(async (_req, res) => {
    const result = await expireStaleLocks();
    res.json({ data: result });
  }),
);

router.post(
  '/maintenance/sweep-sla',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_MANAGE),
  asyncHandler(async (req, res) => {
    const result = await sweepPendingCampReservationSla({
      actor: req.user,
      slaHours: req.body?.slaHours,
    });
    res.json({ data: result });
  }),
);

router.get(
  '/camps/:campId/reservations',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ),
  asyncHandler(async (req, res) => {
    const rows = await listConfirmedReservationsForCamp(req.params.campId);
    res.json({ data: rows });
  }),
);

router.get(
  '/clients/:clientId/geo-grants',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ, PERMISSIONS.CAMPS_APPROVE, PERMISSIONS.CAMPS_REQUEST),
  asyncHandler(async (req, res) => {
    const rows = await listClientDeviceGeoGrants(req.params.clientId);
    res.json({ data: rows });
  }),
);

router.put(
  '/clients/:clientId/geo-grants',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_MANAGE, PERMISSIONS.CAMPS_APPROVE, PERMISSIONS.HQ_MASTER),
  asyncHandler(async (req, res) => {
    const rows = await replaceClientDeviceGeoGrants({
      clientId: req.params.clientId,
      grants: req.body?.grants || [],
      actor: req.user,
      requestId: req.id,
    });
    res.json({ data: rows });
  }),
);

router.get(
  '/clients/:clientId/entitlements',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ, PERMISSIONS.CAMPS_APPROVE, PERMISSIONS.CAMPS_REQUEST),
  asyncHandler(async (req, res) => {
    const rows = await listClientDeviceEntitlements(req.params.clientId);
    res.json({ data: rows });
  }),
);

router.put(
  '/clients/:clientId/entitlements',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_MANAGE, PERMISSIONS.CAMPS_APPROVE, PERMISSIONS.HQ_MASTER),
  asyncHandler(async (req, res) => {
    const rows = await replaceClientDeviceEntitlements({
      clientId: req.params.clientId,
      deviceMasterIds: req.body?.deviceMasterIds || [],
      actor: req.user,
      requestId: req.id,
    });
    res.json({ data: rows });
  }),
);

/** Device types available for Client Master Program Config — unique Product names/codes. */
router.get(
  '/device-types',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ, PERMISSIONS.CAMPS_APPROVE, PERMISSIONS.CAMPS_REQUEST, PERMISSIONS.ASSETS_READ),
  asyncHandler(async (_req, res) => {
    const { listDeviceTypeOptions } = await import('./clientMapping.js');
    const rows = await listDeviceTypeOptions();
    res.json({ data: rows });
  }),
);

router.get(
  '/programmes/:clientMasterId/device-requirements',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ, PERMISSIONS.CAMPS_APPROVE, PERMISSIONS.CAMPS_REQUEST),
  asyncHandler(async (req, res) => {
    const rows = await listProgrammeDeviceRequirements(req.params.clientMasterId);
    res.json({ data: rows });
  }),
);

/**
 * Programmes (clients) that selected this Asset Name / device type in Program Config.
 * Powers Asset One booking authorisation dropdown.
 */
router.get(
  '/device-types/:deviceMasterId/bookable-clients',
  requirePermission(
    PERMISSIONS.DEVICE_SCHEDULE_READ,
    PERMISSIONS.ASSETS_READ,
    PERMISSIONS.CAMPS_APPROVE,
  ),
  asyncHandler(async (req, res) => {
    const rows = await listBookableClientsForDeviceType(req.params.deviceMasterId);
    res.json({ data: rows });
  }),
);

router.put(
  '/programmes/:clientMasterId/device-requirements',
  requireProgrammeDeviceEditor,
  asyncHandler(async (req, res) => {
    const rows = await replaceProgrammeDeviceRequirements({
      clientMasterId: req.params.clientMasterId,
      clientId: req.body?.clientId,
      requirements: req.body?.requirements || [],
      actor: req.user,
      requestId: req.id,
    });
    res.json({ data: rows });
  }),
);

export default router;
