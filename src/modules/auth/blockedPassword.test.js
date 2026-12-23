/** The old shared starting password for staff must not open, or take over, any account. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import bcrypt from 'bcryptjs';
import { clearPersistenceCache, configurePersistence } from '../../store/persistence.js';
import { AuditLog } from '../audit/audit.model.js';
import { setEmailTransportFactoryForTests } from '../emailCenter/emailCenter.service.js';
import { User } from '../users/user.model.js';
import * as auth from './auth.service.js';
import { setRetiredHashForTests } from './blockedPassword.js';

const RETIRED = 'stand-in-shared-password';
const RETIRED_HASH = bcrypt.hashSync(RETIRED, 4);
const OWN = 'my-own-password-456';
const email = 'asha@example.com';
let outbox;

test.beforeEach(() => {
  configurePersistence({
    backend: 'file',
    dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-blocked-password-')),
  });
  clearPersistenceCache();
  Object.assign(process.env, {
    EMAIL_SMTP_HOST: 'smtp.example.com',
    EMAIL_SMTP_PORT: '587',
    EMAIL_SMTP_USER: 'noreply@example.com',
    SMTP_PASS: 'secret',
    EMAIL_SMTP_FROM_EMAIL: 'noreply@example.com',
  });
  outbox = [];
  setEmailTransportFactoryForTests(() => ({
    sendMail: async (mail) => { outbox.push(mail); return { messageId: 'm1' }; },
  }));
  setRetiredHashForTests(RETIRED_HASH);
});

test.after(() => {
  setEmailTransportFactoryForTests(null);
  setRetiredHashForTests(null);
});

const addUser = (extra = {}) => User.create({
  email, username: 'asha', fullName: 'Asha', isActive: true, tokenVersion: 0, failedLoginAttempts: 0, roleIds: [],
  // Its own hash, as when the server hashed the shared password for each import.
  passwordHash: bcrypt.hashSync(RETIRED, 4),
  ...extra,
});
async function resetLink() {
  for (let i = 0; i < 60 && !outbox.length; i += 1) await new Promise((r) => { setTimeout(r, 50); });
  return /#reset=([\w.-]+)/.exec(outbox[0].text)[1];
}

test('the owner is emailed a link instead of being signed in, and the link sets their own password', async () => {
  await addUser();
  await assert.rejects(auth.login({ email, password: RETIRED }), { status: 403, code: 'STARTING_PASSWORD_BLOCKED' });
  const token = await resetLink();
  assert.equal(outbox[0].to, email);
  const refused = await AuditLog.find({ action: 'USER.LOGIN_FAILURE' });
  assert.match(refused[0].message, /starting password refused/);

  await assert.rejects(auth.resetPasswordWithLink({ token, newPassword: RETIRED }), { code: 'VALIDATION_ERROR' });
  await auth.resetPasswordWithLink({ token, newPassword: OWN });
  assert.ok((await auth.login({ email, password: OWN })).accessToken);
});

test('knowing the shared password is not enough to set a new one', async () => {
  const user = await addUser();
  const before = user.passwordHash;
  const blocked = { code: 'STARTING_PASSWORD_BLOCKED' };
  await assert.rejects(auth.resetPasswordWithCurrent({ email, currentPassword: RETIRED, newPassword: OWN }), blocked);
  await assert.rejects(auth.changePassword({ user, currentPassword: RETIRED, newPassword: OWN }), blocked);
  assert.equal((await User.findById(user._id)).passwordHash, before);
});

test('nobody can go back to it, and a wrong password gets the usual answer', async () => {
  const user = await addUser({ passwordHash: bcrypt.hashSync(OWN, 4) });
  await assert.rejects(auth.login({ email, password: RETIRED }), { status: 401, code: 'INVALID_CREDENTIALS' });
  await assert.rejects(auth.changePassword({ user, currentPassword: OWN, newPassword: RETIRED }), { code: 'VALIDATION_ERROR' });
  assert.ok((await auth.login({ email, password: OWN })).accessToken);
});

test('an account without a mailbox is sent to the administrator', async () => {
  await addUser({ email: 'asha@tylo.local' });
  await assert.rejects(auth.login({ email: 'asha@tylo.local', password: RETIRED }), /ask your administrator to set/);
  assert.equal(outbox.length, 0);
});

test('someone already signed in on an imported account is signed out', async () => {
  const user = await addUser({ passwordHash: bcrypt.hashSync(OWN, 4) });
  const { refreshToken } = await auth.login({ email, password: OWN });
  assert.ok((await auth.refresh({ refreshToken })).accessToken);
  const row = await User.findById(user._id);
  row.passwordHash = RETIRED_HASH;
  await row.save();
  await assert.rejects(auth.refresh({ refreshToken }), { status: 401 });
});
