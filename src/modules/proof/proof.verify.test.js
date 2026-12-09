import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  clearPersistenceCache,
  configurePersistence,
  hydratePersistence,
  saveCollection,
} from '../../store/persistence.js';
import { Agreement } from '../agreements/agreement.model.js';
import { markContactTyloCertifiedFromAgreement } from '../agreements/tyloCertification.js';
import {
  CERTIFICATE_ID_RE,
  ensureTrainingCertificateId,
  normalizeCertificateId,
  normalizeRecipientName,
  recipientNameMatchesProof,
} from './proofCertificateId.js';
import { verifyTrainingCertificate } from './proof.service.js';

let tempDir = '';

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-proof-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
});

test.after(() => {
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test('certificate id binds to Document One CRT number', async () => {
  clearPersistenceCache();
  await saveCollection('counters', [], { allowDestructiveSync: true });
  await saveCollection('agreements', [], { allowDestructiveSync: true });

  const agreement = {
    _id: 'agr-mint-1',
    type: 'TYLO_TRAINING_CERTIFICATE',
    agreementNumber: 'CRT-000042',
    title: 'Basic Nutrition, Hygiene, and Healthcare Activation',
    completedAt: '2026-12-08T10:00:00.000Z',
    async save() {
      return this;
    },
  };

  await ensureTrainingCertificateId(agreement);
  assert.match(agreement.certificateId, CERTIFICATE_ID_RE);
  assert.equal(agreement.certificateId, 'CRT-000042');
  assert.equal(agreement.certificateProgram, 'Basic Nutrition, Hygiene, and Healthcare Activation');

  const firstId = agreement.certificateId;
  await ensureTrainingCertificateId(agreement);
  assert.equal(agreement.certificateId, firstId);
});

test('markContactTyloCertifiedFromAgreement mints certificate id from CRT number', async () => {
  clearPersistenceCache();
  await saveCollection('counters', [], { allowDestructiveSync: true });
  await saveCollection('contacts', [
    {
      _id: 'c-proof-1',
      name: 'Sapna Nova',
      contactCategory: 'Healthcare Worker',
      tyloCertified: false,
      isDeleted: false,
    },
  ], { allowDestructiveSync: true });

  const agreement = {
    _id: 'agr-proof-1',
    type: 'TYLO_TRAINING_CERTIFICATE',
    agreementNumber: 'CRT-000007',
    title: 'Basic Nutrition',
    contactId: 'c-proof-1',
    status: 'COMPLETED',
    completedAt: '2026-12-03T10:00:00.000Z',
    partyName: 'Sapna Nova',
    async save() {
      return this;
    },
  };

  const certified = await markContactTyloCertifiedFromAgreement(agreement);
  assert.equal(certified.tyloCertified, true);
  assert.equal(agreement.certificateId, 'CRT-000007');
});

test('verifyTrainingCertificate requires matching CRT id and recipient name', async () => {
  clearPersistenceCache();
  await saveCollection('agreements', [
    {
      _id: 'agr-v-1',
      type: 'TYLO_TRAINING_CERTIFICATE',
      status: 'COMPLETED',
      partyName: 'Sapna Nova',
      title: 'Basic Nutrition',
      agreementNumber: 'CRT-000487',
      certificateId: 'CRT-000487',
      certificateIssuedAt: '2026-12-03T10:00:00.000Z',
      certificateProgram: 'Basic Nutrition, Hygiene, and Healthcare Activation',
      completedAt: '2026-12-03T10:00:00.000Z',
      isDeleted: false,
    },
    {
      _id: 'agr-v-term',
      type: 'TYLO_TRAINING_CERTIFICATE',
      status: 'TERMINATED',
      partyName: 'Old Trainee',
      agreementNumber: 'CRT-000001',
      certificateId: 'CRT-000001',
      isDeleted: false,
    },
  ], { allowDestructiveSync: true });

  const ok = await verifyTrainingCertificate({
    certificateId: 'crt-000487',
    recipientName: '  Sapna   Nova ',
  });
  assert.equal(ok.outcome, 'verified');
  assert.equal(ok.certificateId, 'CRT-000487');
  assert.equal(ok.recipientName, 'Sapna Nova');
  assert.equal(ok.program, 'Basic Nutrition, Hygiene, and Healthcare Activation');
  assert.equal(ok.issuedAt, '03-12-2026');
  assert.equal(ok.documentType, 'Training Certificate');

  const wrongName = await verifyTrainingCertificate({
    certificateId: 'CRT-000487',
    recipientName: 'Someone Else',
  });
  assert.deepEqual(wrongName, { outcome: 'unable_to_verify' });

  const unknown = await verifyTrainingCertificate({
    certificateId: 'CRT-009999',
    recipientName: 'Sapna Nova',
  });
  assert.deepEqual(unknown, { outcome: 'unable_to_verify' });

  const terminated = await verifyTrainingCertificate({
    certificateId: 'CRT-000001',
    recipientName: 'Old Trainee',
  });
  assert.deepEqual(terminated, { outcome: 'unable_to_verify' });

  const badFormat = await verifyTrainingCertificate({
    certificateId: 'AGR-000001',
    recipientName: 'Sapna Nova',
  });
  assert.deepEqual(badFormat, { outcome: 'unable_to_verify' });

  const legacyTcTrain = await verifyTrainingCertificate({
    certificateId: 'TC-TRAIN-2026-00487',
    recipientName: 'Sapna Nova',
  });
  assert.deepEqual(legacyTcTrain, { outcome: 'unable_to_verify' });

  const withHashPrefix = await verifyTrainingCertificate({
    certificateId: '# CRT-000487',
    recipientName: 'Sapna Nova',
  });
  assert.equal(withHashPrefix.outcome, 'verified');
});

test('verify accepts printed first name when partyName is longer', async () => {
  clearPersistenceCache();
  await saveCollection('agreements', [
    {
      _id: 'agr-v-ravi',
      type: 'TYLO_TRAINING_CERTIFICATE',
      status: 'ACTIVE',
      partyName: 'Ravi Technician',
      title: 'Apple',
      agreementNumber: 'CRT-000002',
      certificateId: 'CRT-000002',
      certificateIssuedAt: '2026-12-09T02:08:40.159Z',
      certificateProgram: 'Apple',
      bodyHtml:
        'CERTIFICATE\nTHIS CERTIFIES THAT\nRavi\n\nThis is to certify that the recipient has successfully completed',
      signers: [{ role: 'RECEIVER', name: 'Ravi Technician' }],
      isDeleted: false,
    },
  ], { allowDestructiveSync: true });

  const byPrinted = await verifyTrainingCertificate({
    certificateId: 'CRT-000002',
    recipientName: 'Ravi',
  });
  assert.equal(byPrinted.outcome, 'verified');
  assert.equal(byPrinted.certificateId, 'CRT-000002');
  assert.equal(byPrinted.recipientName, 'Ravi Technician');

  const byFull = await verifyTrainingCertificate({
    certificateId: '#CRT-000002',
    recipientName: 'Ravi Technician',
  });
  assert.equal(byFull.outcome, 'verified');
});

test('normalizeCertificateId strips hash and extracts CRT token', () => {
  assert.equal(normalizeCertificateId('# CRT-000002'), 'CRT-000002');
  assert.equal(normalizeCertificateId('Certificate ID: CRT-000010'), 'CRT-000010');
});

test('normalizeRecipientName collapses whitespace', () => {
  assert.equal(normalizeRecipientName('  Sapna   Nova '), 'sapna nova');
});

test('recipientNameMatchesProof accepts printed and directory names', () => {
  const agreement = {
    partyName: 'Ravi Technician',
    bodyHtml: 'THIS CERTIFIES THAT\nRavi\n\nRest',
    signers: [{ role: 'RECEIVER', name: 'Ravi Technician' }],
  };
  assert.equal(recipientNameMatchesProof('Ravi', agreement), true);
  assert.equal(recipientNameMatchesProof('Ravi Technician', agreement), true);
  assert.equal(recipientNameMatchesProof('Someone Else', agreement), false);
});

test('ensureTrainingCertificateId replaces legacy TC-TRAIN ids with CRT', async () => {
  const agreement = {
    type: 'TYLO_TRAINING_CERTIFICATE',
    agreementNumber: 'CRT-000001',
    certificateId: 'TC-TRAIN-2026-00001',
    title: 'Basic Nutrition',
    async save() {
      return this;
    },
  };
  await ensureTrainingCertificateId(agreement);
  assert.equal(agreement.certificateId, 'CRT-000001');
});

void Agreement;
