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
import { triggerEducationalQieAfterUpload, applyQieHrDecision } from './qie.service.js';
import { QieVerification } from './qieVerification.model.js';
import { QIE_INDICATORS, QIE_STATUSES } from './qieStatus.js';

let tempDir = '';
let uploadsDir = '';

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qie-reuse-'));
  uploadsDir = path.join(tempDir, 'uploads', 'contacts');
  fs.mkdirSync(uploadsDir, { recursive: true });
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
});

test.after(() => {
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test('identical contentHash reuses machine analysis and still requires fresh HR', async () => {
  clearPersistenceCache();
  const fileName = 'edu-cert.pdf';
  const relativeKey = `contacts/${fileName}`;
  const abs = path.join(uploadsDir, fileName);
  fs.writeFileSync(abs, '%PDF-1.4\nidentical-bytes-for-qie-reuse-test\n%%EOF\n');

  // Point absoluteUploadPath resolution: StoredFile contentHash preferred.
  const contentHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  await saveCollection('contacts', [
    {
      _id: 'c-reuse-1',
      name: 'Dr Reuse',
      contactCategory: 'Healthcare Worker',
      resourceType: 'Individual',
      contact: '9000000001',
      educationalQualificationUrl: `/uploads/${relativeKey}`,
      educationalQie: {},
      isDeleted: false,
    },
  ], { allowDestructiveSync: true });

  await saveCollection('stored_files', [
    {
      _id: 'sf-reuse-1',
      objectKey: relativeKey,
      contentHash,
      isDeleted: false,
    },
  ], { allowDestructiveSync: true });

  await saveCollection('documents', [], { allowDestructiveSync: true });
  await saveCollection('qie_verifications', [
    {
      _id: 'q-prior-1',
      hcwId: 'c-reuse-1',
      contactId: 'c-reuse-1',
      employeeId: '',
      docType: 'educational_qualification',
      storedPath: `/uploads/${relativeKey}`,
      objectKey: relativeKey,
      contentHash,
      status: QIE_STATUSES.VERIFIED,
      indicator: QIE_INDICATORS.GREEN,
      extracted: { holderName: 'Dr Reuse', institution: 'AIIMS', qualification: 'MBBS' },
      ocr: { engine: 'tylo-qie-pdf-text-v3', accuracyScore: 0.9 },
      forensic: {
        findings: [{ code: 'DEEP_FORENSICS_SKIPPED', severity: 'low' }],
        authenticityScore: 92,
        previewRegions: [],
        cleanScan: true,
      },
      credentialVerification: { passed: true, cleanScanInsufficient: true },
      risk: { score: 18, assessmentOutcome: 'low_risk', level: 'low' },
      forensicMode: 'light',
      hrDecision: { action: 'approve', at: '2026-01-01T00:00:00.000Z' },
      history: [{ action: 'QIE.HR_APPROVE' }],
      isDeleted: false,
      updatedAt: '2026-06-01T00:00:00.000Z',
    },
  ], { allowDestructiveSync: true });

  const created = await triggerEducationalQieAfterUpload({
    contactId: 'c-reuse-1',
    docType: 'educational_qualification',
    storedPath: `/uploads/${relativeKey}`,
    objectKey: relativeKey,
    originalName: fileName,
    contentType: 'application/pdf',
    actorId: 'u-1',
    actorEmail: 'hr@tylo.local',
  });

  assert.ok(created);
  assert.equal(created.analysisReused, true);
  assert.equal(created.contentHash, contentHash);
  assert.equal(created.credentialVerification?.passed, true);
  assert.equal(created.extracted?.holderName, 'Dr Reuse');
  assert.equal(created.status, QIE_STATUSES.HR_REVIEW);
  assert.deepEqual(created.hrDecision || {}, {});
  assert.equal(created.indicator, QIE_INDICATORS.AMBER);

  // Prior verified row preserved (not superseded).
  const prior = await QieVerification.findOne({ _id: 'q-prior-1', isDeleted: false });
  assert.equal(prior.status, QIE_STATUSES.VERIFIED);
  assert.equal(prior.hrDecision?.action, 'approve');

  // Approve still requires credential/admin rules — here credential passed so HR can approve.
  const approved = await applyQieHrDecision(
    created._id,
    { action: 'approve', notes: 'fresh decision on reused analysis' },
    { actorId: 'u-1', actorEmail: 'hr@tylo.local', isAdmin: false },
  );
  assert.equal(approved.status, QIE_STATUSES.VERIFIED);
  assert.equal(approved.indicator, QIE_INDICATORS.GREEN);
});

test('high_risk still blocks Admin override after reuse', async () => {
  clearPersistenceCache();
  const contentHash = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  await saveCollection('contacts', [
    {
      _id: 'c-reuse-2',
      name: 'Dr Risk',
      contactCategory: 'Healthcare Worker',
      resourceType: 'Individual',
      contact: '9000000002',
      educationalQualificationUrl: '/uploads/contacts/risk.pdf',
      isDeleted: false,
    },
  ], { allowDestructiveSync: true });
  await saveCollection('stored_files', [
    { _id: 'sf-2', objectKey: 'contacts/risk.pdf', contentHash, isDeleted: false },
  ], { allowDestructiveSync: true });
  await saveCollection('documents', [], { allowDestructiveSync: true });
  await saveCollection('qie_verifications', [
    {
      _id: 'q-prior-risk',
      hcwId: 'c-reuse-2',
      contactId: 'c-reuse-2',
      employeeId: '',
      docType: 'educational_qualification',
      storedPath: '/uploads/contacts/risk.pdf',
      objectKey: 'contacts/risk.pdf',
      contentHash,
      status: QIE_STATUSES.HR_REVIEW,
      indicator: QIE_INDICATORS.AMBER,
      extracted: { holderName: 'Someone Else' },
      ocr: { engine: 'x', accuracyScore: 0.2 },
      forensic: { findings: [{ code: 'FILE_TOO_SMALL', severity: 'high' }], authenticityScore: 10 },
      credentialVerification: { passed: false },
      risk: { score: 90, assessmentOutcome: 'high_risk', level: 'high' },
      forensicMode: 'deep',
      hrDecision: {},
      history: [],
      isDeleted: false,
      updatedAt: '2026-06-02T00:00:00.000Z',
    },
  ], { allowDestructiveSync: true });

  const created = await triggerEducationalQieAfterUpload({
    contactId: 'c-reuse-2',
    docType: 'educational_qualification',
    storedPath: '/uploads/contacts/risk.pdf',
    objectKey: 'contacts/risk.pdf',
    originalName: 'risk.pdf',
    actorId: 'admin-1',
    actorEmail: 'admin@tylo.local',
  });

  assert.equal(created.analysisReused, true);
  assert.equal(created.risk?.assessmentOutcome, 'high_risk');
  assert.equal(created.credentialVerification?.passed, false);

  await assert.rejects(
    () => applyQieHrDecision(
      created._id,
      { action: 'approve', notes: 'should fail' },
      { actorId: 'admin-1', actorEmail: 'admin@tylo.local', isAdmin: true },
    ),
    (err) => err?.code === 'QIE_CREDENTIAL_REQUIRED' && err?.status === 400,
  );
});
