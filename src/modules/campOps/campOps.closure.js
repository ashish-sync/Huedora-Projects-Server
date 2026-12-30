import { applyRequestReviewTransition } from './campOps.requestReview.js';
import { CHARGEABLE_STATUSES } from './campOps.lifecycle.js';
import { clearCampHcwAssignment, endCampHcwAssignment } from './hcwAssignmentGap.js';

export { CHARGEABLE_STATUSES };

export const CAMP_CLOSURE_TYPES = [
  'Cancelled by Client',
  'Refused',
  'Cancelled by Tylo',
];

/** Stage → allowed closure types (CAMP-005). SSOT for getAvailableClosureTypes + meta. */
export const CLOSURE_TYPES_BY_STAGE = Object.freeze({
  request: ['Refused'],
  assignment: ['Refused'],
  execution: ['Cancelled by Tylo', 'Cancelled by Client'],
  financial: [],
});

export const CAMP_CLOSURE_TAXONOMY = {
  'Cancelled by Client': {
    'Client Decision': [
      { value: 'client_cancelled', label: 'Client Cancelled' },
      { value: 'client_rescheduled', label: 'Client Rescheduled' },
    ],
  },
  Refused: {
    'Request Issue': [
      { value: 'other_request_issues', label: 'Other Request Issues' },
      { value: 'duplicate_request', label: 'Duplicate Request' },
      { value: 'delayed_confirmation', label: 'Delayed Confirmation' },
      { value: 'short_notice', label: 'Short Notice' },
      { value: 'non_serviceable_hq', label: 'Non Serviceable HQ' },
    ],
  },
  'Cancelled by Tylo': {
    'Resource Issue': [
      { value: 'hcw_unavailability', label: 'HCW Unavailability' },
      { value: 'hcw_backout', label: 'HCW Backout' },
    ],
    'Operational Issue': [
      { value: 'punctuality', label: 'Punctuality' },
      { value: 'compliance_knowledge', label: 'Compliance & Knowledge' },
      { value: 'grooming_issue', label: 'Grooming Issue' },
    ],
    'Device & Inventory': [
      { value: 'device_failure', label: 'Device Failure' },
      { value: 'inventory_shortage', label: 'Inventory Shortage' },
      { value: 'missing_consumables', label: 'Missing Consumables' },
    ],
    'External Factors': [
      { value: 'adverse_weather', label: 'Adverse Weather' },
      { value: 'force_majeure', label: 'Force Majeure' },
    ],
    Other: [
      { value: 'other_mandatory_remarks', label: 'Other (Mandatory Remarks)' },
    ],
  },
};

/**
 * Cancel camp → Cancelled by Tylo → Reason dropdown values.
 * Client One "Tylo Cancellation Reasons" chart uses this exact list.
 */
export const CANCELLED_BY_TYLO_REASON_LABELS = Object.keys(
  CAMP_CLOSURE_TAXONOMY['Cancelled by Tylo'],
);

const LEGACY_REFUSAL_ALIASES = {
  Rejected: 'Refused',
  'Cancelled by TCPL': 'Cancelled by Tylo',
};

const LEGACY_REASON_CODES = {
  1: 'client_cancelled',
  2: 'duplicate_request',
  3: 'hcw_unavailability',
  4: 'device_failure',
  5: 'other_mandatory_remarks',
};

export function normalizeClosureType(value = '') {
  const raw = String(value || '').trim();
  return LEGACY_REFUSAL_ALIASES[raw] || raw;
}

export function isCampHcwAssigned(camp = {}) {
  if (camp.assignmentStatus === 'Assigned') return true;
  if (camp.hcwContactId) return true;
  if (camp.assignmentDecision === 'assign' && (camp.hcwName || camp.hcwContact)) return true;
  if (camp.lifecycleStage === 'execution' && camp.assignmentDecision === 'assign') return true;
  return false;
}

export { clearCampHcwAssignment } from './hcwAssignmentGap.js';

export function getAvailableClosureTypes(camp = {}) {
  const stage = String(camp.lifecycleStage || 'request').trim();
  return [...(CLOSURE_TYPES_BY_STAGE[stage] || CLOSURE_TYPES_BY_STAGE.request)];
}

export function getClosureReasonCategories(closureType, camp = {}) {
  const normalizedType = normalizeClosureType(closureType);
  const allowedTypes = camp ? getAvailableClosureTypes(camp) : CAMP_CLOSURE_TYPES;
  if (!allowedTypes.includes(normalizedType)) return [];
  const tree = CAMP_CLOSURE_TAXONOMY[normalizedType];
  return tree ? Object.keys(tree) : [];
}

export function hasSingleClosureReasonCategory(closureType, camp = {}) {
  return getClosureReasonCategories(closureType, camp).length === 1;
}

export function resolveClosureReasonCategory(closureType, reasonCategory = '', camp = {}) {
  const categories = getClosureReasonCategories(closureType, camp);
  const selected = String(reasonCategory || '').trim();
  if (selected && categories.includes(selected)) return selected;
  if (categories.length === 1) return categories[0];
  return '';
}

export function getClosureSubReasons(closureType, reasonCategory) {
  const tree = CAMP_CLOSURE_TAXONOMY[normalizeClosureType(closureType)];
  if (!tree || !reasonCategory) return [];
  return tree[reasonCategory] || [];
}

export function findClosureSubReason(closureType, reasonCategory, subReasonValue) {
  return getClosureSubReasons(closureType, reasonCategory)
    .find((item) => item.value === subReasonValue) || null;
}

export function closureSubReasonRequiresRemarks(subReasonValue) {
  return subReasonValue === 'other_mandatory_remarks'
    || subReasonValue === 'other_request_issues';
}

export function normalizeClosureSubReason(value = '') {
  const raw = String(value || '').trim();
  if (LEGACY_REASON_CODES[raw]) return LEGACY_REASON_CODES[raw];
  return raw;
}

export function resolveClosureSelection({
  closureType,
  reasonCategory,
  subReason,
  reasonCode,
  closureReasonCode,
  camp,
} = {}) {
  const normalizedType = normalizeClosureType(closureType);
  const category = resolveClosureReasonCategory(normalizedType, reasonCategory, camp);
  const rawSubReason = normalizeClosureSubReason(subReason || reasonCode || closureReasonCode);
  const allowedTypes = camp ? getAvailableClosureTypes(camp) : CAMP_CLOSURE_TYPES;

  if (!allowedTypes.includes(normalizedType)) {
    const stage = String(camp?.lifecycleStage || 'request').trim();
    if (stage === 'execution') {
      throw new Error('At execution stage, only Cancelled by Tylo or Cancelled by Client is allowed');
    }
    if (stage === 'assignment') {
      throw new Error('Only Refused is allowed at the assignment stage');
    }
    throw new Error('Only Refused is allowed at the request stage');
  }
  if (!category) {
    throw new Error('Select a reason');
  }
  const subReasonMeta = findClosureSubReason(normalizedType, category, rawSubReason);
  if (!subReasonMeta) {
    throw new Error('Select a sub-reason');
  }

  return {
    closureType: normalizedType,
    reasonCategory: category,
    subReason: subReasonMeta.value,
    subReasonLabel: subReasonMeta.label,
  };
}

export function buildClosureRemark({
  closureType,
  reasonCategory,
  subReasonLabel,
  closureRemarks = '',
} = {}) {
  const parts = [closureType, reasonCategory, subReasonLabel].filter(Boolean);
  const base = parts.join(' · ');
  const remarks = String(closureRemarks || '').trim();
  return remarks ? `${base} — ${remarks}` : base;
}

/**
 * The closure as a client may read it: only what was picked from a list. Typed text is shown as "Others",
 * also for older camps whose reason was saved as plain text.
 * @param closureType 'Cancelled by Client', 'Cancelled by Tylo', 'Cancelled' or 'Refused'
 */
export function closureForClient(camp = {}, closureType = '') {
  const type = normalizeClosureType(closureType);
  const category = String(camp.closureReasonCategory || '').trim();
  const picked = findClosureSubReason(type, category, normalizeClosureSubReason(camp.closureSubReason || camp.closureReasonCode));
  const reason = !picked || closureSubReasonRequiresRemarks(picked.value) ? 'Others' : picked.label;
  const source = String(camp.cancellationSource || '').trim();
  return {
    reason: [type, picked && category !== 'Other' ? category : '', reason].filter(Boolean).join(' · '),
    source: !source || CANCELLATION_SOURCES.has(source) ? source : 'Others',
  };
}

export function canCloseCampStatus(status) {
  return !['cancelled', 'rejected'].includes(String(status || '').trim());
}

export function canCloseCampRecord(camp = {}) {
  if (!canCloseCampStatus(camp?.status)) return false;
  if (String(camp?.lifecycleStage || '').trim() === 'financial') return false;
  return true;
}

const CANCELLATION_SOURCES = new Set(['Whatsapp', 'Email', 'Call', 'Others']);

function resolveCancelledAt(value) {
  const raw = String(value || '').trim();
  if (!raw) return new Date().toISOString();
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('Enter a valid cancellation date and time');
  }
  return parsed.toISOString();
}

export function applyCampClosure(camp, {
  closureType,
  reasonCategory,
  subReason,
  reasonCode,
  closureReasonCode,
  closureRemarks = '',
  chargeableStatus,
  cancelledAt,
  cancellationSource,
  cancellationSourceOther,
  actor,
} = {}) {
  const resolved = resolveClosureSelection({
    closureType,
    reasonCategory,
    subReason,
    reasonCode,
    closureReasonCode,
    camp,
  });

  if (closureSubReasonRequiresRemarks(resolved.subReason) && !String(closureRemarks || '').trim()) {
    throw new Error('Remarks are required for this sub-reason');
  }
  if (!canCloseCampStatus(camp.status)) {
    throw new Error('Camp is already closed');
  }

  const stage = String(camp?.lifecycleStage || 'request').trim();
  // Prefer body value, else keep Chargeable Status already set on the Execution form.
  const nextChargeableStatus = String(chargeableStatus ?? camp.chargeableStatus ?? '').trim();
  if (stage === 'execution') {
    if (!CHARGEABLE_STATUSES.includes(nextChargeableStatus)) {
      throw new Error('Set Chargeable Status on the camp before cancelling');
    }
    const source = String(cancellationSource || '').trim();
    if (!CANCELLATION_SOURCES.has(source)) {
      throw new Error('Select cancellation source');
    }
    if (source === 'Others' && !String(cancellationSourceOther || '').trim()) {
      throw new Error('Specify the cancellation source');
    }
  }

  const remark = buildClosureRemark({
    closureType: resolved.closureType,
    reasonCategory: resolved.reasonCategory,
    subReasonLabel: resolved.subReasonLabel,
    closureRemarks,
  });

  camp.closureReasonCategory = resolved.reasonCategory;
  camp.closureSubReason = resolved.subReason;
  camp.closureSubReasonLabel = resolved.subReasonLabel;
  camp.closureReasonCode = resolved.subReason;
  camp.cancellationReason = remark;
  camp.assignmentRefusalReason = resolved.closureType;
  if (resolved.closureType === 'Refused') clearCampHcwAssignment(camp);
  else endCampHcwAssignment(camp);
  camp.remarks = remark;

  if (stage === 'execution' && CHARGEABLE_STATUSES.includes(nextChargeableStatus)) {
    camp.chargeableStatus = nextChargeableStatus;
  }

  if (resolved.closureType === 'Refused') {
    camp.status = 'rejected';
    camp.rejectionReason = remark;
    camp.lifecycleStage = 'request';
    camp.requestReviewStatus = 'request_rejected';
    camp.assignmentStatus = 'Unassigned';
    applyRequestReviewTransition(camp, 'reject', { reason: remark, actor });
    return;
  }

  // Cancellation only valid from Execution (enforced by getAvailableClosureTypes).
  if (stage !== 'execution') {
    throw new Error('Cancellation is only permitted during Execution');
  }

  camp.status = 'cancelled';
  camp.cancelledBy = resolved.closureType === 'Cancelled by Client' ? 'brand' : 'khw';
  camp.cancelledAt = resolveCancelledAt(cancelledAt);
  camp.cancellationSource = String(cancellationSource || '').trim();
  camp.cancellationSourceOther = camp.cancellationSource === 'Others'
    ? String(cancellationSourceOther || '').trim().slice(0, 120)
    : '';

  // Closure Type = Execution Status. These cancels advance to Finance & Settlement.
  if (
    resolved.closureType === 'Cancelled by Tylo'
    || resolved.closureType === 'Cancelled by Client'
  ) {
    camp.executionStatus = resolved.closureType;
    camp.lifecycleStage = 'financial';
    camp.paymentSubmitStatus = camp.paymentSubmitStatus || 'payment_not_checked';
  }
}
