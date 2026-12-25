import { AppError } from '../../utils/helpers.js';
import { assertAdvanceBookingAllowed } from '../campOps/campAdvanceBooking.js';
import { normalizeCampName } from '../campOps/campOps.constants.js';
import { CampOpsCamp, CampOpsClient } from '../campOps/campOps.model.js';
import {
  captureSubmissionTracking,
  generateCampId,
} from '../campOps/campOps.helpers.js';
import { createCampEnsuringNoDuplicate, CampDuplicateError } from '../campOps/campDuplicate.js';
import {
  assertHeldDevicesNotInRepair,
  confirmSoftLockHold,
  cancelReservationsForCamp,
  publicReservationDto,
} from './deviceBooking.allocate.js';
import { DeviceBookingReservation } from './deviceBooking.model.js';
import { isActiveReservation } from './deviceBooking.calendar.js';

function trimStr(value) {
  return value == null ? '' : String(value).trim();
}

function buildRequirementsSnapshot(reservations = []) {
  const byType = new Map();
  for (const row of reservations || []) {
    const typeId = String(row.deviceMasterId || '');
    if (!typeId) continue;
    const entry = byType.get(typeId) || {
      deviceMasterId: typeId,
      quantity: 0,
      assetIds: [],
      serialNumbers: [],
    };
    entry.quantity += 1;
    if (row.assetId) entry.assetIds.push(String(row.assetId));
    byType.set(typeId, entry);
  }
  return [...byType.values()];
}

async function loadHoldRows(softLockToken) {
  const token = trimStr(softLockToken);
  if (!token) throw new AppError('softLockToken is required', 400, 'VALIDATION_ERROR');
  const rows = await DeviceBookingReservation.find({
    softLockToken: token,
    status: 'soft_lock',
    isDeleted: false,
  });
  const now = Date.now();
  const active = (rows || []).filter((row) => isActiveReservation(row, now));
  if (!active.length) {
    throw new AppError('Soft lock not found or expired', 404, 'HOLD_NOT_FOUND');
  }
  return active;
}

/**
 * Confirm soft lock → create Camp One camp (Pending Confirmation) + bind reservations.
 * Camp lands in request review with payment_not_checked (UI: Pending Confirmation).
 */
export async function confirmHoldAsCamp({
  softLockToken,
  camp: campInput = {},
  actor = null,
  requestId = null,
  /** Programme Booking Notice (working hours). Omit to skip the lead-time check. */
  bookingNoticeHours,
} = {}) {
  const holdRows = await loadHoldRows(softLockToken);
  await assertHeldDevicesNotInRepair(holdRows);
  const sample = holdRows[0];
  const clientId = trimStr(campInput.clientId || sample.clientId);
  if (!clientId) throw new AppError('clientId is required', 400, 'VALIDATION_ERROR');

  const client = await CampOpsClient.findOne({ _id: clientId, isDeleted: false });
  if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');

  const campDate = trimStr(campInput.campDate || sample.campDate).slice(0, 10);
  const startTime = trimStr(campInput.startTime || sample.startTime);
  const endTime = trimStr(campInput.endTime || sample.endTime);
  if (!campDate || !startTime || !endTime) {
    throw new AppError('campDate, startTime and endTime are required', 400, 'VALIDATION_ERROR');
  }
  if (bookingNoticeHours !== undefined) {
    assertAdvanceBookingAllowed({ campDate, startTime }, new Date(), {
      requiredHours: bookingNoticeHours,
    });
  }

  const cityId = trimStr(campInput.cityId || campInput.campCityId);
  const city = trimStr(campInput.city || campInput.cityName);
  const doctorName = trimStr(campInput.doctorName) || 'Device booking';
  const doctorCode = trimStr(campInput.doctorCode);
  const speciality = trimStr(campInput.speciality) || 'General Practitioner';
  const campAddress = trimStr(campInput.campAddress);
  const contactPersonLevel = trimStr(campInput.contactPersonLevel);
  const fieldPersonName = trimStr(campInput.fieldPersonName || campInput.contactPersonName);
  const fieldPersonPhone = trimStr(campInput.fieldPersonPhone || campInput.contactPersonPhone);
  const contactPersons = Array.isArray(campInput.contactPersons) && campInput.contactPersons.length
    ? campInput.contactPersons.map((row) => ({
      level: trimStr(row?.level) || contactPersonLevel,
      name: trimStr(row?.name) || fieldPersonName,
      phone: trimStr(row?.phone) || fieldPersonPhone,
    })).filter((row) => row.name || row.phone || row.level)
    : (fieldPersonName || fieldPersonPhone || contactPersonLevel
      ? [{ level: contactPersonLevel, name: fieldPersonName, phone: fieldPersonPhone }]
      : []);
  const expectedPatientsRaw = campInput.expectedPatients;
  const expectedPatients = expectedPatientsRaw === '' || expectedPatientsRaw == null
    ? 0
    : Number(expectedPatientsRaw);
  const campaignType = trimStr(campInput.campaignType || campInput.campName) || 'Diagnostics';
  const requirementsSnapshot = buildRequirementsSnapshot(holdRows);

  const tracking = captureSubmissionTracking();
  let camp;
  try {
    camp = await createCampEnsuringNoDuplicate(CampOpsCamp, {
      campId: await generateCampId(campDate),
      clientId: client._id,
      clientName: client.name || '',
      doctorName,
      doctorCode,
      speciality,
      campaignType,
      campName: trimStr(campInput.campName) || campaignType,
      campDate,
      startTime,
      endTime,
      campAddress,
      city,
      cityId,
      state: trimStr(campInput.state),
      district: trimStr(campInput.district),
      zone: trimStr(campInput.zone),
      pincode: trimStr(campInput.pincode || campInput.pinCode),
      hq: trimStr(campInput.hq),
      hqId: null,
      expectedPatients: Number.isFinite(expectedPatients) ? expectedPatients : 0,
      contactPersonLevel: contactPersonLevel || contactPersons[0]?.level || '',
      fieldPersonName: fieldPersonName || contactPersons[0]?.name || '',
      fieldPersonPhone: fieldPersonPhone || contactPersons[0]?.phone || '',
      contactPersons,
      googlePlaceId: trimStr(campInput.googlePlaceId),
      latitude: campInput.latitude === '' || campInput.latitude == null
        ? null
        : Number(campInput.latitude),
      longitude: campInput.longitude === '' || campInput.longitude == null
        ? null
        : Number(campInput.longitude),
      addressManualEntry: campInput.addressManualEntry !== false,
      status: 'pending_review',
      lifecycleStage: 'request',
      requestReviewStatus: 'review_pending',
      paymentSubmitStatus: 'payment_not_checked',
      executionStatus: 'Camp Scheduled',
      assignmentStatus: 'Unassigned',
      source: 'api',
      serviceModelCanonical: 'device_only',
      deviceAllocationStatus: 'complete',
      deviceRequirementsSnapshot: requirementsSnapshot,
      requestDate: tracking.submittedAt?.slice(0, 10) || campDate,
      createdById: actor?._id || null,
      createdByEmail: actor?.email || 'device-booking',
      clientOneRaisedByMemberId: trimStr(
        campInput.clientOneRaisedByMemberId
          || actor?.clientOneRaisedByMemberId
          || (String(actor?.email || '').startsWith('client-one-member:')
            ? String(actor.email).slice('client-one-member:'.length)
            : '')
          || actor?._id
          || '',
      ) || null,
      ...tracking,
      remarks: trimStr(campInput.remarks) || 'Created from Client One device booking',
    }, {
      client,
      row: {
        clientName: client.name,
        doctorName,
        campaignType,
        campDate,
        startTime,
      },
    });
  } catch (err) {
    if (err instanceof CampDuplicateError) {
      throw new AppError(err.message, 409, 'DUPLICATE_CAMP');
    }
    throw err;
  }

  // createCampEnsuringNoDuplicate may recompute device snapshot from legacy mapping —
  // restore the booking allocation we already soft-locked.
  camp.serviceModelCanonical = 'device_only';
  camp.deviceAllocationStatus = 'complete';
  camp.deviceRequirementsSnapshot = requirementsSnapshot;
  await camp.save();

  const confirmed = await confirmSoftLockHold({
    softLockToken,
    campId: camp._id,
  });

  // Stamp clientMasterId if provided
  const clientMasterId = trimStr(campInput.clientMasterId);
  if (clientMasterId) {
    for (const row of confirmed.reservations || []) {
      const live = await DeviceBookingReservation.findOne({ _id: row.id, isDeleted: false });
      if (!live) continue;
      live.clientMasterId = clientMasterId;
      live.updatedAt = new Date().toISOString();
      await live.save();
    }
  }

  void requestId;
  return {
    camp: {
      id: String(camp._id),
      campId: camp.campId,
      status: camp.status,
      lifecycleStage: camp.lifecycleStage,
      paymentSubmitStatus: camp.paymentSubmitStatus,
      deviceAllocationStatus: camp.deviceAllocationStatus,
      campDate: camp.campDate,
      startTime: camp.startTime,
      endTime: camp.endTime,
      clientId: String(camp.clientId),
      clientName: camp.clientName || '',
    },
    hold: {
      softLockToken: confirmed.softLockToken,
      status: confirmed.status,
      reservations: confirmed.reservations,
    },
  };
}

/**
 * Free device-booking serials when a Camp One camp is cancelled / refused.
 */
export async function releaseDeviceBookingForCamp(campId, { reason = '', channel = 'camp_cancel' } = {}) {
  return cancelReservationsForCamp({ campId, reason, channel });
}

export { buildRequirementsSnapshot, publicReservationDto };
