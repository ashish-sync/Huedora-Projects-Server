import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { clearPersistenceCache, configurePersistence } from '../../store/persistence.js';
import { Asset } from '../assets/asset.model.js';
import { Contact } from '../contacts/contact.model.js';
import { User } from '../users/user.model.js';
import { VerificationRecord } from './verification.model.js';
import { completeVerificationRound } from './verification.service.js';

test.beforeEach(() => {
  configurePersistence({ backend: 'file', dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-verify-status-')) });
  clearPersistenceCache();
});

test('a passed verification round leaves the device Verified, with its last-verified date', async () => {
  const staff = await User.create({ email: 's@example.com', username: 's@example.com', fullName: 'S', passwordHash: 'x' });
  const contact = await Contact.create({ name: 'Holder', email: 'h@example.com' });
  const asset = await Asset.create({ assetTag: 'A1', serialNumber: 'S1', status: 'Assigned', contactId: contact._id, productType: 'Medical Device' });
  const record = await VerificationRecord.create({ campaignId: 'c1', periodKey: '2026-12', assetId: asset._id, status: 'IN_PROGRESS' });

  await completeVerificationRound({
    record: await VerificationRecord.findById(record._id),
    roundNum: 1,
    payload: { photos: [{ kind: 'FULL_DEVICE', filename: 'f.png' }, { kind: 'SERIAL_VISIBLE', filename: 's.png' }], latitude: 19, longitude: 72 },
    actor: staff,
  });

  clearPersistenceCache();
  const after = await Asset.findById(asset._id);
  assert.equal(after.status, 'Verified');
  assert.equal(after.lastVerifiedPeriod, '2026-12');
  assert.ok(after.lastVerifiedAt);
});
