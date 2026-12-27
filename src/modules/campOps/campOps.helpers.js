import { normalizeCampName } from './campOps.constants.js';
import {
  getRequestStageBlockers,
  getRequestStageCompletion,
  getPasteCreationBlockers,
  getPasteCreationMissingKeys,
  isPasteCreationEligible,
  isPastePartialImportEligible,
} from './campOps.requestValidation.js';
import { normalizePasteStartTime } from './pasteTimeNormalize.js';
import { resolveContactPersonFields } from './campContactPersons.js';
import { isStartTimeMissing } from './campBookingFacts.js';
import { cleanSpaces, formatTextValue } from '../../utils/textFormat.js';
import { formatDurationHhMm, normalizeTimeOfDay } from '../../utils/dateFormat.js';
import { resolveZoneNameForState } from '../geo/geo.zones.js';
import { normalizeImportSource } from './import/importRowEnrichment.js';
import { applyArchiveListFilter } from '../retention/archivePolicy.js';
import { istDateTimeParts } from './istTime.js';

export function trimStr(v) {
  return v == null ? '' : cleanSpaces(v);
}

export function formatCampTextPayload(payload = {}) {
  const out = { ...payload };
  Object.entries(out).forEach(([key, value]) => {
    if (typeof value === 'string') {
      out[key] = formatTextValue(value, key);
    }
  });
  if (Array.isArray(out.contactPersons)) {
    out.contactPersons = out.contactPersons.map((person) => ({
      ...person,
      name: formatTextValue(person?.name, 'fieldPersonName'),
      level: formatTextValue(person?.level, 'contactPersonLevel'),
      phone: formatTextValue(person?.phone, 'fieldPersonPhone'),
    }));
  }
  return out;
}

export function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * In Time (Activity Form or manual): max(actual clock, camp start).
 * Third arg kept for call-site compatibility (campDate no longer gates behavior).
 */
export function resolveCapturedInTime(actualClock, campStartTime, _campDateOrCamp = null) {
  const actual = normalizeTimeOfDay(actualClock);
  if (!actual) return '';
  const start = normalizeTimeOfDay(campStartTime);
  if (!start) return actual;
  const actualMins = parseTimeToMinutes(actual);
  const startMins = parseTimeToMinutes(start);
  if (actualMins == null || startMins == null) return actual;
  return actualMins < startMins ? start : actual;
}

export function parseTimeToMinutes(timeStr) {
  if (timeStr == null || timeStr === '') return null;
  const raw = String(timeStr).trim();
  if (!raw) return null;

  const ampm = raw.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b/i);
  if (ampm) {
    let hours = Number(ampm[1]);
    const minutes = Number(ampm[2] || 0);
    const period = ampm[3].toLowerCase();
    if (Number.isNaN(hours) || Number.isNaN(minutes) || minutes > 59) return null;
    if (period === 'pm' && hours < 12) hours += 12;
    if (period === 'am' && hours === 12) hours = 0;
    if (hours > 23) return null;
    return hours * 60 + minutes;
  }

  const hm = raw.match(/(\d{1,2})[:.](\d{2})/);
  if (hm) {
    const hours = Number(hm[1]);
    const minutes = Number(hm[2]);
    if (Number.isNaN(hours) || Number.isNaN(minutes) || hours > 23 || minutes > 59) return null;
    return hours * 60 + minutes;
  }

  const hourOnly = raw.match(/^(\d{1,2})\b/);
  if (hourOnly) {
    const hours = Number(hourOnly[1]);
    if (Number.isNaN(hours) || hours > 23) return null;
    return hours * 60;
  }
  return null;
}

/**
 * Camp slot from start time:
 * 06:00–12:59 → Morning, 13:00–16:59 → Noon, 17:00–21:00 → Evening
 */
export function resolveCampSlot(startTime) {
  const mins = parseTimeToMinutes(startTime);
  if (mins == null) return '';
  if (mins >= 6 * 60 && mins < 13 * 60) return 'Morning';
  if (mins >= 13 * 60 && mins < 17 * 60) return 'Noon';
  if (mins >= 17 * 60 && mins <= 21 * 60) return 'Evening';
  return '';
}

export function formatMinutes(totalMinutes) {
  const normalized = ((totalMinutes % (24 * 60)) + 24 * 60) % (24 * 60);
  const hours = Math.floor(normalized / 60);
  const minutes = normalized % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

export function computeEndTime(startTime, durationHours) {
  const startMinutes = parseTimeToMinutes(startTime);
  if (startMinutes == null || !durationHours) return '';
  return formatMinutes(startMinutes + durationHours * 60);
}

export function computeDurationHours(startTime, endTime) {
  const startMinutes = parseTimeToMinutes(startTime);
  const endMinutes = parseTimeToMinutes(endTime);
  if (startMinutes == null || endMinutes == null) return null;
  let diff = endMinutes - startMinutes;
  if (diff <= 0) diff += 24 * 60;
  const hours = diff / 60;
  if (hours <= 0) return null;
  return Math.max(1, Math.min(12, Math.round(hours * 100) / 100));
}

export function resolveCampSchedule({
  startTime = '09:00',
  endTime = '',
  durationHours = null,
  defaultStartTime = '09:00',
} = {}) {
  const start = trimStr(startTime) || trimStr(defaultStartTime);
  const end = trimStr(endTime);

  if (end) {
    const computedDuration = computeDurationHours(start, end);
    return {
      startTime: start,
      endTime: end,
      durationHours: computedDuration ?? (Number(durationHours) || 4),
      campSlot: resolveCampSlot(start),
    };
  }

  const duration = Number(durationHours) || 4;
  return {
    startTime: start,
    endTime: start ? computeEndTime(start, duration) : '',
    durationHours: duration,
    campSlot: resolveCampSlot(start),
  };
}

function padIsoDate(year, month, day) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function calendarIsoDate(year, month, day) {
  if (![year, month, day].every((n) => Number.isFinite(n))) return null;
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year
    || date.getMonth() !== month - 1
    || date.getDate() !== day
  ) {
    return null;
  }
  return padIsoDate(year, month, day);
}

function expandTwoDigitYear(year) {
  if (year < 100) return year >= 70 ? 1900 + year : 2000 + year;
  return year;
}

/** Excel 1900-date serial → local ISO (SheetJS / Excel desktop). */
function excelSerialToIso(serial) {
  const n = Number(serial);
  // Modern camp dates land ~36526 (2000) … ~60000s. Reject small ints (years, days).
  if (!Number.isFinite(n) || n < 20000 || n > 100000) return null;
  const excelEpoch = new Date(Date.UTC(1899, 11, 30));
  const parsed = new Date(excelEpoch.getTime() + Math.floor(n) * 86400000);
  if (Number.isNaN(parsed.getTime())) return null;
  return padIsoDate(parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, parsed.getUTCDate());
}

function dateInstanceToIso(value) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null;
  return padIsoDate(value.getFullYear(), value.getMonth() + 1, value.getDate());
}

/**
 * Canonical camp / request date → YYYY-MM-DD.
 * Prefers Indian DD-MM-YY(YY). Recovers leftover US M/D/YY from Excel when
 * DD-MM is calendar-invalid (e.g. "11/16/26"). Accepts ISO, Date, Excel serial.
 */
export function parseLocalDateInput(value) {
  if (value instanceof Date) return dateInstanceToIso(value);
  if (typeof value === 'number') return excelSerialToIso(value);

  const text = trimStr(value);
  if (!text) return null;

  // Typed without separators: 27122026 or 271226.
  const undashed = /^(\d{2})(\d{2})((?:20)?\d{2})$/.exec(text);
  if (undashed) return calendarIsoDate(expandTwoDigitYear(Number(undashed[3])), Number(undashed[2]), Number(undashed[1]));

  if (/^\d+(\.\d+)?$/.test(text)) {
    const asSerial = excelSerialToIso(text);
    if (asSerial) return asSerial;
    // Bare numbers that are not Excel serials (e.g. "2026") are not camp dates.
    return null;
  }

  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) {
    return calendarIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }

  const delimited = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/.exec(text);
  if (delimited) {
    const a = Number(delimited[1]);
    const b = Number(delimited[2]);
    const year = expandTwoDigitYear(Number(delimited[3]));
    // Indian DD-MM-YY first (Public Request Form / Camp One standard).
    const dmy = calendarIsoDate(year, b, a);
    if (dmy) return dmy;
    // Residual Excel US short-date "11/16/26" after SheetJS m/d/yy formatting.
    if (a <= 12 && b > 12) {
      const mdy = calendarIsoDate(year, a, b);
      if (mdy) return mdy;
    }
    return null;
  }

  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return dateInstanceToIso(parsed);
}

export function getCampStartDateTime(camp) {
  const dateStr = parseLocalDateInput(camp.campDate) || String(camp.campDate || '').slice(0, 10);
  const start = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(start.getTime())) return null;
  const startMinutes = parseTimeToMinutes(camp.startTime || '09:00');
  if (startMinutes == null) {
    start.setHours(9, 0, 0, 0);
    return start;
  }
  start.setHours(Math.floor(startMinutes / 60), startMinutes % 60, 0, 0);
  return start;
}

export function getCampEndDateTime(camp) {
  const dateStr = parseLocalDateInput(camp.campDate) || String(camp.campDate || '').slice(0, 10);
  const end = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(end.getTime())) return null;
  const endTime = camp.endTime || computeEndTime(camp.startTime, camp.durationHours);
  const endMinutes = parseTimeToMinutes(endTime);
  if (endMinutes == null) {
    end.setHours(23, 59, 59, 999);
    return end;
  }
  end.setHours(Math.floor(endMinutes / 60), endMinutes % 60, 0, 0);
  return end;
}

export function withCampSchedule(camp) {
  const obj = camp.toObject ? camp.toObject() : { ...camp };
  if (!obj.endTime && obj.startTime && obj.durationHours) {
    obj.endTime = computeEndTime(obj.startTime, obj.durationHours);
  }
  // Always derive Morning/Noon/Evening from startTime when parseable.
  // Do not keep blank/"—"/stale stored campSlot that would hide the shift in lists.
  if (obj.startTime) {
    const derivedSlot = resolveCampSlot(obj.startTime);
    if (derivedSlot) obj.campSlot = derivedSlot;
  }
  const endsAt = getCampEndDateTime(obj);
  obj.endsAt = endsAt ? endsAt.toISOString() : null;
  obj.timeFrame = obj.durationHours
    ? `${formatDurationHhMm(obj.durationHours)} camp (${obj.startTime || '--:--'} - ${obj.endTime || '--:--'})`
    : `${obj.startTime || '--:--'} - ${obj.endTime || '--:--'}`;
  obj.isOverdue =
    obj.status === 'approved' && endsAt != null && endsAt.getTime() <= Date.now();
  // HueDora-compatible alias
  if (obj.clientId != null && obj.client == null) obj.client = obj.clientId;
  return obj;
}

export function isCampOverdue(camp) {
  return withCampSchedule(camp).isOverdue;
}

export function buildCampFilter(query = {}) {
  const filter = { isDeleted: false };
  const deletedMode = String(query.deleted ?? '').trim().toLowerCase();
  if (deletedMode === '1' || deletedMode === 'true' || deletedMode === 'only') {
    filter.isDeleted = true;
  } else if (deletedMode === 'all' || deletedMode === '*') {
    delete filter.isDeleted;
  }
  applyArchiveListFilter(filter, query);

  const status = trimStr(query.status);
  const requestReviewStatus = trimStr(query.requestReviewStatus);
  const client = trimStr(query.client || query.clientId);
  const state = trimStr(query.state);
  const campaignType = trimStr(query.campaignType);
  const campaign = trimStr(query.campaign || query.campaignName);
  const lifecycleStage = trimStr(query.lifecycleStage || query.stage);
  const boardStage = trimStr(query.boardStage);
  const assignmentFilter = trimStr(query.assignmentFilter);
  const financialFilter = trimStr(query.financialFilter);
  const hcwContactId = trimStr(query.hcwContactId);
  const search = trimStr(query.search || query.q);
  const offHoursOnly = query.offHours === '1' || query.offHours === 'true';
  const weekendAttentionOnly = query.weekendAttention === '1' || query.weekendAttention === 'true';

  if (offHoursOnly) {
    filter.status = 'pending_review';
    filter.submittedOffHours = true;
  } else if (weekendAttentionOnly) {
    filter.status = 'pending_review';
    filter.submittedWeekendAttention = true;
  }

  if (financialFilter === 'payment_completed' || financialFilter === 'payment_done') {
    filter.financePaymentStatus = 'paid';
    filter.status = { $nin: ['cancelled', 'rejected'] };
  } else if (
    financialFilter === 'pending_review'
    || financialFilter === 'payment_not_checked'
  ) {
    filter.paymentSubmitStatus = 'payment_not_checked';
    filter.financePaymentStatus = { $ne: 'paid' };
  } else if (
    financialFilter === 'payment_verified'
    || financialFilter === 'payment_confirmed'
  ) {
    filter.paymentSubmitStatus = 'payment_confirmed';
    filter.financePaymentStatus = { $ne: 'paid' };
  } else if (
    financialFilter === 'payment_on_hold'
    || financialFilter === 'payment_hold'
  ) {
    filter.paymentSubmitStatus = 'payment_hold';
    filter.financePaymentStatus = { $ne: 'paid' };
  } else if (financialFilter === 'cancelled_by_tylo' || financialFilter === 'cancelled_by_tcpl'
    || financialFilter === 'cancelled_by_client') {
    // Financial Stage can filter cancelled closures that settled into Finance.
    filter.status = 'cancelled';
    filter.$and = [
      ...(filter.$and || []),
      financialFilter === 'cancelled_by_client'
        ? {
          $or: [
            { assignmentRefusalReason: 'Cancelled by Client' },
            { executionStatus: 'Cancelled by Client' },
            { cancelledBy: 'brand' },
          ],
        }
        : {
          $or: [
            { assignmentRefusalReason: 'Cancelled by Tylo' },
            { assignmentRefusalReason: 'Cancelled by TCPL' },
            { executionStatus: 'Cancelled by Tylo' },
            { cancelledBy: 'khw' },
          ],
        },
    ];
  } else if (financialFilter === 'executed') {
    // Executed financial records: non-cancelled camps that completed execution into Finance.
    filter.status = { $nin: ['cancelled', 'rejected'] };
    filter.$and = [
      ...(filter.$and || []),
      {
        $or: [
          { executionStatus: 'Marked Executed' },
          { executionStatus: 'Camp Completed' },
          { executionStatus: 'Executed' },
          { executionStatus: 'Completed' },
        ],
      },
    ];
  } else if (financialFilter) {
    // Only allow canonical financial payment status codes (operations board deep-links).
    if (['payment_not_checked', 'payment_confirmed', 'payment_hold'].includes(financialFilter)) {
      filter.paymentSubmitStatus = financialFilter;
      filter.financePaymentStatus = { $ne: 'paid' };
    }
  }

  if (requestReviewStatus) {
    if (requestReviewStatus === 'request_approved') filter.status = 'approved';
    else if (requestReviewStatus === 'request_rejected') filter.status = 'rejected';
    else if (
      requestReviewStatus === 'information_requested' ||
      requestReviewStatus === 'review_pending' ||
      requestReviewStatus === 'review_overdue'
    ) {
      // Pending / overdue / info-requested are resolved at enrich time from
      // completeness + 6 working-hour rules — keep DB scope on pending_review.
      filter.status = 'pending_review';
    } else {
      filter.status = 'pending_review';
    }
  } else if (status && !assignmentFilter) filter.status = status;
  if (client) filter.clientId = client;
  if (state) filter.state = state;
  if (campaignType) filter.campaignType = campaignType;
  if (campaign) filter.campaignName = campaign;
  if (hcwContactId) filter.hcwContactId = hcwContactId;

  const skipLifecycleForRequestReview = requestReviewStatus === 'request_approved'
    || requestReviewStatus === 'request_rejected';

  if (assignmentFilter === 'assigned') {
    filter.$and = [
      ...(filter.$and || []),
      {
        $or: [
          { assignmentStatus: 'Assigned' },
          { assignmentDecision: 'assign', lifecycleStage: 'execution' },
        ],
      },
    ];
  } else if (assignmentFilter === 'unassigned') {
    filter.status = 'approved';
    filter.$and = [
      ...(filter.$and || []),
      { lifecycleStage: 'assignment' },
      {
        $or: [
          { assignmentStatus: { $exists: false } },
          { assignmentStatus: null },
          { assignmentStatus: '' },
          { assignmentStatus: 'Pending' },
          { assignmentStatus: 'Reassigned' },
          { assignmentStatus: 'Unassigned' },
        ],
      },
    ];
  } else if (assignmentFilter === 'hiring_requested') {
    filter.status = 'approved';
    filter.lifecycleStage = 'assignment';
    filter.assignmentStatus = 'Hiring Requested';
  } else if (assignmentFilter === 'cancelled_by_tylo' || assignmentFilter === 'cancelled_by_tcpl') {
    filter.status = 'cancelled';
    filter.$and = [
      ...(filter.$and || []),
      {
        $or: [
          { assignmentRefusalReason: 'Cancelled by Tylo' },
          { assignmentRefusalReason: 'Cancelled by TCPL' },
          { executionStatus: 'Cancelled by Tylo' },
          { cancelledBy: 'khw' },
        ],
      },
    ];
    // Cancelled-by closures advance to Finance & Settlement.
    if (lifecycleStage === 'assignment' || lifecycleStage === 'execution' || lifecycleStage === 'financial') {
      filter.lifecycleStage = 'financial';
    }
  } else if (assignmentFilter === 'cancelled_by_client') {
    filter.status = 'cancelled';
    filter.$and = [
      ...(filter.$and || []),
      {
        $or: [
          { assignmentRefusalReason: 'Cancelled by Client' },
          { executionStatus: 'Cancelled by Client' },
          { cancelledBy: 'brand' },
        ],
      },
    ];
    if (lifecycleStage === 'assignment' || lifecycleStage === 'execution' || lifecycleStage === 'financial') {
      filter.lifecycleStage = 'financial';
    }
  } else if (boardStage === 'execution') {
    // Operations board: active execution camps + cancelled closures (even if lifecycle is Financial).
    filter.$and = [
      ...(filter.$and || []),
      {
        $or: [
          { lifecycleStage: 'execution' },
          { status: 'cancelled', assignmentRefusalReason: 'Cancelled by Tylo' },
          { status: 'cancelled', assignmentRefusalReason: 'Cancelled by TCPL' },
          { status: 'cancelled', assignmentRefusalReason: 'Cancelled by Client' },
          { status: 'cancelled', executionStatus: 'Cancelled by Tylo' },
          { status: 'cancelled', executionStatus: 'Cancelled by Client' },
          { status: 'cancelled', cancelledBy: 'khw' },
          { status: 'cancelled', cancelledBy: 'brand' },
        ],
      },
    ];
  } else if (lifecycleStage && !assignmentFilter && !skipLifecycleForRequestReview) {
    if (lifecycleStage === 'request') {
      filter.$and = [
        ...(filter.$and || []),
        {
          $or: [
            { lifecycleStage: 'request' },
            { lifecycleStage: { $exists: false } },
            { lifecycleStage: null },
            { lifecycleStage: '' },
          ],
        },
      ];
    } else {
      const executionFilter = trimStr(query.executionFilter);
      const financialFilterValue = trimStr(query.financialFilter);
      const cancelLifecycleFilter = [
        'cancelled_by_tylo',
        'cancelled_by_tcpl',
        'cancelled_by_client',
      ].includes(executionFilter)
        || [
          'cancelled_by_tylo',
          'cancelled_by_tcpl',
          'cancelled_by_client',
        ].includes(financialFilterValue);
      // Cancelled camps live in Finance after Closure Type is applied.
      if (
        cancelLifecycleFilter
        && (lifecycleStage === 'execution' || lifecycleStage === 'financial')
      ) {
        filter.lifecycleStage = 'financial';
      } else {
        filter.lifecycleStage = lifecycleStage;
      }
    }
  }

  // Ops Board Financial stage totals exclude cancelled closures (those sit under Execution).
  const excludeBoardCancelled = query.excludeBoardCancelled === '1'
    || query.excludeBoardCancelled === true
    || String(query.excludeBoardCancelled || '').trim().toLowerCase() === 'true';
  if (excludeBoardCancelled) {
    const statusClause = { status: { $nin: ['cancelled', 'rejected'] } };
    filter.$and = [...(filter.$and || []), statusClause];
  }

  const dateFrom = parseLocalDateInput(query.dateFrom);
  const dateTo = parseLocalDateInput(query.dateTo);
  if (dateFrom || dateTo) {
    filter.campDate = {};
    if (dateFrom) filter.campDate.$gte = dateFrom;
    if (dateTo) filter.campDate.$lte = dateTo;
  }

  // Same-day HCW schedule lookups should only return camps that still block assignment.
  if (
    hcwContactId
    && (dateFrom || dateTo)
    && !status
    && !requestReviewStatus
    && !assignmentFilter
    && !financialFilter
  ) {
    filter.status = { $nin: ['cancelled', 'rejected'] };
    filter.assignmentDecision = { $ne: 'refuse' };
  }

  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    filter.$or = [
      { campId: regex },
      // Deleted copies that were renumbered are still found by the Camp ID they used to share
      { campIdDedupedFrom: regex },
      { clientName: regex },
      { campaignType: regex },
      { campaignName: regex },
      { doctorName: regex },
      { doctorCode: regex },
      { state: regex },
      { city: regex },
      { district: regex },
      { hospitalName: regex },
      { clinicName: regex },
      { pincode: regex },
    ];
  }

  return filter;
}

/**
 * Mint next Camp ID (YY-MM-####) via atomic monthly counter.
 * Soft-deleted / burned sequences are never reused.
 */
export async function generateCampId(campDate = new Date()) {
  const { allocateCampId } = await import('./campIdSequence.js');
  return allocateCampId(campDate);
}

export function captureSubmissionTracking(now = new Date()) {
  const { hour, weekday } = istDateTimeParts(now);
  return {
    submittedAt: now.toISOString(),
    submittedOffHours: hour < 8 || hour >= 20,
    submittedWeekendAttention: weekday === 'Sat' || weekday === 'Sun',
  };
}

/**
 * Preserve original review timer when returning from Info Requested or Refused reopen.
 * Only seeds submittedAt when it was never set.
 */
export function preserveOrCaptureSubmissionTracking(camp = {}, now = new Date()) {
  if (camp?.submittedAt) {
    return {
      submittedAt: camp.submittedAt,
      submittedOffHours: Boolean(camp.submittedOffHours),
      submittedWeekendAttention: Boolean(camp.submittedWeekendAttention),
    };
  }
  return captureSubmissionTracking(now);
}

export function buildClientCode(name) {
  const base = String(name || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
    .slice(0, 12);
  return base || 'CLIENT';
}

export function groupCount(rows, keyFn) {
  const map = new Map();
  for (const row of rows) {
    const label = keyFn(row) || 'Unknown';
    map.set(label, (map.get(label) || 0) + 1);
  }
  return [...map.entries()]
    .map(([label, value]) => ({ label, value }))
    .sort((a, b) => b.value - a.value);
}

export function extractFieldsFromText(text) {
  const raw = String(text || '');
  const pick = (patterns) => {
    for (const re of patterns) {
      const m = raw.match(re);
      if (m?.[1]) return trimStr(m[1]);
    }
    return '';
  };

  const doctorName = pick([
    /(?:dr\.?\s*name|doctor\s*name)\s*[-:=]+\s*(.+?)(?:\n|$)/i,
    /(?:doctor|dr\.?)\s*[-:=]+\s*([A-Za-z .]+)/i,
    /hcp\s*[-:=]+\s*([A-Za-z .]+)/i,
  ]);
  const doctorCode = pick([
    /(?:dr\.?\s*code|doctor\s*code)\s*[-:=]+\s*(\S+)/i,
  ]);
  const clientName = pick([
    /(?:client|brand|pharma)\s*[-:=]+\s*([A-Za-z0-9 &.-]+)/i,
  ]);
  const city = pick([
    /(?:camp\s*)?city\s*[-:=]+\s*([A-Za-z .]+)/i,
    /city\s*[-:=]+\s*([A-Za-z .]+)/i,
  ]);
  const state = pick([/state\s*[-:=]+\s*([A-Za-z .]+)/i]);
  const pincode = pick([/(?:pin\s*code|pincode)\s*[-:=]+\s*(\d{6})/i, /\b(\d{6})\b/]);
  const campDate = pick([
    /(?:date of the camp|camp\s*date|dates?)\s*[-:=]+\s*(\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}|\d{4}-\d{2}-\d{2})/i,
    /(?:^|\n)date\s*[-:=]+\s*(\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}|\d{4}-\d{2}-\d{2})/i,
  ]);
  const startTime = pick([
    /start\s*time\s*[-:=]+\s*(\d{1,2}:\d{2})/i,
    /in\s*time\s*[-:=]+\s*(\d{1,2}:\d{2})/i,
    /time\s*[-:=]+\s*(\d{1,2}:\d{2})/i,
  ]);
  const endTime = pick([
    /end\s*time\s*[-:=]+\s*(\d{1,2}:\d{2})/i,
    /out\s*time\s*[-:=]+\s*(\d{1,2}:\d{2})/i,
  ]);
  const expectedPatients = pick([
    /(?:expected\s*)?patients?\s*[-:=]+\s*(\d+)/i,
    /footfall\s*[-:=]+\s*(\d+)/i,
  ]);
  const campAddress = pick([
    /(?:address\*?|camp\s*address|full clinic address|venue|location)\s*[-:=]+\s*(.+?)(?:\n|$)/i,
  ]);
  const fieldPersonName = pick([
    /(?:field\s*person(?:\s*name)?|mr\s*name|rep(?:resentative)?\s*name)\s*[-:=]+\s*(.+?)(?:\n|$)/i,
  ]);
  const fieldPersonPhone = pick([
    /(?:field\s*person\s*(?:contact|phone|mobile)|contact\s*(?:no|number)?)\s*[-:=]+\s*([\d+\s-]{8,})/i,
    /(?:mobile|phone)\s*[-:=]+\s*([\d+\s-]{8,})/i,
  ]);
  const campaignName = normalizeCampName(
    pick([
      /(?:camp\s*name|camp\s*type|campaign)\s*[-:=]+\s*([A-Za-z0-9 &]+)/i,
    ])
  );
  const campaignType = pick([
    /(?:division|therapy|campaign\s*type|program)\s*[-:=]+\s*([A-Za-z0-9 &.-]+)/i,
  ]);

  return {
    clientName,
    campaignName: campaignName || 'BMD',
    campaignType: campaignType || 'Screening',
    doctorName,
    doctorCode,
    campAddress,
    city,
    state,
    pincode,
    campDate: parseLocalDateInput(campDate) || campDate,
    startTime: startTime || '09:00',
    startTimeMissing: !startTime,
    endTime,
    expectedPatients: expectedPatients ? Number(expectedPatients) : 0,
    fieldPersonName,
    fieldPersonPhone,
    remarks: '',
    rawExcerpt: raw.slice(0, 500),
  };
}

export function mapImportRows(rows, mapping, defaultClientName = '') {
  return (rows || []).map((row, index) => {
    const mapped = { rowNumber: index + 2 };
    for (const [key, header] of Object.entries(mapping || {})) {
      mapped[key] = header != null ? trimStr(row[header] ?? row[key] ?? '') : '';
    }
    if (!mapped.clientName && defaultClientName) mapped.clientName = defaultClientName;
    return mapped;
  });
}

export function validateMappedImportRows(rows, { source = 'excel', allowPartial = false } = {}) {
  const validRows = [];
  const invalidRows = [];
  const partialRows = [];
  const isPaste = source === 'paste';

  for (const row of rows) {
    const errors = [];
    const campDate = parseLocalDateInput(row.campDate);
    if (trimStr(row.campDate) && !campDate) errors.push('Camp date is invalid');

    const requestDateRaw = trimStr(row.requestDate);
    const requestDate = requestDateRaw
      ? parseLocalDateInput(row.requestDate)
      : '';
    if (requestDateRaw && !requestDate) errors.push('Request date is invalid');

    const expectedPatients =
      row.expectedPatients === '' || row.expectedPatients == null
        ? 0
        : Number(row.expectedPatients);
    if (Number.isNaN(expectedPatients)) errors.push('Expected patients must be a number');

    // Always canonicalize clock times to HH:mm (24h) — accept AM/PM from Excel/paste.
    const rawStart = normalizePasteStartTime(row.startTime) || trimStr(row.startTime);
    const rawEnd = normalizePasteStartTime(row.endTime) || trimStr(row.endTime);
    // Paste: never invent mandatory startTime (or optional endTime) during validation.
    // Excel/dashboard keep prior schedule defaults for compatibility.
    let schedule;
    if (isPaste) {
      if (rawStart && rawEnd && normalizePasteStartTime(rawStart) && normalizePasteStartTime(rawEnd)) {
        schedule = resolveCampSchedule({
          startTime: normalizePasteStartTime(rawStart),
          endTime: normalizePasteStartTime(rawEnd),
          durationHours: row.durationHours,
        });
      } else {
        schedule = {
          startTime: normalizePasteStartTime(rawStart) || rawStart,
          endTime: normalizePasteStartTime(rawEnd) || rawEnd,
          durationHours: Number(row.durationHours) || null,
        };
      }
    } else {
      schedule = resolveCampSchedule({
        startTime: (normalizePasteStartTime(rawStart) || rawStart) || '09:00',
        endTime: normalizePasteStartTime(rawEnd) || rawEnd,
        durationHours: row.durationHours,
      });
    }

    const city = trimStr(row.city);
    const state = trimStr(row.state);
    const district = trimStr(row.district) || city;
    // Import/paste rows often omit HQ/zone — derive from city/state (or PIN enrichment) so confirm isn't blocked.
    const hq = trimStr(row.hq) || city || district;
    const zone = trimStr(row.zone) || (state ? (resolveZoneNameForState(state) || '') : '');

    const normalized = formatCampTextPayload({
      ...row,
      source: normalizeImportSource(row.source, source),
      clientName: trimStr(row.clientName),
      campaignName: normalizeCampName(row.campaignName),
      campaignType: trimStr(row.campaignType) || 'Screening',
      doctorName: trimStr(row.doctorName),
      doctorCode: trimStr(row.doctorCode),
      speciality: trimStr(row.speciality),
      hospitalName: trimStr(row.hospitalName),
      campAddress: trimStr(row.campAddress),
      city,
      state,
      district,
      zone,
      hq,
      pincode: trimStr(row.pincode),
      campDate,
      requestDate: requestDate || requestDateRaw || '',
      startTime: schedule.startTime,
      startTimeMissing: isStartTimeMissing(row),
      endTime: schedule.endTime,
      durationHours: schedule.durationHours,
      expectedPatients: expectedPatients || 0,
      ...resolveContactPersonFields(row),
      remarks: trimStr(row.remarks),
    });

    delete normalized.pinMasterMissing;

    const blockers = getRequestStageBlockers({
      ...normalized,
      pinMasterMissing: Boolean(row.pinMasterMissing),
    });
    const completion = getRequestStageCompletion(normalized);
    const pasteCreationBlockers = isPaste ? getPasteCreationBlockers(normalized) : [];
    const pasteMissingKeys = isPaste ? getPasteCreationMissingKeys(normalized) : [];

    if (!blockers.length) {
      validRows.push(normalized);
      continue;
    }

    // Manual Paste: creatable when Doctor + PIN + Camp Date + Start Time are valid.
    // Optional enrichment gaps never block creation (partial / requestIncomplete).
    if (isPaste && allowPartial) {
      if (!pasteCreationBlockers.length && !errors.some((err) => /camp date is invalid/i.test(err))) {
        partialRows.push({
          ...normalized,
          // Do not treat optional request-stage gaps as create blockers in the UI.
          errors: errors.filter((err) => /camp date is invalid/i.test(err)),
          enrichmentGaps: blockers,
          partial: true,
          partialFields: completion.missingKeys,
          completionPercent: completion.percentLabel,
          requestIncomplete: true,
          creationEligible: true,
          mandatoryMissing: [],
          reviewStatus: 'READY',
        });
        continue;
      }

      invalidRows.push({
        ...normalized,
        errors: [...new Set([
          ...errors.filter((err) => /camp date is invalid|request date is invalid|expected patients/i.test(err)),
          ...pasteCreationBlockers,
        ])],
        enrichmentGaps: blockers,
        creationEligible: false,
        mandatoryMissing: pasteMissingKeys,
        reviewStatus: 'REVIEW_REQUIRED',
      });
      continue;
    }

    const partialEligible = allowPartial && (
      completion.partial
      || isPastePartialImportEligible(normalized)
    );

    if (partialEligible) {
      partialRows.push({
        ...normalized,
        errors: blockers,
        partial: true,
        partialFields: completion.missingKeys,
        completionPercent: completion.percentLabel,
        requestIncomplete: true,
        creationEligible: isPaste ? isPasteCreationEligible(normalized) : undefined,
        mandatoryMissing: isPaste ? pasteMissingKeys : undefined,
      });
      continue;
    }

    if (errors.length) errors.push(...blockers);
    else errors.push(...blockers);

    if (errors.length) {
      invalidRows.push({
        ...normalized,
        errors: [...new Set(errors)],
        creationEligible: false,
        mandatoryMissing: isPaste ? pasteMissingKeys : undefined,
        reviewStatus: isPaste ? 'REVIEW_REQUIRED' : undefined,
      });
    }
  }

  return { validRows, partialRows, invalidRows };
}

/** Soft-delete (archive) a camp — used by admin delete actions. */
export { archiveCampRecord, restoreCampRecord } from './campLifecycle.js';
