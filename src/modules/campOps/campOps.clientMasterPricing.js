/**
 * Client Master pricing units → Camp One / Financial stage revenue auto-calc.
 *
 * Camp Revenue:
 *   Non-Chargeable → all revenue parts 0
 *   Partial → Camp Revenue blank/manual (not auto-filled from units)
 *   Chargeable + Executed → executedCampUnit
 *   Chargeable + Cancelled by Tylo/Client → cancelledCampUnit
 *
 * Overtime Revenue:
 *   (max(0, Total Hours − Camp Duration) in minutes ÷ 60) × OT Unit, rounded only at the end
 *
 * Travel Revenue:
 *   max(0, kmRoundTrip − minKms) × kmsUnit
 *
 * Other Revenue (default; manually overridable):
 *   max(0, patientsScreened − minPatients) × extPatientUnit
 */

import { CampOpsClientMaster } from './campOps.model.js';
import { normalizeCampName } from './campOps.constants.js';

function trimStr(value) {
  return String(value ?? '').trim();
}

function normalizeDivisionKey(value) {
  return trimStr(value)
    .toLowerCase()
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ');
}

function normalizeMethodKey(value) {
  return normalizeDivisionKey(normalizeCampName(value) || value);
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function roundMoney(value) {
  return Math.round(num(value) * 100) / 100;
}

/** Parse Client Master Camp Duration (`4:00`, `4:30`, `3 Hours`) to decimal hours. */
export function parseCampDurationToHours(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return 0;
  const clock = raw.match(/^(\d{1,2}):([0-5]\d)$/);
  if (clock) {
    return Math.round((Number(clock[1]) + Number(clock[2]) / 60) * 100) / 100;
  }
  const hoursOnly = raw.match(/^(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)?$/i);
  if (hoursOnly) return num(hoursOnly[1]);
  const n = num(raw, NaN);
  return Number.isFinite(n) ? n : 0;
}

/** Decimal hours → Program Config style clock (`4`, `4.5` → `4:00`, `4:30`). */
export function formatHoursAsCampDuration(hours) {
  const value = num(hours, NaN);
  if (!Number.isFinite(value) || value <= 0) return '';
  const totalMins = Math.round(value * 60);
  const hh = Math.floor(totalMins / 60);
  const mm = totalMins % 60;
  return `${hh}:${String(mm).padStart(2, '0')}`;
}

/**
 * Overtime in whole minutes = Total Hours − Program Configuration Camp Duration.
 * Hours are stored to 2 decimals (2 h 13 min = 2.22), which always leads back to
 * the exact minute. Money is worked out from these minutes, never from those hours.
 * Never falls back to scheduled durationHours.
 */
export function computeOvertimeMinutes(totalHours, { campDuration = '' } = {}) {
  const billedMinutes = Math.round(parseCampDurationToHours(campDuration) * 60);
  const minutes = Math.round(num(totalHours, NaN) * 60);
  if (!Number.isFinite(minutes) || billedMinutes <= 0) return 0;
  return Math.max(0, minutes - billedMinutes);
}

/** Extra Hours to 2 decimals, for storing and showing only. */
export function computeOvertimeHours(totalHours, options = {}) {
  return Math.round((computeOvertimeMinutes(totalHours, options) / 60) * 100) / 100;
}

/** (minutes ÷ 60) × hourly rate, rounded once at the end. */
export function overtimeCharge(minutes, hourlyRate) {
  return roundMoney((minutes * num(hourlyRate)) / 60);
}

/** Overtime $ as it was worked out before: from hours already rounded to 2 decimals. */
function roundedHoursCharge(totalHours, campDuration, otUnit) {
  const billedHours = parseCampDurationToHours(campDuration);
  if (billedHours <= 0) return 0;
  return roundMoney(Math.max(0, Math.round((num(totalHours) - billedHours) * 100) / 100) * otUnit);
}

/** Payment confirmed or paid: the amounts on the camp are final. */
export function isPaymentSettled(camp = {}) {
  const key = (value) => trimStr(value).toLowerCase().replace(/\s+/g, '_');
  return ['payment_confirmed', 'confirmed', 'validation_completed'].includes(key(camp.paymentSubmitStatus))
    || ['paid', 'payment_completed', 'paid_in_full'].includes(key(camp.financePaymentStatus));
}

/**
 * True when the stored overtime $ is an old automatic amount, not one typed by hand:
 * - (Total Hours − scheduled durationHours) × OT Unit, from before Program
 *   Configuration camp duration drove Extra hours; or
 * - the right hours, rounded to 2 decimals before multiplying. Camps whose payment
 *   is confirmed or paid keep that amount.
 */
export function looksLikeStaleOvertime(camp = {}, pricing = null) {
  const otUnit = num(pricing?.otUnit);
  if (!(otUnit > 0)) return false;
  const stored = num(camp.overtimeRevenue);
  if (!(stored > 0)) return false;
  const hours = num(camp.totalHours, NaN);
  if (!Number.isFinite(hours)) return false;
  const campDuration = pricing.campDuration || camp.clientMasterCampDuration;
  const scheduled = formatHoursAsCampDuration(camp.durationHours);
  const minutes = computeOvertimeMinutes(hours, { campDuration });
  if (stored === overtimeCharge(minutes, otUnit)) return false;
  if (
    computeOvertimeMinutes(hours, { campDuration: scheduled }) !== minutes
    && stored === roundedHoursCharge(hours, scheduled, otUnit)
  ) return true;
  return !isPaymentSettled(camp) && stored === roundedHoursCharge(hours, campDuration, otUnit);
}

/**
 * The overtime $ after the camp's hours changed, or null when it should stay: the hours are the
 * same to the minute, there were none before, or the programme has no overtime rate or duration.
 * The amount belongs to the times, so one typed for the old times is worked out again too.
 */
export function overtimeAfterTimeChange(previousHours, totalHours, pricing = null) {
  const otUnit = num(pricing?.otUnit);
  const minutes = (hours) => Math.round(num(hours) * 60);
  if (!(otUnit > 0) || !(parseCampDurationToHours(pricing.campDuration) > 0)) return null;
  if (!(minutes(previousHours) > 0) || !(minutes(totalHours) > 0) || minutes(previousHours) === minutes(totalHours)) return null;
  return overtimeCharge(computeOvertimeMinutes(totalHours, pricing), otUnit);
}

/** The amount is exactly what these hours cost, by the calculation now or the one before it. */
export function chargedForHours(amount, hours, pricing = {}) {
  return [
    overtimeCharge(computeOvertimeMinutes(hours, pricing), pricing.otUnit),
    roundedHoursCharge(hours, pricing.campDuration, num(pricing.otUnit)),
  ].includes(num(amount));
}

function normalizeExecutionStatus(executionStatus) {
  const value = trimStr(executionStatus);
  if (value === 'Rejected') return 'Refused';
  return value;
}

export function extractClientMasterPricingUnits(record = {}) {
  if (!record) return null;
  return {
    executedCampUnit: num(record.executedCampUnit),
    cancelledCampUnit: num(record.cancelledCampUnit),
    otUnit: num(record.otUnit),
    minimumPatientCovered: num(record.minimumPatientCovered),
    minimumKmsCovered: num(record.minimumKmsCovered),
    extPatientUnit: num(record.extPatientUnit),
    kmsUnit: num(record.kmsUnit),
    campDuration: trimStr(record.campDuration),
    clientMasterId: record._id ? String(record._id) : '',
    programName: trimStr(record.programName || record.drugTherapyName),
    campName: trimStr(record.campName),
  };
}

/** Pick the best Client Master row for a camp (exact division+method, else division). */
export function resolveClientMasterPricingFromRecords(
  records = [],
  { campaignType = '', campaignName = '' } = {},
) {
  const divisionKey = normalizeDivisionKey(campaignType);
  const methodKey = normalizeMethodKey(campaignName);
  const activeRecords = (records || []).filter((record) => record?.isActive !== false && !record?.isDeleted);

  if (divisionKey && methodKey) {
    const exact = activeRecords.find((record) => (
      normalizeDivisionKey(record.programName || record.drugTherapyName) === divisionKey
      && normalizeMethodKey(record.campName) === methodKey
    ));
    if (exact) return extractClientMasterPricingUnits(exact);
  }

  if (divisionKey) {
    const byDivision = activeRecords.find((record) => (
      normalizeDivisionKey(record.programName || record.drugTherapyName) === divisionKey
    ));
    if (byDivision) return extractClientMasterPricingUnits(byDivision);
  }

  if (activeRecords.length === 1) {
    return extractClientMasterPricingUnits(activeRecords[0]);
  }

  return null;
}

export async function resolveClientMasterPricingForCamp(clientId, {
  campaignType = '',
  campaignName = '',
  clientName = '',
} = {}) {
  if (!clientId && !clientName) return null;
  let records = clientId
    ? await CampOpsClientMaster.find({
      isDeleted: false,
      clientId: String(clientId),
    }).sort('programName')
    : [];

  if (!records.length && clientName) {
    const all = await CampOpsClientMaster.find({ isDeleted: false }).sort('programName');
    const needle = trimStr(clientName).toLowerCase();
    records = all.filter((row) => trimStr(row.clientName).toLowerCase() === needle);
  }

  return resolveClientMasterPricingFromRecords(records, { campaignType, campaignName });
}

export function isCampExecutedForRevenue(camp = {}) {
  const status = trimStr(camp.status).toLowerCase();
  if (status === 'executed') return true;
  const exec = normalizeExecutionStatus(camp.executionStatus);
  return exec === 'Camp Completed' || exec === 'Marked Executed';
}

const CANCELLED_EXECUTION_STATUSES = new Set([
  'Cancelled',
  'Refused',
  'Cancelled by Tylo',
  'Cancelled by Client',
]);

export function isCampCancelledForRevenue(camp = {}) {
  const status = trimStr(camp.status).toLowerCase();
  if (status === 'cancelled') return true;
  const exec = normalizeExecutionStatus(camp.executionStatus);
  if (CANCELLED_EXECUTION_STATUSES.has(exec)) return true;
  const reason = normalizeExecutionStatus(camp.assignmentRefusalReason);
  if (CANCELLED_EXECUTION_STATUSES.has(reason)) return true;
  if (camp.cancelledBy === 'brand' || camp.cancelledBy === 'khw') return true;
  return false;
}

export function isCampNonChargeable(camp = {}) {
  return /^non[-\s]?chargeable$/i.test(trimStr(camp.chargeableStatus));
}

export function isCampPartialChargeable(camp = {}) {
  return /^partial$/i.test(trimStr(camp.chargeableStatus));
}

/** Chargeable or Partial (anything billable). Non-Chargeable / blank → false. */
export function isCampChargeable(camp = {}) {
  const value = trimStr(camp.chargeableStatus);
  if (!value) return false;
  if (isCampNonChargeable(camp)) return false;
  return true;
}

/**
 * @returns {{
 *   campRevenue: number,
 *   travelRevenue: number,
 *   overtimeRevenue: number,
 *   otherRevenuePatients: number,
 *   otherRevenueDistance: number,
 *   otherRevenue: number,
 *   totalRevenue: number,
 * }}
 */
export function computeCampRevenueFromPricing(camp = {}, pricing = null) {
  const empty = {
    campRevenue: 0,
    travelRevenue: 0,
    overtimeRevenue: 0,
    otherRevenuePatients: 0,
    otherRevenueDistance: 0,
    otherRevenue: 0,
    totalRevenue: 0,
  };
  if (!pricing) return empty;

  const cancelled = isCampCancelledForRevenue(camp);
  const partial = isCampPartialChargeable(camp);

  // Non-Chargeable → everything zero.
  if (isCampNonChargeable(camp)) {
    return empty;
  }

  // Partial → Camp Revenue blank/manual.
  let campRevenue = 0;
  if (!partial) {
    if (isCampNonChargeable(camp)) {
      campRevenue = 0;
    } else if (cancelled) {
      campRevenue = num(pricing.cancelledCampUnit);
    } else if (isCampExecutedForRevenue(camp)) {
      campRevenue = num(pricing.executedCampUnit);
    }
  }

  const overtimeMinutes = computeOvertimeMinutes(camp.totalHours, {
    campDuration: pricing.campDuration || camp.clientMasterCampDuration,
  });
  const overtimeRevenue = overtimeCharge(overtimeMinutes, pricing.otUnit);

  const patientsScreened = num(
    camp.actualPatients != null && camp.actualPatients !== ''
      ? camp.actualPatients
      : camp.patientsCount,
  );
  const kmRoundTrip = num(camp.kmRoundTrip);
  const otherRevenuePatients = roundMoney(
    Math.max(0, patientsScreened - num(pricing.minimumPatientCovered)) * num(pricing.extPatientUnit),
  );
  const otherRevenueDistance = roundMoney(
    Math.max(0, kmRoundTrip - num(pricing.minimumKmsCovered)) * num(pricing.kmsUnit),
  );
  const travelRevenue = otherRevenueDistance;
  // Other Revenue default = patient excess × Ext. Patient Unit (manually overridable).
  const otherRevenue = otherRevenuePatients;
  const totalRevenue = roundMoney(campRevenue + travelRevenue + overtimeRevenue + otherRevenue);

  return {
    campRevenue: roundMoney(campRevenue),
    travelRevenue,
    overtimeRevenue,
    otherRevenuePatients,
    otherRevenueDistance,
    otherRevenue,
    totalRevenue,
  };
}

/**
 * Seed Financial-stage revenue from Client Master when empty
 * (or force-zero Non-Chargeable). Partial never auto-fills Camp Revenue.
 */
export function seedCampRevenueFromPricing(camp, pricing) {
  if (!camp || !pricing) return camp;

  if (isCampNonChargeable(camp)) {
    camp.campRevenue = 0;
    camp.travelRevenue = 0;
    camp.overtimeRevenue = 0;
    camp.otherRevenue = 0;
    camp.totalRevenue = 0;
    return camp;
  }

  const partial = isCampPartialChargeable(camp);
  const seedKeys = partial
    ? ['travelRevenue', 'overtimeRevenue', 'otherRevenue']
    : ['campRevenue', 'travelRevenue', 'overtimeRevenue', 'otherRevenue'];
  // Fill only still-empty parts. A prior Other Revenue seed must not block Camp/Travel/OT.
  const needsFill = seedKeys.some((key) => num(camp[key]) === 0);
  if (!needsFill) return camp;

  const computed = computeCampRevenueFromPricing(camp, pricing);
  for (const key of seedKeys) {
    if (num(camp[key]) === 0) camp[key] = computed[key];
  }
  camp.totalRevenue = roundMoney(
    num(camp.campRevenue) + num(camp.travelRevenue) + num(camp.overtimeRevenue) + num(camp.otherRevenue),
  );
  return camp;
}
