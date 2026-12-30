import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { User } from '../users/user.model.js';
import { Contact } from './contact.model.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { Asset } from '../assets/asset.model.js';
import { Agreement } from '../agreements/agreement.model.js';
import contactRoutes from './contact.routes.js';
import { campHasUnpaidPayout, campIsUpcoming, contactDeletionCheck } from './contactDeletionGuard.js';
import { enrichCampPayoutsWithPayee } from './campPayoutPayee.js';

let tempDir = '';
let adminToken = '';
let staffToken = '';
let server = null;
let base = '';

const FUTURE = '2099-01-15';
const PAST = '2020-01-15';

async function mkUser(email, systemRole) {
  const user = await User.create({
    email,
    username: email,
    fullName: email,
    passwordHash: 'x',
    isActive: true,
    tokenVersion: 0,
    roleIds: [],
    systemRole,
  });
  return jwt.sign({ sub: user._id.toString(), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
}

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-guard-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  adminToken = await mkUser(`sa-${Date.now()}@tylo.local`, 'Super Admin');
  staffToken = await mkUser(`staff-${Date.now()}@tylo.local`, '');
  const app = express();
  app.use(express.json());
  app.use('/api/v1/contacts', contactRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/v1/contacts`;
});

test.after(() => {
  server?.close();
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

async function call(method, url, { token = adminToken, body } = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

function hcw(extra = {}) {
  return Contact.create({
    name: 'Asha Worker',
    contactCategory: 'Healthcare Worker',
    contact: `98${String(Date.now()).slice(-8)}`,
    bankName: 'State Bank',
    accountNumber: '1234567890',
    ifscCode: 'SBIN0000001',
    panCardCopyUrl: '/uploads/kyc/pan.pdf',
    isDeleted: false,
    ...extra,
  });
}

test('payout and upcoming-camp rules', () => {
  assert.equal(campHasUnpaidPayout({ executionStatus: 'Camp Completed', financePaymentStatus: '' }), true);
  assert.equal(campHasUnpaidPayout({ executionStatus: 'Camp Completed', financePaymentStatus: 'paid' }), false);
  assert.equal(campHasUnpaidPayout({ executionStatus: 'Camp Scheduled', submittedToFinanceAt: '2026-01-01' }), true);
  assert.equal(campHasUnpaidPayout({ status: 'cancelled', executionStatus: 'Camp Completed' }), false);
  assert.equal(campHasUnpaidPayout({ status: 'cancelled', paymentSubmitStatus: 'payment_not_checked' }), false);
  assert.equal(campHasUnpaidPayout({ status: 'cancelled', paymentSubmitStatus: 'payment_not_checked', otherExpenses: 300 }), true);
  assert.equal(campHasUnpaidPayout({ status: 'rejected', submittedToFinanceAt: '2026-01-01' }), false);
  assert.equal(campIsUpcoming({ campDate: FUTURE }, '2026-12-18'), true);
  assert.equal(campIsUpcoming({ campDate: PAST }, '2026-12-18'), false);
  assert.equal(campIsUpcoming({ campDate: FUTURE, status: 'cancelled' }, '2026-12-18'), false);
});

test('unpaid payout and device in custody block the delete', async () => {
  const c = await hcw();
  const id = String(c._id);
  await CampOpsCamp.create({ campId: 'C-UNPAID', hcwContactId: id, campDate: PAST, executionStatus: 'Camp Completed', isDeleted: false });
  await Asset.create({ name: 'BP Monitor', serialNumber: 'BP-1', contactId: id, status: 'Assigned', isDeleted: false });

  const check = await call('GET', `/${id}/deletion-check`);
  assert.equal(check.status, 200);
  assert.deepEqual(check.body.data.blockers.map((b) => b.code).sort(), ['DEVICES_IN_CUSTODY', 'UNPAID_PAYOUTS']);
  assert.equal(check.body.data.canDelete, false);

  const del = await call('POST', `/${id}/delete`, { body: { deletionReason: 'Left the programme', confirmWarnings: true } });
  assert.equal(del.status, 409);
  assert.equal(del.body.error.code, 'CONTACT_DELETE_BLOCKED');
  assert.equal((await Contact.findOne({ _id: id })).isDeleted, false);
});

test('warnings need confirmation; then delete, list, restore', async () => {
  const c = await hcw({ name: 'Ravi Upcoming', email: 'ravi@example.test' });
  const id = String(c._id);
  await CampOpsCamp.create({ campId: 'C-FUTURE', hcwContactId: id, campDate: FUTURE, executionStatus: 'Camp Scheduled', isDeleted: false });
  await CampOpsCamp.create({ campId: 'C-PAID', hcwContactId: id, campDate: PAST, executionStatus: 'Camp Completed', financePaymentStatus: 'paid', isDeleted: false });
  await Agreement.create({ title: 'HCW Engagement', contactId: id, status: 'SENT', isDeleted: false });

  const check = await contactDeletionCheck(c);
  assert.deepEqual(check.blockers, []);
  assert.deepEqual(check.warnings.map((w) => w.code).sort(), ['OPEN_AGREEMENTS', 'UPCOMING_CAMPS']);

  const unconfirmed = await call('POST', `/${id}/delete`, { body: { deletionReason: 'Duplicate entry' } });
  assert.equal(unconfirmed.status, 409);
  assert.equal(unconfirmed.body.error.code, 'CONTACT_DELETE_CONFIRM_REQUIRED');

  const confirmed = await call('POST', `/${id}/delete`, { body: { deletionReason: 'Duplicate entry', confirmWarnings: true } });
  assert.equal(confirmed.status, 200);
  const stored = await Contact.findOne({ _id: id });
  assert.equal(stored.isDeleted, true);
  assert.equal(stored.panCardCopyUrl, '/uploads/kyc/pan.pdf', 'documents stay on the record');

  // Payouts still see bank details for the deleted worker.
  const [payout] = await enrichCampPayoutsWithPayee([{ hcwContactId: id, hcwName: 'Ravi Upcoming' }]);
  assert.equal(payout.accountNumber, '1234567890');
  assert.equal(payout.ifscCode, 'SBIN0000001');
  assert.equal(payout.payeeContactDeleted, true);

  const listed = await call('GET', '/deleted?q=ravi');
  assert.equal(listed.status, 200);
  const row = listed.body.data.find((r) => String(r._id) === id);
  assert.ok(row, 'deleted contact is listed');
  assert.equal(row.deletionReason, 'Duplicate entry');
  assert.equal(row.documentCount, 1);
  assert.match(row.deletedByEmail, /^sa-/);

  const restored = await call('POST', `/${id}/restore`, { body: {} });
  assert.equal(restored.status, 200);
  const back = await Contact.findOne({ _id: id });
  assert.equal(back.isDeleted, false);
  assert.ok(!back.deletionReason);
  assert.ok(!back.deletedAt);
  assert.equal(back.panCardCopyUrl, '/uploads/kyc/pan.pdf');
  assert.equal((await call('GET', '/deleted?q=ravi')).body.data.some((r) => String(r._id) === id), false);
});

test('restore is refused while an active duplicate exists', async () => {
  const phone = '9876500011';
  const old = await hcw({ name: 'Old Record', contact: phone });
  const del = await call('POST', `/${old._id}/delete`, { body: { deletionReason: 'Re-added by mistake' } });
  assert.equal(del.status, 200);
  await hcw({ name: 'New Record', contact: phone });

  const restored = await call('POST', `/${old._id}/restore`, { body: {} });
  assert.equal(restored.status, 409);
  assert.equal(restored.body.error.code, 'CONTACT_RESTORE_DUPLICATE');
  assert.equal((await Contact.findOne({ _id: old._id })).isDeleted, true);
});

test('safeguard views are Super Admin only', async () => {
  const c = await hcw({ name: 'Staff Check' });
  assert.equal((await call('GET', '/deleted', { token: staffToken })).status, 403);
  assert.equal((await call('GET', `/${c._id}/deletion-check`, { token: staffToken })).status, 403);
  assert.equal((await call('POST', `/${c._id}/restore`, { token: staffToken, body: {} })).status, 403);
});
