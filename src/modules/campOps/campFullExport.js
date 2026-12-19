import { formatDate, formatDateTime, formatDurationHhMm, formatTimeOfDay } from '../../utils/dateFormat.js';
import { toProperTitleCase } from '../../utils/textFormat.js';
import { formatConsumablesUsedSummary } from './campConsumables.js';
import {
  CAMP_EXPORT_SAMPLE_ROW,
  CAMP_SOURCE_LABELS,
  currentExportColumnKeys,
  getCampExportColumns,
} from './campExportFieldSchema.js';
import {
  CAMP_LIFECYCLE_STAGES,
  campSnapshotPricing,
  computeLifecycleDerived,
  normalizeExecutionDocType,
  withCampLifecycle,
} from './campOps.lifecycle.js';
import {
  EXECUTION_STATUS,
  normalizeExecutionStatus,
  resolveCancelledClosureExecutionStatus,
} from './campOps.lifecycle.js';
import { withRequestReview, REQUEST_REVIEW_LABELS } from './campOps.requestReview.js';
import { withCampSchedule } from './campOps.helpers.js';

const LIFECYCLE_STAGE_LABELS = Object.fromEntries(
  CAMP_LIFECYCLE_STAGES.map((stage) => [stage.id, stage.label]),
);

const PAYMENT_SUBMIT_LABELS = {
  payment_confirmed: 'Validation Completed',
  payment_not_checked: 'Validation Pending',
  payment_hold: 'Payment On Hold',
};

const FINANCE_PAYMENT_LABELS = {
  not_paid: 'Not Paid',
  under_review: 'Under Review',
  paid: 'Payment Completed',
};

const CANCELLED_BY_LABELS = {
  brand: 'Client',
  khw: 'Tylo',
};

export const CAMP_FULL_EXPORT_COLUMNS = getCampExportColumns();

/** Selected columns in the order the user chose (Advanced export templates); unknown keys and repeats are dropped. */
export function resolveExportColumns(columnKeys) {
  const all = getCampExportColumns();
  if (!Array.isArray(columnKeys) || !columnKeys.length) return all;
  const byKey = new Map(all.map((column) => [column.key, column]));
  const selected = currentExportColumnKeys(columnKeys).filter((key) => byKey.has(key)).map((key) => byKey.get(key));
  return selected.length ? selected : all;
}

/** Export dates as DD-MM-YYYY; datetimes as DD-MM-YYYY HH:mm (24-hour). */
function formatExportDate(value) {
  if (!value) return '';
  const text = String(value).trim();
  if (!text) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const formatted = formatDate(text);
    return formatted === '-' ? text : formatted;
  }
  if (/[T\s]\d{1,2}:\d{2}/.test(text) || /^\d{4}-\d{2}-\d{2}.+/.test(text)) {
    const formatted = formatDateTime(text);
    return formatted === '-' ? text : formatted;
  }
  const formatted = formatDate(text);
  return formatted === '-' ? text : formatted;
}

function formatExportTime(value) {
  if (!value) return '';
  return formatTimeOfDay(value) || String(value).trim();
}

function formatTimeFrameRange(startTime = '', endTime = '') {
  const start = formatExportTime(startTime);
  const end = formatExportTime(endTime);
  if (start && end) return `${start} – ${end}`;
  return start || end || '';
}

/** Cancel form Source; "Others" carries the typed detail, e.g. "Others - SMS". */
function formatCancellationSource(camp = {}) {
  const source = String(camp.cancellationSource || '').trim();
  const other = String(camp.cancellationSourceOther || '').trim();
  return source === 'Others' && other ? `${source} - ${other}` : source;
}

/** Remark, then when and how it was cancelled: "Cancelled by Tylo · Resource Issue · HCW Backout · 19-12-2026 · 02:57 PM · Whatsapp". */
function formatCancellationRemark(camp = {}) {
  const at = camp.cancelledAt ? new Date(camp.cancelledAt) : null;
  return [
    String(camp.cancellationReason || '').trim(),
    at ? formatDate(at) : '',
    at ? formatExportTime(at) : '',
    formatCancellationSource(camp),
  ].filter(Boolean).join(' · ');
}

function countExecutionDocs(docs = [], targetType) {
  return docs.filter((doc) => normalizeExecutionDocType(doc?.docType) === targetType).length;
}

/**
 * Execution Status wording for Camp One downloads only (stored values unchanged):
 * - Cancelled by Client / Cancelled by Tylo → as is
 * - Camp Completed / Marked Executed → Camp Executed
 * - Scheduled but refused (camp rejected, HCW assignment refused, or legacy Refused) → Camp Refused
 * - Everything else (Planned: Camp Scheduled / Camp Ongoing) → Camp Scheduled
 */
export function exportExecutionStatusLabel(camp = {}) {
  const closure = resolveCancelledClosureExecutionStatus(camp);
  if (closure) return closure;
  const exec = normalizeExecutionStatus(camp.executionStatus || camp.effectiveExecutionStatus);
  if (exec === EXECUTION_STATUS.CAMP_COMPLETED || exec === EXECUTION_STATUS.MARKED_EXECUTED) {
    return 'Camp Executed';
  }
  if (exec === 'Cancelled') return 'Cancelled';
  const refused = exec === 'Refused'
    || String(camp.status || '').trim() === 'rejected'
    || String(camp.assignmentDecision || '').trim().toLowerCase() === 'refuse'
    || String(camp.assignmentStatus || '').trim() === 'Refused'
    || normalizeExecutionStatus(camp.assignmentRefusalReason) === 'Refused';
  if (refused) return 'Camp Refused';
  return 'Camp Scheduled';
}

export function prepareCampForFullExport(camp = {}) {
  const base = camp?.toObject ? camp.toObject() : { ...camp };
  const enriched = withRequestReview(withCampLifecycle(withCampSchedule(base)));
  const derived = computeLifecycleDerived(enriched, { pricing: campSnapshotPricing(enriched) });
  const docs = Array.isArray(enriched.executionDocuments) ? enriched.executionDocuments : [];
  const source = String(enriched.source || '').trim();

  return {
    ...enriched,
    ...derived,
    deletedLabel: enriched.isDeleted === true ? 'Yes' : 'No',
    deletedAt: formatExportDate(enriched.deletedAt),
    deletionReason: String(enriched.deletionReason || '').trim(),
    deletedBy: enriched.deletedBy == null ? '' : String(enriched.deletedBy),
    status: toProperTitleCase(String(enriched.status || '').replaceAll('_', ' ')),
    executionStatus: exportExecutionStatusLabel(enriched),
    lifecycleStage: LIFECYCLE_STAGE_LABELS[enriched.lifecycleStage] || enriched.lifecycleStage || '',
    requestReviewStatusLabel: enriched.requestReviewStatusLabel
      || REQUEST_REVIEW_LABELS[enriched.requestReviewStatus]
      || '',
    sourceLabel: CAMP_SOURCE_LABELS[source] || source,
    requestDate: formatExportDate(enriched.requestDate),
    campDate: formatExportDate(enriched.campDate),
    startTime: formatExportTime(enriched.startTime),
    endTime: formatExportTime(enriched.endTime),
    inTime: formatExportTime(enriched.inTime),
    outTime: formatExportTime(enriched.outTime),
    timeFrameRange: formatTimeFrameRange(enriched.startTime, enriched.endTime),
    cancelledByLabel: CANCELLED_BY_LABELS[enriched.cancelledBy] || enriched.cancelledBy || '',
    cancelledAt: formatExportDate(enriched.cancelledAt),
    cancellationReason: formatCancellationRemark(enriched),
    durationHours: formatDurationHhMm(enriched.durationHours ?? derived.durationHours),
    totalHours: formatDurationHhMm(derived.totalHours ?? enriched.totalHours),
    extraHours: formatDurationHhMm(derived.extraHours ?? enriched.extraHours),
    patientsCount: enriched.patientsCount ?? enriched.actualPatients ?? 0,
    paymentSubmitStatus: PAYMENT_SUBMIT_LABELS[enriched.paymentSubmitStatus]
      || enriched.paymentSubmitStatus
      || '',
    financePaymentStatus: FINANCE_PAYMENT_LABELS[enriched.financePaymentStatus]
      || enriched.financePaymentStatus
      || '',
    executedAt: formatExportDate(enriched.executedAt),
    submittedAt: formatExportDate(enriched.submittedAt),
    submittedToFinanceAt: formatExportDate(enriched.submittedToFinanceAt),
    financeProcessedAt: formatExportDate(enriched.financeProcessedAt),
    doctorFormCount: countExecutionDocs(docs, 'doctor_form'),
    patientFormCount: countExecutionDocs(docs, 'patient_form'),
    otherDocCount: countExecutionDocs(docs, 'other'),
    gpsSelfieCount: countExecutionDocs(docs, 'gps_selfie'),
    consumablesUsedSummary: formatConsumablesUsedSummary(enriched.consumablesUsed),
  };
}

export function buildCampFullExportRow(camp = {}, columns = CAMP_FULL_EXPORT_COLUMNS) {
  const values = prepareCampForFullExport(camp);
  return columns.map((column) => {
    const value = values[column.key];
    if (value == null) return '';
    if (Array.isArray(value)) return value.length;
    if (typeof value === 'object') return '';
    return value;
  });
}

export function campFullExportHeaders(columns = CAMP_FULL_EXPORT_COLUMNS) {
  return columns.map((column) => column.label);
}

export function campFullExportRows(camps = [], columns = CAMP_FULL_EXPORT_COLUMNS) {
  return camps.map((camp) => buildCampFullExportRow(camp, columns));
}

export function campFullExportSampleRow(columns = CAMP_FULL_EXPORT_COLUMNS) {
  return columns.map((column) => {
    const value = CAMP_EXPORT_SAMPLE_ROW[column.key];
    return value == null ? '' : value;
  });
}
