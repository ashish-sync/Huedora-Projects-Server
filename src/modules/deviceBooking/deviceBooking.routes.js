import { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, AppError } from '../../utils/helpers.js';
import { PERMISSIONS } from '../../config/constants.js';
import { writeAudit } from '../../utils/audit.js';
import { Asset } from '../assets/asset.model.js';
import { isUnderRepair } from '../assets/assetRepair.js';
import { CampOpsClient } from '../campOps/campOps.model.js';
import {
  BOOKABLE_ASSET_STATUSES,
  BOOKING_ALLOCATION_TYPE_LIST,
  DEVICE_BOOKING_DEFAULTS,
  NON_BOOKABLE_ASSET_STATUSES,
} from './deviceBooking.constants.js';
import {
  assertAssetBookableForClient,
  isAssetOutOfUse,
  normalizeBookingAllocationPayload,
  normalizeBookingAllocationType,
} from './deviceBooking.eligibility.js';
import { getTypeAvailabilityCalendar, validateRequestedWindow } from './deviceBooking.availability.js';
import { assertSerialWindowFree } from './deviceBooking.calendar.js';
import {
  confirmSoftLockHold,
  createSoftLockHold,
  releaseSoftLockHold,
} from './deviceBooking.allocate.js';
import { confirmHoldAsCamp } from './deviceBooking.campBridge.js';

const router = Router();
router.use(authenticate);

function publicBookingConfig(asset) {
  return {
    assetId: String(asset._id),
    serialNumber: asset.serialNumber || '',
    deviceNameSnapshot: asset.deviceNameSnapshot || '',
    status: asset.status || '',
    statusBookable: !isUnderRepair(asset) && !isAssetOutOfUse(asset) && BOOKABLE_ASSET_STATUSES.some(
      (s) => s.toLowerCase() === String(asset.status || '').toLowerCase(),
    ),
    operationalHqId: asset.operationalHqId || null,
    operationalStateId: asset.operationalStateId || null,
    operationalStateName: asset.operationalStateName || '',
    operationalStateIds: Array.isArray(asset.operationalStateIds) && asset.operationalStateIds.length
      ? asset.operationalStateIds.map(String)
      : (asset.operationalStateId ? [String(asset.operationalStateId)] : []),
    operationalStateNames: Array.isArray(asset.operationalStateNames) && asset.operationalStateNames.length
      ? asset.operationalStateNames.map(String).filter(Boolean)
      : (asset.operationalStateName ? [String(asset.operationalStateName)] : []),
    operationalDistrictIds: Array.isArray(asset.operationalDistrictIds)
      ? asset.operationalDistrictIds.map(String)
      : [],
    operationalDistrictNames: Array.isArray(asset.operationalDistrictNames)
      ? asset.operationalDistrictNames.map(String).filter(Boolean)
      : [],
    bookingAllocationType: normalizeBookingAllocationType(asset.bookingAllocationType),
    bookingClientIds: Array.isArray(asset.bookingClientIds)
      ? asset.bookingClientIds.map(String)
      : [],
  };
}

router.get(
  '/meta',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ, PERMISSIONS.ASSETS_READ),
  asyncHandler(async (_req, res) => {
    res.json({
      data: {
        allocationTypes: BOOKING_ALLOCATION_TYPE_LIST,
        bookableStatuses: BOOKABLE_ASSET_STATUSES,
        nonBookableStatuses: NON_BOOKABLE_ASSET_STATUSES,
        defaults: DEVICE_BOOKING_DEFAULTS,
        rules: {
          sharedEmptyClients: 'nobody',
          dedicatedRequiresOneClient: true,
          generalOpenToEligibleClients: true,
          explicitAuthorisationOnly: true,
        },
      },
    });
  }),
);

router.get(
  '/assets/:assetId/booking-config',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ, PERMISSIONS.ASSETS_READ),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ _id: req.params.assetId, isDeleted: false });
    if (!asset) throw new AppError('Asset not found', 404, 'NOT_FOUND');
    res.json({ data: publicBookingConfig(asset) });
  }),
);

router.put(
  '/assets/:assetId/booking-config',
  requirePermission(
    PERMISSIONS.DEVICE_SCHEDULE_MANAGE,
    PERMISSIONS.DEVICE_SCHEDULE_TRANSFER,
    PERMISSIONS.ASSETS_WRITE,
  ),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ _id: req.params.assetId, isDeleted: false });
    if (!asset) throw new AppError('Asset not found', 404, 'NOT_FOUND');

    const normalized = normalizeBookingAllocationPayload({
      bookingAllocationType: req.body?.bookingAllocationType ?? asset.bookingAllocationType,
      bookingClientIds: req.body?.bookingClientIds ?? asset.bookingClientIds,
    });
    if (!normalized.ok) {
      throw new AppError(normalized.error, 400, normalized.code || 'VALIDATION_ERROR');
    }

    for (const clientId of normalized.bookingClientIds) {
      const client = await CampOpsClient.findOne({ _id: clientId, isDeleted: false });
      if (!client) {
        throw new AppError(`Client not found: ${clientId}`, 404, 'NOT_FOUND');
      }
    }

    let hqChanged = false;
    if (req.body?.operationalHqId !== undefined) {
      const hqId = req.body.operationalHqId == null || req.body.operationalHqId === ''
        ? null
        : String(req.body.operationalHqId);
      if (String(asset.operationalHqId || '') !== String(hqId || '')) {
        asset.operationalHqId = hqId;
        hqChanged = true;
      }
    }

    const bodyHasStateList = req.body?.operationalStateIds !== undefined;
    const bodyHasStateSingle = req.body?.operationalStateId !== undefined;
    if (bodyHasStateList || bodyHasStateSingle) {
      const { GeoState } = await import('../geo/geo.model.js');
      let stateIds = [];
      if (bodyHasStateList) {
        stateIds = Array.isArray(req.body.operationalStateIds)
          ? req.body.operationalStateIds.map((id) => String(id || '').trim()).filter(Boolean)
          : [];
      } else if (req.body.operationalStateId) {
        stateIds = [String(req.body.operationalStateId)];
      }

      const stateNamesFromBody = Array.isArray(req.body?.operationalStateNames)
        ? req.body.operationalStateNames.map((name) => String(name || '').trim()).filter(Boolean)
        : [];

      if (stateIds.length) {
        const rows = await GeoState.find({
          _id: { $in: stateIds },
          isDeleted: false,
          isActive: true,
        });
        const byId = new Map((rows || []).map((row) => [String(row._id), row]));
        for (const id of stateIds) {
          if (!byId.has(String(id))) {
            throw new AppError(`State not found: ${id}`, 404, 'NOT_FOUND');
          }
        }
        const names = stateIds.map((id, idx) => (
          stateNamesFromBody[idx]
          || String(byId.get(String(id))?.name || '').trim()
          || String(id)
        ));
        asset.operationalStateIds = stateIds;
        asset.operationalStateNames = names;
        asset.operationalStateId = stateIds[0] || null;
        asset.operationalStateName = names[0] || '';
      } else {
        asset.operationalStateIds = [];
        asset.operationalStateNames = [];
        asset.operationalStateId = null;
        asset.operationalStateName = '';
      }
    }

    if (req.body?.operationalDistrictIds !== undefined) {
      asset.operationalDistrictIds = Array.isArray(req.body.operationalDistrictIds)
        ? req.body.operationalDistrictIds.map((id) => String(id || '').trim()).filter(Boolean)
        : [];
    }
    if (req.body?.operationalDistrictNames !== undefined) {
      asset.operationalDistrictNames = Array.isArray(req.body.operationalDistrictNames)
        ? req.body.operationalDistrictNames.map((name) => String(name || '').trim()).filter(Boolean)
        : [];
    }

    const before = {
      bookingAllocationType: asset.bookingAllocationType,
      bookingClientIds: asset.bookingClientIds,
      operationalHqId: asset.operationalHqId,
      operationalStateId: asset.operationalStateId,
      operationalStateIds: asset.operationalStateIds,
      operationalDistrictIds: asset.operationalDistrictIds,
    };

    asset.bookingAllocationType = normalized.bookingAllocationType;
    asset.bookingClientIds = normalized.bookingClientIds;
    asset.updatedBy = req.user?._id;
    await asset.save();

    await writeAudit({
      actorId: req.user?._id,
      actorEmail: req.user?.email,
      action: 'DEVICE_BOOKING.ASSET_CONFIG_UPDATE',
      entityType: 'Asset',
      entityId: asset._id,
      before,
      after: {
        bookingAllocationType: asset.bookingAllocationType,
        bookingClientIds: asset.bookingClientIds,
        operationalHqId: asset.operationalHqId,
        operationalStateId: asset.operationalStateId,
        operationalStateName: asset.operationalStateName,
        operationalStateIds: asset.operationalStateIds,
        operationalStateNames: asset.operationalStateNames,
        operationalDistrictIds: asset.operationalDistrictIds,
        operationalDistrictNames: asset.operationalDistrictNames,
        hqChanged,
      },
      requestId: req.id,
    });

    res.json({ data: publicBookingConfig(asset) });
  }),
);

/** Ops helper: evaluate Stage 1 bookability for a client + optional HQ. */
router.get(
  '/assets/:assetId/bookable-for-client',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ, PERMISSIONS.ASSETS_READ),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ _id: req.params.assetId, isDeleted: false });
    if (!asset) throw new AppError('Asset not found', 404, 'NOT_FOUND');
    const clientId = String(req.query.clientId || '').trim();
    if (!clientId) throw new AppError('clientId is required', 400, 'VALIDATION_ERROR');
    const result = assertAssetBookableForClient({
      asset,
      clientId,
      hqId: req.query.hqId || null,
      requireHq: req.query.requireHq !== 'false',
    });
    res.json({ data: result });
  }),
);

/**
 * Day cells for a device type using Client HQ covering-city overlap.
 * Query: clientId, clientHqIds (csv or repeated), deviceMasterId, fromDate, toDate
 * Optional: campCityId (must sit in Device base ∩ Client HQ overlap)
 */
router.get(
  '/availability/calendar',
  requirePermission(
    PERMISSIONS.DEVICE_SCHEDULE_READ,
    PERMISSIONS.DEVICE_SCHEDULE_BOOK,
    PERMISSIONS.ASSETS_READ,
  ),
  asyncHandler(async (req, res) => {
    const data = await getTypeAvailabilityCalendar({
      clientId: req.query.clientId,
      clientHqIds: req.query.clientHqIds,
      deviceMasterId: req.query.deviceMasterId,
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
      campCityId: req.query.campCityId || null,
    });
    res.json({ data });
  }),
);

/** Stage 2: validate wall-clock window + optional serial free check. */
router.post(
  '/availability/check-window',
  requirePermission(
    PERMISSIONS.DEVICE_SCHEDULE_READ,
    PERMISSIONS.DEVICE_SCHEDULE_BOOK,
    PERMISSIONS.ASSETS_READ,
  ),
  asyncHandler(async (req, res) => {
    const campDate = req.body?.campDate;
    const startTime = req.body?.startTime;
    const endTime = req.body?.endTime;
    const built = validateRequestedWindow({ campDate, startTime, endTime });
    let serial = null;
    if (req.body?.assetId) {
      serial = await assertSerialWindowFree({
        assetId: req.body.assetId,
        campDate,
        startTime,
        endTime,
        excludeReservationId: req.body?.excludeReservationId,
      });
      if (!serial.ok) {
        throw new AppError(serial.message, 409, serial.code);
      }
    }
    res.json({
      data: {
        window: { startAt: built.startAt, endAt: built.endAt },
        serialFree: serial ? true : null,
      },
    });
  }),
);

/**
 * Stage 3: auto-pick serials for type+qty and soft-lock the window.
 * Body: clientId, clientHqIds, campDate, startTime, endTime, requirements[{deviceMasterId,quantity}],
 * optional campCityId
 */
router.post(
  '/holds',
  requirePermission(
    PERMISSIONS.DEVICE_SCHEDULE_BOOK,
    PERMISSIONS.DEVICE_SCHEDULE_MANAGE,
  ),
  asyncHandler(async (req, res) => {
    const data = await createSoftLockHold({
      clientId: req.body?.clientId,
      clientHqIds: req.body?.clientHqIds,
      campDate: req.body?.campDate,
      startTime: req.body?.startTime,
      endTime: req.body?.endTime,
      campCityId: req.body?.campCityId || null,
      requirements: req.body?.requirements,
      holderId: req.user?._id || null,
      softLockMinutes: req.body?.softLockMinutes,
    });
    await writeAudit({
      actorId: req.user?._id,
      actorEmail: req.user?.email,
      action: 'DEVICE_BOOKING.SOFT_LOCK_CREATE',
      entityType: 'DeviceBookingHold',
      entityId: data.softLockToken,
      after: {
        softLockToken: data.softLockToken,
        softLockExpiresAt: data.softLockExpiresAt,
        reservationCount: data.reservations?.length || 0,
        clientId: data.clientId,
        campDate: data.campDate,
      },
      requestId: req.id,
    });
    res.status(201).json({ data });
  }),
);

/**
 * Stage 3–4: confirm soft lock.
 * - body.createCamp !== false (default): create Camp One camp (Pending Confirmation) + bind serials
 * - body.campId only: attach hold to an existing camp without creating one
 */
router.post(
  '/holds/:token/confirm',
  requirePermission(
    PERMISSIONS.DEVICE_SCHEDULE_BOOK,
    PERMISSIONS.DEVICE_SCHEDULE_MANAGE,
  ),
  asyncHandler(async (req, res) => {
    const attachOnly = Boolean(req.body?.campId) && req.body?.createCamp === false;
    let data;
    if (attachOnly) {
      data = await confirmSoftLockHold({
        softLockToken: req.params.token,
        campId: req.body.campId,
      });
    } else {
      data = await confirmHoldAsCamp({
        softLockToken: req.params.token,
        camp: {
          ...(req.body?.camp || {}),
          clientId: req.body?.clientId ?? req.body?.camp?.clientId,
          clientMasterId: req.body?.clientMasterId ?? req.body?.camp?.clientMasterId,
          campDate: req.body?.campDate ?? req.body?.camp?.campDate,
          startTime: req.body?.startTime ?? req.body?.camp?.startTime,
          endTime: req.body?.endTime ?? req.body?.camp?.endTime,
          cityId: req.body?.cityId ?? req.body?.campCityId ?? req.body?.camp?.cityId,
          city: req.body?.city ?? req.body?.camp?.city,
          state: req.body?.state ?? req.body?.camp?.state,
          district: req.body?.district ?? req.body?.camp?.district,
          doctorName: req.body?.doctorName ?? req.body?.camp?.doctorName,
          campaignType: req.body?.campaignType ?? req.body?.camp?.campaignType,
          campName: req.body?.campName ?? req.body?.camp?.campName,
          remarks: req.body?.remarks ?? req.body?.camp?.remarks,
        },
        actor: req.user,
        requestId: req.id,
      });
    }
    await writeAudit({
      actorId: req.user?._id,
      actorEmail: req.user?.email,
      action: 'DEVICE_BOOKING.SOFT_LOCK_CONFIRM',
      entityType: 'DeviceBookingHold',
      entityId: attachOnly ? data.softLockToken : data.hold?.softLockToken,
      after: attachOnly
        ? {
          status: data.status,
          campId: data.campId,
          reservationCount: data.reservations?.length || 0,
        }
        : {
          status: data.hold?.status,
          campId: data.camp?.id,
          campDisplayId: data.camp?.campId,
          paymentSubmitStatus: data.camp?.paymentSubmitStatus,
          reservationCount: data.hold?.reservations?.length || 0,
        },
      requestId: req.id,
    });
    res.json({ data });
  }),
);

/** Stage 3: release soft lock and free serials. */
router.delete(
  '/holds/:token',
  requirePermission(
    PERMISSIONS.DEVICE_SCHEDULE_BOOK,
    PERMISSIONS.DEVICE_SCHEDULE_MANAGE,
  ),
  asyncHandler(async (req, res) => {
    const data = await releaseSoftLockHold({
      softLockToken: req.params.token,
      reason: req.body?.reason || req.query?.reason || '',
    });
    await writeAudit({
      actorId: req.user?._id,
      actorEmail: req.user?.email,
      action: 'DEVICE_BOOKING.SOFT_LOCK_RELEASE',
      entityType: 'DeviceBookingHold',
      entityId: data.softLockToken,
      after: {
        status: data.status,
        reservationCount: data.reservations?.length || 0,
      },
      requestId: req.id,
    });
    res.json({ data });
  }),
);

export default router;
