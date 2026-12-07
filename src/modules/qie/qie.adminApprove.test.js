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
import { QieVerification } from './qieVerification.model.js';
import { Contact } from '../contacts/contact.model.js';
import { applyQieHrDecision } from './qie.service.js';
import { isQieAdminActor } from './qie.routes.js';
import { QIE_INDICATORS, QIE_STATUSES, deriveQieIndicator } from './qieStatus.js';

let tempDir = '';

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qie-admin-approve-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
});

test.after(() => {
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test('isQieAdminActor recognizes wildcard Admin, Admin/Super Admin systemRole, and Admin role name', () => {
  assert.equal(isQieAdminActor({}, new Set(['*'])), true);
  assert.equal(isQieAdminActor({ systemRole: 'Admin' }, new Set(['agreements:read'])), true);
  assert.equal(isQieAdminActor({ systemRole: 'Super Admin' }, new Set(['agreements:read'])), true);
  assert.equal(isQieAdminActor({ roleIds: [{ name: 'Admin' }] }, new Set(['agreements:read'])), true);
  assert.equal(isQieAdminActor({ systemRole: 'User', roleIds: [{ name: 'Editor' }] }, new Set(['agreements:write'])), false);
});

test('Admin can approve a Review Required QIE verification even when credentialVerification.passed is false', async () => {
  clearPersistenceCache();
  await saveCollection('contacts', [
    {
      _id: 'c-qie-1',
      name: 'Dr Test',
      contactCategory: 'Healthcare Worker',
      resourceType: 'Individual',
      contact: '9876543210',
      educationalQualificationUrl: '/uploads/contacts/cert.pdf',
      educationalQie: { verificationId: 'q-rev-1', indicator: 'amber', status: 'hr_review' },
      isDeleted: false,
    },
  ], { allowDestructiveSync: true });
  await saveCollection('qie_verifications', [
    {
      _id: 'q-rev-1',
      hcwId: 'c-qie-1',
      contactId: 'c-qie-1',
      employeeId: '',
      docType: 'educational_qualification',
      storedPath: '/uploads/contacts/cert.pdf',
      status: QIE_STATUSES.HR_REVIEW,
      indicator: QIE_INDICATORS.AMBER,
      credentialVerification: { passed: false },
      risk: { assessmentOutcome: 'review_required', score: 45, level: 'medium' },
      hrDecision: {},
      history: [],
      isDeleted: false,
    },
  ], { allowDestructiveSync: true });

  // Non-Admin is still blocked when credentialVerification.passed is false.
  await assert.rejects(
    () => applyQieHrDecision(
      'q-rev-1',
      { action: 'approve', notes: 'non-admin try' },
      { actorId: 'u-editor', actorEmail: 'editor@tylo.local', isAdmin: false },
    ),
    (err) => err?.code === 'QIE_CREDENTIAL_REQUIRED' && err?.status === 400,
  );

  // Admin can approve a Review Required document and turns indicator green.
  const updated = await applyQieHrDecision(
    'q-rev-1',
    { action: 'approve', notes: 'Verified manually by Admin' },
    { actorId: 'u-admin', actorEmail: 'admin@tylo.local', isAdmin: true },
  );

  assert.equal(updated.status, QIE_STATUSES.VERIFIED);
  assert.equal(updated.indicator, QIE_INDICATORS.GREEN);
  assert.equal(updated.hrDecision.action, 'approve');
  assert.equal(updated.hrDecision.adminOverride, true);
  assert.equal(deriveQieIndicator(updated), QIE_INDICATORS.GREEN);

  const contact = await Contact.findOne({ _id: 'c-qie-1', isDeleted: false });
  assert.equal(contact.educationalQie.indicator, QIE_INDICATORS.GREEN);
  assert.equal(contact.educationalQie.status, QIE_STATUSES.VERIFIED);
});

test('Admin override does not bypass High Risk when credentialVerification.passed is false', async () => {
  clearPersistenceCache();
  await saveCollection('qie_verifications', [
    {
      _id: 'q-high-1',
      hcwId: 'c-qie-2',
      contactId: 'c-qie-2',
      employeeId: '',
      docType: 'educational_qualification',
      storedPath: '/uploads/contacts/bad.pdf',
      status: QIE_STATUSES.DISCREPANCY,
      indicator: QIE_INDICATORS.RED,
      credentialVerification: { passed: false },
      risk: { assessmentOutcome: 'high_risk', score: 85, level: 'high' },
      hrDecision: {},
      history: [],
      isDeleted: false,
    },
  ], { allowDestructiveSync: true });

  await assert.rejects(
    () => applyQieHrDecision(
      'q-high-1',
      { action: 'approve', notes: 'try high risk' },
      { actorId: 'u-admin', actorEmail: 'admin@tylo.local', isAdmin: true },
    ),
    (err) => err?.code === 'QIE_CREDENTIAL_REQUIRED' && err?.status === 400,
  );

  const still = await QieVerification.findOne({ _id: 'q-high-1', isDeleted: false });
  assert.equal(still.status, QIE_STATUSES.DISCREPANCY);
});
