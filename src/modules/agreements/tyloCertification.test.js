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
import { Contact } from '../contacts/contact.model.js';
import { markContactTyloCertifiedFromAgreement } from './tyloCertification.js';

let tempDir = '';

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-cert-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
});

test.after(() => {
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test('markContactTyloCertifiedFromAgreement sets Contact TYLO Certified for training certificates', async () => {
  clearPersistenceCache();
  await saveCollection('contacts', [
    {
      _id: 'c-hcw-1',
      name: 'Anita Desai',
      contactCategory: 'Healthcare Worker',
      resourceType: 'Individual',
      contact: '9111000002',
      tyloCertified: false,
      isDeleted: false,
    },
  ], { allowDestructiveSync: true });

  const ignored = await markContactTyloCertifiedFromAgreement({
    _id: 'agr-lease',
    type: 'LEASE',
    contactId: 'c-hcw-1',
    status: 'COMPLETED',
  });
  assert.equal(ignored, null);

  const certified = await markContactTyloCertifiedFromAgreement({
    _id: 'agr-tylo-1',
    type: 'TYLO_TRAINING_CERTIFICATE',
    contactId: 'c-hcw-1',
    status: 'COMPLETED',
    completedAt: '2026-12-07T10:00:00.000Z',
  });

  assert.equal(certified.tyloCertified, true);
  assert.equal(certified.tyloCertificateAgreementId, 'agr-tylo-1');
  assert.equal(certified.tyloCertifiedAt, '2026-12-07T10:00:00.000Z');

  const reloaded = await Contact.findOne({ _id: 'c-hcw-1', isDeleted: false });
  assert.equal(reloaded.tyloCertified, true);
  assert.equal(reloaded.tyloCertificateAgreementId, 'agr-tylo-1');
});
