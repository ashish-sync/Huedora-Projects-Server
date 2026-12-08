import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DOCUMENT_TYPES,
  DEFAULT_DOCUMENT_TYPE,
  normalizeDocumentType,
  resolveTemplateDocumentType,
  assertDocumentType,
  shouldStampAgreementSignatureFooter,
} from './documentTypes.js';

describe('documentTypes (DOC-01)', () => {
  it('exposes the Document One picklist values including TYLO Training Certificate', () => {
    assert.deepEqual([...DOCUMENT_TYPES], [
      'LEASE',
      'TEMPORARY_OWNERSHIP',
      'LETTER',
      'OTHER',
      'TYLO_TRAINING_CERTIFICATE',
    ]);
  });

  it('normalizes known types and rejects unknown', () => {
    assert.equal(normalizeDocumentType('letter'), 'LETTER');
    assert.equal(normalizeDocumentType('Temporary Ownership'), 'TEMPORARY_OWNERSHIP');
    assert.equal(normalizeDocumentType('OTHER'), 'OTHER');
    assert.equal(normalizeDocumentType('LEASE'), 'LEASE');
    assert.equal(normalizeDocumentType('TYLO Training Certificate'), 'TYLO_TRAINING_CERTIFICATE');
    assert.equal(normalizeDocumentType('training_certificate'), 'TYLO_TRAINING_CERTIFICATE');
    assert.equal(normalizeDocumentType('NOT_A_TYPE'), null);
    assert.equal(normalizeDocumentType(''), null);
  });

  it('does not coerce LETTER/OTHER to LEASE', () => {
    assert.equal(
      resolveTemplateDocumentType({ documentType: 'LETTER', agreementType: 'LEASE' }),
      'LETTER'
    );
    assert.equal(
      resolveTemplateDocumentType({ documentType: 'OTHER', agreementType: 'LEASE' }),
      'OTHER'
    );
    assert.equal(
      resolveTemplateDocumentType({ documentType: 'TEMPORARY_OWNERSHIP' }),
      'TEMPORARY_OWNERSHIP'
    );
    assert.equal(resolveTemplateDocumentType({}), DEFAULT_DOCUMENT_TYPE);
  });

  it('assertDocumentType throws on invalid values', () => {
    assert.equal(assertDocumentType('LETTER'), 'LETTER');
    assert.throws(() => assertDocumentType('BOGUS'), /must be one of/);
  });

  it('skips Sender/Receiver PDF footer only for TYLO Training Certificate', () => {
    assert.equal(shouldStampAgreementSignatureFooter('LEASE'), true);
    assert.equal(shouldStampAgreementSignatureFooter('LETTER'), true);
    assert.equal(shouldStampAgreementSignatureFooter('TYLO_TRAINING_CERTIFICATE'), false);
    assert.equal(shouldStampAgreementSignatureFooter('TYLO Training Certificate'), false);
  });
});
