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
  istCalendarYear,
  normalizeRecipientName,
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

test('certificate id format uses IST year and five digits', async () => {
  clearPersistenceCache();
  await saveCollection('counters', [], { allowDestructiveSync: true });
  await saveCollection('agreements', [], { allowDestructiveSync: true });

  const year = istCalendarYear(new Date('2026-12-08T10:00:00.000Z'));
  const agreement = {
    _id: 'agr-mint-1',
    type: 'TYLO_TRAINING_CERTIFICATE',
    title: 'Basic Nutrition, Hygiene, and Healthcare Activation',
    completedAt: '2026-12-08T10:00:00.000Z',
    async save() {
      return this;
    },
  };

  await ensureTrainingCertificateId(agreement);
  assert.match(agreement.certificateId, CERTIFICATE_ID_RE);
  assert.equal(agreement.certificateId.startsWith(`TC-TRAIN-${year}-`), true);
  assert.equal(agreement.certificateProgram, 'Basic Nutrition, Hygiene, and Healthcare Activation');

  const firstId = agreement.certificateId;
  await ensureTrainingCertificateId(agreement);
  assert.equal(agreement.certificateId, firstId);
});

test('markContactTyloCertifiedFromAgreement mints certificate id', async () => {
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
  assert.match(agreement.certificateId, CERTIFICATE_ID_RE);
});

test('verifyTrainingCertificate requires matching id and recipient name', async () => {
  clearPersistenceCache();
  await saveCollection('agreements', [
    {
      _id: 'agr-v-1',
      type: 'TYLO_TRAINING_CERTIFICATE',
      status: 'COMPLETED',
      partyName: 'Sapna Nova',
      title: 'Basic Nutrition',
      certificateId: 'TC-TRAIN-2026-00487',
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
      certificateId: 'TC-TRAIN-2026-00001',
      isDeleted: false,
    },
  ], { allowDestructiveSync: true });

  const ok = await verifyTrainingCertificate({
    certificateId: 'tc-train-2026-00487',
    recipientName: '  Sapna   Nova ',
  });
  assert.equal(ok.outcome, 'verified');
  assert.equal(ok.certificateId, 'TC-TRAIN-2026-00487');
  assert.equal(ok.recipientName, 'Sapna Nova');
  assert.equal(ok.program, 'Basic Nutrition, Hygiene, and Healthcare Activation');
  assert.equal(ok.issuedAt, '03-12-2026');
  assert.equal(ok.documentType, 'TYLO Training Certificate');

  const wrongName = await verifyTrainingCertificate({
    certificateId: 'TC-TRAIN-2026-00487',
    recipientName: 'Someone Else',
  });
  assert.deepEqual(wrongName, { outcome: 'unable_to_verify' });

  const unknown = await verifyTrainingCertificate({
    certificateId: 'TC-TRAIN-2026-99999',
    recipientName: 'Sapna Nova',
  });
  assert.deepEqual(unknown, { outcome: 'unable_to_verify' });

  const terminated = await verifyTrainingCertificate({
    certificateId: 'TC-TRAIN-2026-00001',
    recipientName: 'Old Trainee',
  });
  assert.deepEqual(terminated, { outcome: 'unable_to_verify' });

  const badFormat = await verifyTrainingCertificate({
    certificateId: 'AGR-000001',
    recipientName: 'Sapna Nova',
  });
  assert.deepEqual(badFormat, { outcome: 'unable_to_verify' });
});

test('normalizeRecipientName collapses whitespace', () => {
  assert.equal(normalizeRecipientName('  Sapna   Nova '), 'sapna nova');
});

// Touch Agreement import so model stays loaded for findOne in file backend.
void Agreement;
