import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAgreementRecipientUrl,
  defaultEnvelopeCopy,
  documentTypeLabel,
  envelopeActionLabel,
  envelopeClosingText,
  resolveAgreementRecipient,
} from './agreementEmail.js';

test('documentTypeLabel covers all Document One kinds', () => {
  assert.equal(documentTypeLabel('LEASE'), 'Lease');
  assert.equal(documentTypeLabel('TEMPORARY_OWNERSHIP'), 'Temporary ownership');
  assert.equal(documentTypeLabel('LETTER'), 'Letter');
  assert.equal(documentTypeLabel('OTHER'), 'Document');
  assert.equal(documentTypeLabel('TYLO_TRAINING_CERTIFICATE'), 'Training Certificate');
});

test('Training Certificate envelope copy matches acknowledgement template', () => {
  const cert = {
    type: 'TYLO_TRAINING_CERTIFICATE',
    signingType: 'NON_SIGNING',
    status: 'SENT',
  };
  assert.equal(
    defaultEnvelopeCopy(cert),
    'Your Training Certificate is ready for review and acknowledgement.'
  );
  assert.equal(
    envelopeClosingText(cert),
    'Please review the document and complete the acknowledgement.'
  );
  assert.equal(envelopeActionLabel(cert), 'Open & Acknowledge Document');
});

test('resolveAgreementRecipient prefers receiver signer email', () => {
  const hit = resolveAgreementRecipient({
    partyEmail: 'party@example.com',
    partyName: 'Party',
    signers: [
      { partySide: 'SENDER', email: 'owner@example.com', name: 'Owner' },
      { partySide: 'RECEIVER', email: 'receiver@example.com', name: 'Receiver' },
    ],
  });
  assert.equal(hit.email, 'receiver@example.com');
  assert.equal(hit.name, 'Receiver');
});

test('buildAgreementRecipientUrl prefers short code', () => {
  const url = buildAgreementRecipientUrl({
    recipientShortCode: 'abc123',
    recipientAccessToken: 'long-token',
  });
  assert.match(url, /\/s\/abc123$/);
  assert.doesNotMatch(url, /long-token/);
});
