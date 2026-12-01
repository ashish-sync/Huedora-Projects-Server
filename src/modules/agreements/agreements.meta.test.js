import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAgreementsMeta,
  AGREEMENT_STATUS_META,
  AGREEMENT_STICKY_STATUSES,
} from './agreements.meta.js';
import { DOCUMENT_TYPES } from '../templates/documentTypes.js';
import { SIGNATURE_ROLES } from '../signatures/signature.constants.js';

describe('agreements.meta (W4 AGR-01 / AGR-07 / SIG-01)', () => {
  it('exposes unified status labels and document types', () => {
    const meta = buildAgreementsMeta();
    assert.equal(meta.version, 'agreements-meta-w4');
    assert.deepEqual(meta.documentTypes, [...DOCUMENT_TYPES]);
    assert.equal(meta.statusMeta.SENT.label, AGREEMENT_STATUS_META.SENT.label);
    assert.deepEqual(meta.stickyStatuses, [...AGREEMENT_STICKY_STATUSES]);
  });

  it('includes signature roles SSOT', () => {
    const meta = buildAgreementsMeta();
    assert.deepEqual(meta.signatureRoles, SIGNATURE_ROLES);
    assert.ok(meta.allowedActions.send);
    assert.ok(meta.allowedActions.activate);
  });
});
