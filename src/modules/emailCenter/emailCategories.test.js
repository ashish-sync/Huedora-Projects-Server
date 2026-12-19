/** The five email categories: rule switches, password reset links, security notices and system alerts. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { clearPersistenceCache, configurePersistence } from '../../store/persistence.js';
import { errorHandler } from '../../middleware/error.js';
import { AuditLog } from '../audit/audit.model.js';
import authRoutes from '../auth/auth.routes.js';
import * as auth from '../auth/auth.service.js';
import { User } from '../users/user.model.js';
import { notifyAccountLocked, notifyPasswordChanged } from './accountEmails.js';
import { DEFAULT_EMAIL_TEMPLATES } from './emailCenter.defaults.js';
import { EmailCenterSettings, EmailDelivery, EmailTemplate } from './emailCenter.model.js';
import {
  composeDirectEmail,
  ensureEmailCenterDefaults,
  listEmailTemplates,
  listEmailTriggers,
  processEmailQueue,
  queueEmail,
  renderEmailTemplate,
  restoreEmailTemplate,
  setEmailTransportFactoryForTests,
  updateEmailTemplate,
  updateEmailTrigger,
} from './emailCenter.service.js';
import { recordServerError, resetSystemAlertsForTests, sendSystemAlert } from './systemAlerts.js';

const OLD = 'old-password-123';
const NEW = 'new-password-456';
let outbox;
let failSending;

test.beforeEach(() => {
  configurePersistence({
    backend: 'file',
    dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-email-categories-')),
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
  failSending = false;
  setEmailTransportFactoryForTests(() => ({
    sendMail: async (mail) => {
      if (failSending) throw new Error('mailbox unavailable');
      outbox.push(mail);
      return { messageId: `m${outbox.length}` };
    },
  }));
  resetSystemAlertsForTests();
});

test.after(() => setEmailTransportFactoryForTests(null));

const addUser = async (extra = {}) =>
  User.create({
    email: 'priya@example.com',
    username: 'priya',
    fullName: 'Priya <b>',
    passwordHash: await bcrypt.hash(OLD, 4),
    isActive: true,
    tokenVersion: 0,
    failedLoginAttempts: 0,
    roleIds: [],
    ...extra,
  });
const linkFrom = (mail) => /#reset=([\w.-]+)/.exec(mail.text)[1];
const askForLink = (email = 'priya@example.com') => auth.sendPasswordResetLink({ email });
const signIn = (password) => auth.login({ email: 'priya@example.com', password });
const turn = (code, emailEnabled) => updateEmailTrigger(code, { emailEnabled }, { _id: 'a1' });

test('Email Centre lists exactly the five categories, all on', async () => {
  const rules = await listEmailTriggers();
  assert.deepEqual([...new Set(rules.map((r) => r.module))], ['account', 'system', 'document', 'report', 'support']);
  assert.ok(rules.every((r) => r.emailEnabled));
});

test('a rule that is off stops its emails, and on starts them again', async () => {
  const send = () => queueEmail({ triggerCode: 'support-request-ack', to: 'a@example.com', subject: 'Hi', text: 'Hi' });
  await turn('support-request-ack', false);
  assert.equal((await send()).reason, 'rule_off');
  assert.equal(await EmailDelivery.countDocuments({}), 0);
  await turn('support-request-ack', true);
  assert.equal((await send()).queued, true);
});

test('a direct email says why it cannot be sent when its rule is off', async () => {
  await ensureEmailCenterDefaults();
  const settings = await EmailCenterSettings.findOne({ _id: 'default' });
  settings.enabled = true;
  await settings.save();
  await turn('document-one-direct', false);
  await assert.rejects(composeDirectEmail({ to: 'a@example.com', subject: 'x', message: 'y' }), { code: 'EMAIL_RULE_OFF' });
});

test('the password reset rule cannot be turned off, and unknown or retired rules are refused', async () => {
  await assert.rejects(turn('account-password-reset', false), { code: 'RULE_ALWAYS_ON' });
  await assert.rejects(turn('critical-approval-required', true), { status: 404 });
  await assert.rejects(updateEmailTrigger('client-mis', {}), { status: 400 });
});

test('a reset link works once, unlocks the account and signs out old sessions', async () => {
  const user = await addUser({ lockUntil: new Date(Date.now() + 600_000) });
  await assert.rejects(signIn(OLD), { code: 'ACCOUNT_LOCKED' });
  await askForLink();
  const token = linkFrom(outbox[0]);
  await auth.resetPasswordWithLink({ token, newPassword: NEW });
  assert.equal((await User.findById(user._id)).tokenVersion, 1);
  assert.ok((await signIn(NEW)).accessToken);
  await assert.rejects(signIn(OLD), { status: 401 });
  await assert.rejects(auth.resetPasswordWithLink({ token, newPassword: 'another-password' }), { code: 'RESET_LINK_INVALID' });
});

test('the stored copy never holds the link, is sent while paused, and is never sent again', async () => {
  await addUser();
  await askForLink();
  const token = linkFrom(outbox[0]);
  const [row] = await EmailDelivery.find({ triggerCode: 'account-password-reset' });
  assert.equal(row.status, 'sent');
  assert.ok(!JSON.stringify(row).includes(token));
  assert.match(row.text, /link hidden/);
  assert.ok(!JSON.stringify(await AuditLog.find({})).includes(token));
  assert.ok(!outbox[0].html.includes('<b>'));

  failSending = true;
  await askForLink();
  failSending = false;
  await processEmailQueue({ limit: 50 });
  assert.equal(outbox.length, 1);
});

test('no email goes to unknown, inactive or mailbox-less accounts, and the caller is not told', async () => {
  await addUser({ isActive: false });
  await addUser({ email: 'demo@tylo.local', username: 'demo' });
  for (const email of ['priya@example.com', 'demo@tylo.local', 'nobody@example.com', undefined, { $ne: null }]) {
    assert.equal(await askForLink(email), undefined);
  }
  assert.equal(outbox.length, 0);
});

test('one person gets at most three links in half an hour', async () => {
  await addUser();
  for (let i = 0; i < 5; i += 1) await askForLink();
  assert.equal(outbox.length, 3);
});

test('forged, expired, foreign and weak-password resets are refused', async () => {
  const user = await addUser();
  await askForLink();
  const token = linkFrom(outbox[0]);
  const forged = jwt.sign({ sub: String(user._id), typ: 'password-reset' }, env.jwtAccessSecret);
  for (const bad of [forged, `${token}x`, '', undefined, { a: 1 }, jwt.sign({ sub: { $ne: null } }, 'x')]) {
    await assert.rejects(auth.resetPasswordWithLink({ token: bad, newPassword: NEW }), { code: 'RESET_LINK_INVALID' });
  }
  for (const weak of ['short', undefined, ['x'.repeat(12)]]) {
    await assert.rejects(auth.resetPasswordWithLink({ token, newPassword: weak }), { code: 'VALIDATION_ERROR' });
  }
  user.isActive = false;
  await user.save();
  await assert.rejects(auth.resetPasswordWithLink({ token, newPassword: NEW }), { code: 'RESET_LINK_INVALID' });
});

test('people hear about a changed password and a locked account, once an hour', async () => {
  const user = await addUser();
  await notifyPasswordChanged(user, { byAdmin: true });
  const now = Date.now();
  await notifyAccountLocked(user, { minutes: 15, now });
  await notifyAccountLocked(user, { minutes: 15, now });
  const rows = await EmailDelivery.find({});
  assert.equal(rows.length, 2);
  assert.match(rows.map((r) => r.text).join(), /administrator changed your TYLO ONE password/);
  assert.match(rows.map((r) => r.text).join(), /locked for 15 minutes/);
});

test('five wrong passwords really lock the account and queue the notice', async () => {
  await addUser();
  for (let i = 0; i < 5; i += 1) await assert.rejects(signIn('wrong'), { status: 401 });
  await assert.rejects(signIn(OLD), { code: 'ACCOUNT_LOCKED' });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await EmailDelivery.countDocuments({ triggerCode: 'account-security' }), 1);
});

test('system alerts go to active Super Admins only, once an hour per problem, and only from the live site', async () => {
  await addUser({ email: 'boss@example.com', username: 'b', systemRole: 'Super Admin' });
  await addUser({ email: 'left@example.com', username: 'l', systemRole: 'Super Admin', isActive: false });
  await addUser();
  const alert = { key: 'k', title: 'T', message: 'M', live: true };
  assert.equal((await sendSystemAlert({ ...alert, live: false })).reason, 'not_live');
  assert.equal((await sendSystemAlert(alert)).sent, true);
  assert.equal((await sendSystemAlert(alert)).reason, 'already_sent');
  const rows = await EmailDelivery.find({});
  assert.deepEqual(rows.map((r) => r.to), [['boss@example.com']]);
});

test('server errors alert on the fifth failure in ten minutes, not before', async () => {
  await addUser({ systemRole: 'Super Admin' });
  const now = Date.now();
  await recordServerError({ route: 'GET /old', now: now - 11 * 60_000, live: true });
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await recordServerError({ route: 'GET /camps/:id', now, live: true })).reason, 'below_limit');
  }
  assert.equal((await recordServerError({ route: 'GET /camps/:id', now, live: true })).sent, true);
  const [row] = await EmailDelivery.find({});
  assert.match(row.text, /GET \/camps\/:id/);
  assert.doesNotMatch(row.text, /old/);
});

test('an alert still goes out when the database is down', async () => {
  await addUser({ email: 'boss@example.com', systemRole: 'Super Admin' });
  await sendSystemAlert({ key: 'first', title: 'T', message: 'M', live: true });
  configurePersistence({ backend: 'mongo', db: { collection() { throw new Error('down'); } } });
  clearPersistenceCache();
  const result = await sendSystemAlert({ key: 'second', title: 'Down', message: 'Database', live: true });
  assert.equal(result.sent, true);
  assert.deepEqual(outbox.at(-1).to, ['boss@example.com']);
});

test('over HTTP: every email gets the same answer, and a used link is refused', async () => {
  await addUser();
  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/auth', authRoutes);
  app.use(errorHandler);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const post = async (url, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/auth${url}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return [res.status, await res.json()];
  };
  try {
    const known = await post('/forgot-password', { email: 'priya@example.com' });
    assert.deepEqual(known, [200, { data: { ok: true } }]);
    assert.deepEqual(await post('/forgot-password', { email: 'nobody@example.com' }), known);
    for (let i = 0; i < 40 && !outbox.length; i += 1) await new Promise((r) => setTimeout(r, 50));
    const body = { token: linkFrom(outbox[0]), newPassword: NEW };
    assert.equal((await post('/reset-password/link', body))[0], 200);
    const again = await post('/reset-password/link', body);
    assert.deepEqual([again[0], again[1].error.code], [400, 'RESET_LINK_INVALID']);

    delete process.env.SMTP_PASS;
    assert.equal((await post('/forgot-password', { email: 'priya@example.com' }))[0], 503);
  } finally {
    server.close();
  }
});

const template = async (code) => (await listEmailTemplates()).find((t) => t.code === code);

test('edited wording stays, is what gets sent, and can be put back', async () => {
  const original = await template('account-security');
  await updateEmailTemplate('account-security', { text: 'Dear {{recipientName}}, {{message}}' }, { _id: 'a1' });
  await ensureEmailCenterDefaults();
  assert.equal((await template('account-security')).customized, true);
  assert.equal((await template('account-security')).html, original.html);
  await notifyPasswordChanged(await addUser());
  const [row] = await EmailDelivery.find({});
  assert.match(row.text, /^Dear Priya b, Your TYLO ONE password/);

  await restoreEmailTemplate('account-security', { _id: 'a1' });
  assert.deepEqual(await template('account-security'), original);
});

test('wording that would break an email is refused and nothing changes', async () => {
  const change = (input) => updateEmailTemplate('account-password-reset', input);
  await assert.rejects(change({ html: '<p>Reset it</p>' }), /must keep \{\{actionUrl\}\}/);
  await assert.rejects(change({ text: 'Hi {{recipentName}} {{actionUrl}}' }), /does not have/);
  await assert.rejects(change({ subject: '  ' }), /cannot be empty/);
  await assert.rejects(updateEmailTemplate('nope', { subject: 'x' }), { status: 404 });
  assert.equal((await template('account-password-reset')).customized, false);
});

test('old stored copies and unusable wording give way to the original', async () => {
  await EmailTemplate.create({ code: 'account-password-reset', subject: 'Old', html: 'Old', text: 'Old', isActive: false });
  await EmailTemplate.create({ code: 'account-security', subject: 'S', html: 'no message', text: 'x', customized: true });
  assert.equal((await renderEmailTemplate('account-password-reset', {})).subject, 'Reset your TYLO ONE password');
  assert.equal((await template('account-security')).customized, false);
});

test('every original template passes its own rules', async () => {
  for (const { code } of DEFAULT_EMAIL_TEMPLATES) await restoreEmailTemplate(code);
  assert.ok((await listEmailTemplates()).every((t) => !t.customized));
});
