import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import { clearPersistenceCache, configurePersistence } from '../../store/persistence.js';
import { Asset } from '../assets/asset.model.js';
import { Contact } from '../contacts/contact.model.js';
import { DeletionHistory } from '../deletion/deletionHistory.model.js';
import { Notification } from '../notifications/notification.model.js';
import { User } from '../users/user.model.js';
import verificationRoutes from './verification.routes.js';
import { VerificationActivity, VerificationInvite, VerificationRecord } from './verification.model.js';
import { completeVerificationRound } from './verification.service.js';

test.beforeEach(() => {
  configurePersistence({ backend: 'file', dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-verify-')) });
  clearPersistenceCache();
});

async function setup(t) {
  const addUser = (email, extra) => User.create({ email, username: email, fullName: email, passwordHash: 'x', ...extra });
  const admin = await addUser('boss@example.com', { systemRole: 'Super Admin' });
  const staff = await addUser('staff@example.com', { systemRole: 'User', grantedPermissions: ['verifications:read', 'verifications:write'] });
  const contact = await Contact.create({ name: 'Holder', email: 'h@example.com' });
  const asset = await Asset.create({ assetTag: 'A1', serialNumber: 'S1', status: 'Assigned', contactId: contact._id, productType: 'Medical Device', agreementStatus: 'Agreement Signed' });
  const record = await VerificationRecord.create({ campaignId: 'c1', periodKey: '2026-12', assetId: asset._id, status: 'IN_PROGRESS' });

  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/v', verificationRoutes);
  app.use(errorHandler);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => server.close());
  const as = (user) => async (method, url, body) => {
    const token = jwt.sign({ sub: String(user._id), tv: user.tokenVersion }, env.jwtAccessSecret);
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const verify = async (roundNum) => {
    await new Promise((done) => { setTimeout(done, 5); });
    await completeVerificationRound({
      record: await VerificationRecord.findById(record._id),
      roundNum,
      payload: { photos: [{ kind: 'FULL_DEVICE', filename: 'f.png' }, { kind: 'SERIAL_VISIBLE', filename: 's.png' }], latitude: 19, longitude: 72, custodianName: 'Asha', zone: 'West' },
      actor: staff,
    });
  };
  return { admin: as(admin), staff: as(staff), record: () => VerificationRecord.findById(record._id), asset: () => Asset.findById(asset._id), url: `/records/${record._id}`, id: record._id, verify };
}

test('Edit corrects details and condition but never the evidence', async (t) => {
  const s = await setup(t);
  assert.equal((await s.staff('PATCH', s.url, { zone: 'East' })).body.error.code, 'NOT_VERIFIED');
  await s.verify(1);
  const was = (await s.record()).round1;

  const res = await s.staff('PATCH', s.url, { zone: 'East', status: 'COMPLETED', round1: { physical: 'FAIL', verifiedOn: '2020-01-01', photos: [], gps: {} } });
  assert.equal(res.status, 200);
  const now = await s.record();
  assert.equal(now.zone, 'East');
  assert.equal(now.custodianName, 'Asha');
  assert.equal(now.status, 'IN_PROGRESS');
  assert.deepEqual({ ...now.round1 }, { ...was, physical: 'FAIL' });
  assert.equal((await VerificationActivity.find({ action: 'EDITED' })).length, 1);

  assert.equal((await s.staff('PATCH', s.url, { custodianName: '' })).status, 200);
  assert.equal((await s.record()).custodianName, '', 'a field can be emptied');
  assert.equal((await s.staff('PATCH', s.url, { round1: { physical: 'MAYBE' } })).status, 400);
  assert.equal((await s.staff('PATCH', s.url, { round2: { physical: 'PASS' } })).status, 400);
  await s.staff('PATCH', s.url, { zone: 'East' });
  assert.equal((await VerificationActivity.find({ action: 'EDITED' })).length, 2, 'no change, no entry');
});

test('Delete: Super Admin only, with a remark; the latest round goes first', async (t) => {
  const s = await setup(t);
  await s.verify(1);
  await s.verify(2);
  const first = (await s.record()).round1.verifiedOn;
  assert.equal((await s.staff('POST', `${s.url}/delete`, { deletionReason: 'wrong device' })).status, 403);
  assert.equal((await s.admin('POST', `${s.url}/delete`, {})).body.error.code, 'DELETION_REASON_REQUIRED');

  assert.deepEqual((await s.admin('POST', `${s.url}/delete`, { deletionReason: 'wrong device' })).body.data.removed, [2]);
  const now = await s.record();
  assert.equal(now.isDeleted, false);
  assert.equal(now.status, 'IN_PROGRESS');
  assert.equal(now.round1.verifiedOn, first);
  assert.equal(now.round2.verifiedOn, undefined);
  assert.equal(now.custodianName, 'Asha');
  const asset = await s.asset();
  assert.equal(asset.lastVerifiedAt, first);
  assert.ok((await DeletionHistory.find({}))[0].beforeSnapshot.round2.verifiedOn);
  await s.verify(2);
  assert.equal((await s.record()).status, 'COMPLETED');
});

test('Delete everything: the month starts again and open links stop working', async (t) => {
  const s = await setup(t);
  await s.verify(1);
  await VerificationInvite.create({ recordId: s.id, round: 2, status: 'PENDING', accessToken: 'x', shortCode: 'y' });
  assert.equal((await s.admin('POST', `${s.url}/delete`, { deletionReason: 'wrong device', scope: 'all' })).status, 200);
  const now = await s.record();
  assert.equal(now.round1.verifiedOn, undefined);
  assert.equal(now.zone, '');
  const asset = await s.asset();
  assert.equal(asset.lastVerifiedAt, null);
  assert.equal(asset.isDeleted, false);
  assert.equal((await VerificationInvite.find({}))[0].status, 'CANCELLED');
  assert.equal((await VerificationActivity.find({ action: 'MANUAL_VERIFY' }))[0].voided, true);
  assert.equal((await s.admin('POST', `${s.url}/delete`, { deletionReason: 'wrong device' })).body.error.code, 'NOT_VERIFIED');
});

test('a "Callback later" call is saved with its reminder', async (t) => {
  const s = await setup(t);
  const res = await s.staff('POST', `${s.url}/call-attempt`, { round: 1, outcome: 'CALLBACK_LATER', callbackAt: new Date(Date.now() + 3600e3).toISOString() });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await Notification.find({ type: 'VERIFICATION_CALLBACK' })).length, 1);
  assert.equal((await VerificationActivity.find({ action: 'CALL_ATTEMPT' })).length, 1);
});
