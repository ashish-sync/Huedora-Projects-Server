/**
 * FIN-02 — Commercial lifecycle meta (payment statuses + ageing).
 */

import { COMMERCIAL_DOC_STATUSES } from './finance.constants.js';
import { DOCUMENT_NUMBER_STANDARDS } from './documentNumbering.js';
import {
  COMMERCIAL_STATUS_BY_TYPE,
  paymentStatusFromAgeingDays,
} from './financeCommercial.service.js';

export const COMMERCIAL_AGEING_POLICY = Object.freeze({
  unpaidUnderMaxDays: 30,
  underLabel: 'Unpaid under 30D',
  overLabel: 'Unpaid over 30D',
});

export const COMMERCIAL_STAGE_FILTERS = Object.freeze([
  { value: 'Drafting', label: 'Drafting' },
  { value: 'Submitted', label: 'Submitted' },
  { value: 'Issued', label: 'Issued' },
  { value: 'Cancelled', label: 'Cancelled' },
]);

export function buildCommercialMeta() {
  return {
    version: 'finance-commercial-meta-w2',
    commercialStatuses: COMMERCIAL_DOC_STATUSES,
    commercialStageFilters: COMMERCIAL_STAGE_FILTERS,
    commercialStatusByType: COMMERCIAL_STATUS_BY_TYPE,
    ageing: COMMERCIAL_AGEING_POLICY,
    documentNumberStandards: DOCUMENT_NUMBER_STANDARDS,
    documentNumberFormat: 'PREFIXFY/MM/SEQ',
  };
}

/** Contract helper for tests — must match paymentStatusFromAgeingDays. */
export function ageingLabelForDays(days) {
  return paymentStatusFromAgeingDays(days);
}
