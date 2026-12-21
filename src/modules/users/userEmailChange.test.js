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
import { resolveCampClientScope } from '../campOps/campOps.clientAccess.js';
import { CampOpsClientMaster } from '../campOps/campOps.model.js';
import { EmailDelivery } from '../emailCenter/emailCenter.model.js';
import { setEmailTransportFactoryForTests } from '../emailCenter/emailCenter.service.js';
import userRoutes from './user.routes.js';
import { User } from './user.model.js';
import { saveWithNewEmail } from './userEmailChange.js';

// A pretend mail account and sender: never the real one in .env, and the same result where there is no .env.
Object.assign(process.env, {
  SMTP_ENABLED: 'true', EMAIL_SMTP_HOST: 'smtp.example.com', EMAIL_SMTP_USER: 'updates@example.com', EMAIL_SMTP_FROM: 'updates@example.com', SMTP_PASS: 'test',
});
setEmailTransportFactoryForTests(() => ({ sendMail: async () => ({ messageId: 'test' }) }));

test.beforeEach(() => {
  configurePersistence({ backend: 'file', dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-email-change-')) });
  clearPersistenceCache();
});

const addUser = (email, extra = {}) =>
  User.create({ email, username: email, fullName: 'Priya', systemRole: 'User', grantedPermissions: ['camp_ops:read'], passwordHash: 'x', ...extra });
const addMaster = (programName, assignedUserEmails) =>
  CampOpsClientMaster.create({ clientId: 'c1', clientName: 'Acme', programName, campName: 'BMD', assignedUserEmails });

async function patchAs(t, actor) {
  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/users', userRoutes);
  app.use(errorHandler);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => server.close());
  const token = jwt.sign({ sub: String(actor._id), tv: actor.tokenVersion }, env.jwtAccessSecret);
  return async (user, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/users/${user._id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
}

test('a Super Admin changes an email; the person keeps their camps and both addresses are told', async (t) => {
  const admin = await addUser('boss@example.com', { systemRole: 'Super Admin' });
  const person = await addUser('old@example.com');
  const mine = await addMaster('Alpha', ['Old@example.com', 'mate@example.com']);
  await addMaster('Beta', ['mate@example.com']);
  const before = await resolveCampClientScope(await User.findById(person._id));
  assert.equal(before.length, 1);

  const patch = await patchAs(t, admin);
  const res = await patch(person, { email: ' New@Example.com ' });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.email, 'new@example.com');
  assert.deepEqual((await CampOpsClientMaster.findById(mine._id)).assignedUserEmails, ['new@example.com', 'mate@example.com']);
  assert.deepEqual(await resolveCampClientScope(await User.findById(person._id)), before);

  let notices = [];
  for (let i = 0; i < 40 && notices.length < 2; i += 1) {
    await new Promise((done) => { setTimeout(done, 50); });
    // Wait until sending has finished, or its last save lands in the next test's empty store.
    notices = (await EmailDelivery.find({ triggerCode: 'account-security' })).filter((row) => !['queued', 'sending'].includes(row.status));
  }
  const byAddress = Object.fromEntries(notices.map((row) => [row.to[0], row.text]));
  assert.deepEqual(Object.keys(byAddress).sort(), ['new@example.com', 'old@example.com']);
  assert.ok(!byAddress['old@example.com'].includes('new@example.com'));
});

test('a taken, invalid or empty email, the main administrator and a Team Leader are refused', async (t) => {
  const admin = await addUser('boss@example.com', { systemRole: 'Super Admin' });
  const leader = await addUser('lead@example.com', { systemRole: 'Admin', designation: 'Team Leader' });
  const person = await addUser('old@example.com', { reportingManagerId: String(leader._id) });
  const was = env.bootstrapAdminEmail;
  env.bootstrapAdminEmail = 'boss@example.com';
  t.after(() => { env.bootstrapAdminEmail = was; });

  const patch = await patchAs(t, admin);
  assert.ok((await patch(person, { email: 'lead@example.com' })).status >= 400);
  assert.equal((await patch(person, { email: 'nonsense' })).status, 400);
  assert.equal((await patch(person, { email: '' })).status, 400);
  assert.equal((await patch(admin, { email: 'other@example.com' })).body.error.code, 'EMAIL_LOCKED');
  assert.equal((await patch(admin, { email: 'boss@example.com', fullName: 'Boss' })).status, 200);
  assert.equal((await (await patchAs(t, leader))(person, { email: 'x@example.com' })).status, 403);
  assert.equal((await User.findById(person._id)).email, 'old@example.com');
  assert.equal(await EmailDelivery.countDocuments({}), 0);
});

test('if the person cannot be saved, their client assignments are put back', async () => {
  const master = await addMaster('Alpha', ['old@example.com', 'new@example.com']);
  const broken = { email: 'new@example.com', save: async () => { throw new Error('disk full'); } };
  await assert.rejects(saveWithNewEmail(broken, 'old@example.com'), /disk full/);
  assert.deepEqual((await CampOpsClientMaster.findById(master._id)).assignedUserEmails, ['old@example.com', 'new@example.com']);
});
