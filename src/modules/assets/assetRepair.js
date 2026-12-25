import { AppError } from '../../utils/helpers.js';
import { TIME_ZONE } from '../../utils/dateFormat.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { DeviceBookingReservation } from '../deviceBooking/deviceBooking.model.js';
import { DeviceReservation } from '../deviceSchedule/deviceSchedule.model.js';
import { assetHasStoredAgreementDocument } from './assetAgreementDocument.js';

export const UNDER_REPAIRS = 'Under Repairs';

/** Repair details on an asset. Blank values are ignored on save unless named in clearKeys. */
export const REPAIR_KEYS = [
  'repairExpectedReturn',
  'repairFromAgreementStatus',
  'repairRequestId',
  'repairStartedAt',
  'repairStartedBy',
];

const REPAIR_CLEARED = {
  repairExpectedReturn: '',
  repairFromAgreementStatus: '',
  repairRequestId: null,
  repairStartedAt: null,
  repairStartedBy: '',
};

/** Calendar day in India as YYYY-MM-DD. */
export function indiaDay(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

export function isUnderRepairsStatus(status) {
  return String(status || '').trim().toLowerCase() === UNDER_REPAIRS.toLowerCase();
}

/** Out for repair from the moment it is raised, whichever screen raised it. Never bookable. */
export function isUnderRepair(asset) {
  if (!asset) return false;
  return isUnderRepairsStatus(asset.agreementStatus)
    || Boolean(asset.repairRequestId)
    || Boolean(asset.openRepairId);
}

/** The tentative return date, as YYYY-MM-DD. */
export function readRepairReturnDate(raw) {
  const date = String(raw || '').trim();
  if (!date) {
    throw new AppError(
      'Expected return date is required when an asset goes for repair',
      400,
      'REPAIR_RETURN_DATE_REQUIRED',
    );
  }
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00.000Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new AppError('Expected return date is not a valid date', 400, 'VALIDATION_ERROR');
  }
  if (date < indiaDay()) {
    throw new AppError('Expected return date cannot be in the past', 400, 'VALIDATION_ERROR');
  }
  return date;
}

/** Fields to set when a repair starts. A machine already in repair keeps what it was before. */
export function repairStartPatch(asset, { returnDate = '', request = null } = {}) {
  const already = isUnderRepairsStatus(asset.agreementStatus);
  return {
    agreementStatus: UNDER_REPAIRS,
    repairExpectedReturn: returnDate || asset.repairExpectedReturn || '',
    repairFromAgreementStatus: already
      ? asset.repairFromAgreementStatus || ''
      : asset.agreementStatus || 'Not Initiated',
    repairRequestId: request?._id || asset.repairRequestId || null,
    repairStartedAt: (already && asset.repairStartedAt) || new Date().toISOString(),
    repairStartedBy: already ? asset.repairStartedBy || 'asset' : request ? 'request' : 'asset',
  };
}

/** Status to give back after a repair: the one before it, or what the agreement on file says. */
async function statusAfterRepair(asset) {
  if (asset.repairFromAgreementStatus) return asset.repairFromAgreementStatus;
  return (await assetHasStoredAgreementDocument(asset._id)) ? 'Agreement Signed' : 'Not Initiated';
}

/** Fields to set when the repair is over and the machine can be used again. */
export async function repairEndPatch(asset) {
  return {
    ...REPAIR_CLEARED,
    ...(isUnderRepairsStatus(asset.agreementStatus)
      ? { agreementStatus: await statusAfterRepair(asset) }
      : {}),
  };
}

export function repairClearedPatch() {
  return { ...REPAIR_CLEARED };
}

/**
 * Where to write a status that comes from an agreement. During a repair it is kept for
 * afterwards, so signing or ending an agreement never puts the machine back up for booking.
 */
export function agreementStatusPatch(asset, status) {
  return isUnderRepairsStatus(asset?.agreementStatus)
    ? { repairFromAgreementStatus: status }
    : { agreementStatus: status };
}

/** Confirmed bookings, from today, that fall on or before the day the machine is due back. */
export async function bookingsDuringRepair(assetId, returnDate = '') {
  const today = indiaDay();
  // An overdue machine is still away, so today is always covered
  const until = returnDate && returnDate < today ? today : returnDate;
  const filter = { assetId, isDeleted: false, status: 'confirmed' };
  const [clientBookings, allocations] = await Promise.all([
    DeviceBookingReservation.find(filter),
    DeviceReservation.find(filter),
  ]);
  const byKey = new Map();
  for (const row of [...(clientBookings || []), ...(allocations || [])]) {
    const date = String(row.campDate || (row.startAt ? indiaDay(row.startAt) : '')).slice(0, 10);
    if (!date || date < today || (until && date > until)) continue;
    byKey.set(String(row.campId || row._id), { row, date });
  }
  const campIds = [...byKey.values()].map(({ row }) => row.campId).filter(Boolean);
  const camps = campIds.length ? await CampOpsCamp.find({ _id: { $in: campIds } }) : [];
  const campById = new Map((camps || []).map((camp) => [String(camp._id), camp]));
  return [...byKey.values()]
    .map(({ row, date }) => {
      const camp = campById.get(String(row.campId || ''));
      return {
        id: String(row._id),
        campDate: date,
        startTime: row.startTime || camp?.startTime || '',
        endTime: row.endTime || camp?.endTime || '',
        campRecordId: row.campId ? String(row.campId) : null,
        campId: camp?.campId || '',
        clientName: camp?.clientName || '',
        city: camp?.city || '',
      };
    })
    .sort((a, b) => `${a.campDate}${a.startTime}`.localeCompare(`${b.campDate}${b.startTime}`));
}
