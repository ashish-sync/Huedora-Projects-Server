/**
 * AGR-01 / AGR-07 / SIG-01 — Agreements + signature roles meta (W4).
 */

import { DOCUMENT_TYPES } from '../templates/documentTypes.js';
import { SIGNATURE_ROLES } from '../signatures/signature.constants.js';

export const AGREEMENT_STATUSES = Object.freeze([
  'DRAFT',
  'SENT',
  'PARTIALLY_SIGNED',
  'COMPLETED',
  'ACTIVE',
  'DECLINED',
  'TERMINATED',
]);

/** Single SSOT for list + detail badges (resolves prior list≠detail drift). */
export const AGREEMENT_STATUS_META = Object.freeze({
  DRAFT: { label: 'Draft', tone: 'neutral' },
  SENT: { label: 'Pending signature', tone: 'info' },
  PARTIALLY_SIGNED: { label: 'Partially signed', tone: 'warn' },
  COMPLETED: { label: 'Completed', tone: 'ok' },
  ACTIVE: { label: 'Active', tone: 'ok' },
  DECLINED: { label: 'Declined', tone: 'danger' },
  TERMINATED: { label: 'Terminated', tone: 'neutral' },
});

export const AGREEMENT_SIGNING_TYPES = Object.freeze(['SIGNING', 'NON_SIGNING']);

export const AGREEMENT_SIGNER_DONE_STATUSES = Object.freeze(['SIGNED', 'ACKNOWLEDGED']);

/** Sticky statuses never overwritten by computeStatus. */
export const AGREEMENT_STICKY_STATUSES = Object.freeze(['ACTIVE', 'TERMINATED']);

/**
 * Declarative transition table (AGR-07) — mirrors route behaviour today.
 * Server route handlers remain authoritative.
 */
export const AGREEMENT_ALLOWED_ACTIONS = Object.freeze({
  send: { from: ['DRAFT', 'DECLINED'], toHint: 'SENT|PARTIALLY_SIGNED' },
  activate: { from: ['COMPLETED'], to: 'ACTIVE' },
  terminate: { from: ['ACTIVE', 'COMPLETED'], to: 'TERMINATED' },
  resign: { from: ['SENT', 'PARTIALLY_SIGNED'], to: 'DECLINED' },
});

export function buildAgreementsMeta() {
  return {
    version: 'agreements-meta-w4',
    documentTypes: DOCUMENT_TYPES,
    signingTypes: AGREEMENT_SIGNING_TYPES,
    agreementStatuses: AGREEMENT_STATUSES,
    statusMeta: AGREEMENT_STATUS_META,
    signerDoneStatuses: AGREEMENT_SIGNER_DONE_STATUSES,
    stickyStatuses: AGREEMENT_STICKY_STATUSES,
    allowedActions: AGREEMENT_ALLOWED_ACTIONS,
    listFilterGroups: [
      { key: 'SENT,PARTIALLY_SIGNED', label: 'Pending signature' },
    ],
    signatureRoles: SIGNATURE_ROLES,
    signatureRolesEndpoint: '/signatures/meta/roles',
    signaturePicklistKey: 'signature.role',
  };
}
