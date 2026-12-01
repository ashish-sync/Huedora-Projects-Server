/**
 * CAMP-001…007 / CAMP-012 — Camp One workflow meta (W1).
 * Read-only SSOT snapshot of today's hardcoded rules. Server remains authoritative
 * for mutations; Client may consume this for labels / dropdowns / calendars.
 */

import {
  CAMP_LIFECYCLE_STAGES,
  EXECUTION_STATUS,
  EXECUTION_STATUSES,
  CHARGEABLE_STATUSES,
  ANY_ESCALATION_OPTIONS,
  PAYMENT_SUBMIT_STATUSES,
  PAYMENT_SUBMIT_STATUS_LABELS,
  FINANCE_PAYMENT_STATUSES,
  FINANCE_PAYMENT_STATUS_LABELS,
  ATTIRE_CHECK_OPTIONS,
  QUALITY_RATINGS,
} from './campOps.lifecycle.js';
import { CAMP_OPS_STATUSES } from './campOps.constants.js';
import {
  CAMP_CLOSURE_TYPES,
  CAMP_CLOSURE_TAXONOMY,
  CANCELLED_BY_TYLO_REASON_LABELS,
  CLOSURE_TYPES_BY_STAGE,
} from './campOps.closure.js';

export { CLOSURE_TYPES_BY_STAGE };
import {
  WORKFLOW_ACTIONS,
  EXECUTION_STATUS_LABELS,
  PAYMENT_SUBMIT_LABELS,
  FINANCE_PAYMENT_LABELS,
} from './campOps.workflow.js';
import {
  REQUEST_REVIEW_STATUSES,
  REQUEST_REVIEW_LABELS,
} from './campOps.requestReview.js';
import { buildWorkingCalendarMeta } from './campWorkingCalendars.js';

/**
 * Declarative Mark Complete / finance settlement checklist (CAMP-007).
 * Messages match getMarkCompleteBlockers / getExecutionFinanceBlockers today.
 */
export const FINANCE_SETTLEMENT_CHECKLIST = Object.freeze([
  {
    id: 'execution_promoted',
    field: 'executionStatus',
    label: 'Chargeable Status, In Time, and Attire (Executed)',
    required: true,
  },
  { id: 'chargeable_status', field: 'chargeableStatus', label: 'Chargeable Status', required: true },
  { id: 'in_time', field: 'inTime', label: 'In Time', required: true },
  { id: 'attire', field: 'attire', label: 'Attire', required: true },
  { id: 'out_time', field: 'outTime', label: 'Out Time', required: true },
  { id: 'km_round_trip', field: 'kmRoundTrip', label: 'Travelled Kms (Round Trip)', required: true },
  { id: 'patients', field: 'actualPatients', label: 'Patients Screened', required: true },
  { id: 'rx_count', field: 'rxCount', label: 'Product Count', required: true },
  { id: 'doctor_form', field: 'executionDocuments.doctor_form', label: 'DF (doctor form)', required: true },
  { id: 'patient_form', field: 'executionDocuments.patient_form', label: 'PF (patient form)', required: true },
  { id: 'consumables', field: 'consumablesUsed', label: 'Mapped consumables', required: true },
]);

/**
 * Cancellation chargeability policy snapshot (CAMP-006) — behaviour-identical defaults.
 * Tunable Client Master overrides are a later wave; this documents today's rules.
 */
export const CLOSURE_CHARGEABILITY_POLICY = Object.freeze({
  executionCancelRequiresChargeableStatus: true,
  nonChargeableZerosRevenue: true,
  partialTreatedAsChargeableForUnitPick: true,
  cancelledByClientMapsTo: 'brand',
  cancelledByTyloMapsTo: 'khw',
  financialStageClosuresAllowed: false,
});

export function buildCampOpsMeta() {
  return {
    version: 'camp-ops-meta-w1',
    lifecycleStages: CAMP_LIFECYCLE_STAGES,
    campStatuses: CAMP_OPS_STATUSES,
    executionStatuses: EXECUTION_STATUSES,
    executionStatus: EXECUTION_STATUS,
    executionStatusLabels: EXECUTION_STATUS_LABELS,
    chargeableStatuses: CHARGEABLE_STATUSES,
    anyEscalationOptions: ANY_ESCALATION_OPTIONS,
    attireOptions: ATTIRE_CHECK_OPTIONS,
    qualityRatings: QUALITY_RATINGS,
    paymentSubmitStatuses: PAYMENT_SUBMIT_STATUSES,
    paymentSubmitStatusLabels: {
      ...PAYMENT_SUBMIT_STATUS_LABELS,
      ...PAYMENT_SUBMIT_LABELS,
    },
    financePaymentStatuses: FINANCE_PAYMENT_STATUSES,
    financePaymentStatusLabels: {
      ...FINANCE_PAYMENT_STATUS_LABELS,
      ...FINANCE_PAYMENT_LABELS,
    },
    workflowActions: WORKFLOW_ACTIONS,
    workflowActionKeys: Object.values(WORKFLOW_ACTIONS),
    closureTypes: CAMP_CLOSURE_TYPES,
    closureTaxonomy: CAMP_CLOSURE_TAXONOMY,
    closureTypesByStage: CLOSURE_TYPES_BY_STAGE,
    cancelledByTyloReasonLabels: CANCELLED_BY_TYLO_REASON_LABELS,
    closureChargeabilityPolicy: CLOSURE_CHARGEABILITY_POLICY,
    financeSettlementChecklist: FINANCE_SETTLEMENT_CHECKLIST,
    requestReviewStatuses: REQUEST_REVIEW_STATUSES,
    requestReviewLabels: REQUEST_REVIEW_LABELS,
    workingCalendars: buildWorkingCalendarMeta(),
  };
}
