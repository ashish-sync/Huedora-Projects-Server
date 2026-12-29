import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configurePersistence } from '../../store/persistence.js';
import { EmailAttachment, EmailCenterSettings, EmailDelivery } from './emailCenter.model.js';
import {
  MAX_ATTACHMENT_BYTES,
  composeDirectEmail,
  countEmailsSentToday,
  ensureEmailCenterDefaults,
  ensureEmailQueuePump,
  processEmailQueue,
  queueEmail,
  renderEmailTemplate,
  resolveEmailNotificationPolicy,
  setEmailTransportFactoryForTests,
} from './emailCenter.service.js';

function setupStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-email-center-'));
  configurePersistence({ backend: 'file', dataDirectory: dir });
  return dir;
}

// The first queued email starts the background sender. Let its first run finish here, so it cannot
// send a test's emails before the test does.
test.before(async () => {
  setupStore();
  ensureEmailQueuePump();
  while ((await processEmailQueue()).skipped) await new Promise((resolve) => setTimeout(resolve, 5));
});

test('renderEmailTemplate interpolates seeded HTML and text', async () => {
  setupStore();
  await ensureEmailCenterDefaults();
  const rendered = await renderEmailTemplate('critical-action', {
    subject: 'Approval needed',
    title: 'Approval needed',
    recipientName: 'Ashish',
    message: 'Please review the pending item.',
    moduleLabel: 'Finance One',
    reference: 'REQ-1001',
  });
  assert.match(rendered.subject, /Approval needed/);
  assert.match(rendered.html, /Ashish/);
  assert.match(rendered.text, /REQ-1001/);
});

test('queueEmail prevents duplicates by dedupe key', async () => {
  setupStore();
  await ensureEmailCenterDefaults();
  const first = await queueEmail({
    templateCode: 'critical-action',
    to: ['user@example.com'],
    payload: {
      subject: 'First',
      title: 'First',
      recipientName: 'User',
      message: 'Hello',
      moduleLabel: 'System',
      reference: 'A-1',
    },
    dedupeKey: 'same-key',
  });
  const second = await queueEmail({
    templateCode: 'critical-action',
    to: ['user@example.com'],
    payload: {
      subject: 'Second',
      title: 'Second',
      recipientName: 'User',
      message: 'Hello again',
      moduleLabel: 'System',
      reference: 'A-2',
    },
    dedupeKey: 'same-key',
  });
  assert.equal(first.queued, true);
  assert.equal(second.duplicate, true);
  const count = await EmailDelivery.countDocuments({ isDeleted: false });
  assert.equal(count, 1);
});

test('processEmailQueue respects daily quota and marks sent rows', async () => {
  setupStore();
  process.env.SMTP_ENABLED = 'true';
  process.env.EMAIL_SMTP_HOST = 'smtp.example.com';
  process.env.EMAIL_SMTP_PORT = '587';
  process.env.EMAIL_SMTP_SECURITY = 'STARTTLS';
  process.env.EMAIL_SMTP_REQUIRE_TLS = 'true';
  process.env.EMAIL_SMTP_USER = 'updates@tylocare.com';
  process.env.SMTP_PASS = 'secret';
  process.env.EMAIL_SMTP_FROM = 'updates@tylocare.com';
  process.env.EMAIL_SMTP_FROM_NAME = 'Tylo Care';
  process.env.EMAIL_SMTP_REPLY_TO = 'updates@tylocare.com';

  await ensureEmailCenterDefaults();
  const settings = await EmailCenterSettings.findOne({ _id: 'default', isDeleted: false });
  settings.enabled = true;
  settings.dailyQuota = 1;
  await settings.save();

  const sent = [];
  setEmailTransportFactoryForTests(() => ({
    sendMail: async (message) => {
      sent.push(message);
      return { messageId: `msg-${sent.length}` };
    },
  }));

  await queueEmail({
    templateCode: 'critical-action',
    to: ['a@example.com'],
    payload: {
      subject: 'First',
      title: 'First',
      recipientName: 'A',
      message: 'One',
      moduleLabel: 'System',
      reference: 'REF-1',
    },
    dedupeKey: 'q1',
  });
  await queueEmail({
    templateCode: 'critical-action',
    to: ['b@example.com'],
    payload: {
      subject: 'Second',
      title: 'Second',
      recipientName: 'B',
      message: 'Two',
      moduleLabel: 'System',
      reference: 'REF-2',
    },
    dedupeKey: 'q2',
  });

  const result = await processEmailQueue({ limit: 10 });
  assert.equal(result.sent, 1);
  assert.equal(sent.length, 1);

  const all = await EmailDelivery.find({ isDeleted: false }).sort({ createdAt: 1 });
  assert.equal(all[0].status, 'sent');
  assert.equal(all[1].status, 'queued');
  assert.match(String(all[1].lastError || ''), /Daily quota reached/);

  setEmailTransportFactoryForTests(null);
});

test('queued emails persist across persistence reconfigure for restart recovery', async () => {
  const dir = setupStore();
  await ensureEmailCenterDefaults();
  await queueEmail({
    templateCode: 'critical-action',
    to: ['persist@example.com'],
    payload: {
      subject: 'Persist',
      title: 'Persist',
      recipientName: 'Persist',
      message: 'Hold this row',
      moduleLabel: 'System',
      reference: 'PERSIST-1',
    },
    dedupeKey: 'persist-1',
  });

  configurePersistence({ backend: 'file', dataDirectory: dir });
  const rows = await EmailDelivery.find({ isDeleted: false });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'queued');
});

test('processEmailQueue records SMTP failure without dropping the business row', async () => {
  setupStore();
  process.env.SMTP_ENABLED = 'true';
  process.env.EMAIL_SMTP_HOST = 'smtp.example.com';
  process.env.EMAIL_SMTP_PORT = '587';
  process.env.EMAIL_SMTP_USER = 'updates@tylocare.com';
  process.env.SMTP_PASS = 'secret';
  process.env.EMAIL_SMTP_FROM = 'updates@tylocare.com';
  process.env.EMAIL_SMTP_FROM_NAME = 'Tylo Care';
  process.env.EMAIL_SMTP_REPLY_TO = 'updates@tylocare.com';

  await ensureEmailCenterDefaults();
  const settings = await EmailCenterSettings.findOne({ _id: 'default', isDeleted: false });
  settings.enabled = true;
  settings.dailyQuota = 5;
  await settings.save();

  setEmailTransportFactoryForTests(() => ({
    sendMail: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  }));

  await queueEmail({
    templateCode: 'critical-action',
    to: ['fail@example.com'],
    payload: {
      subject: 'Failure',
      title: 'Failure',
      recipientName: 'Fail',
      message: 'Should retry safely',
      moduleLabel: 'System',
      reference: 'FAIL-1',
    },
    dedupeKey: 'fail-1',
  });

  const result = await processEmailQueue({ limit: 10 });
  assert.equal(result.failed, 1);
  const row = await EmailDelivery.findOne({ dedupeKey: 'fail-1', isDeleted: false });
  assert.ok(row);
  assert.match(String(row.lastError || ''), /ECONNREFUSED/);
  assert.ok(['queued', 'failed'].includes(row.status));
  assert.equal(row.claimToken, null);

  setEmailTransportFactoryForTests(null);
});

test('daily quota count resets with a new UTC day boundary', async () => {
  setupStore();
  await EmailDelivery.create({
    dedupeKey: 'yesterday',
    status: 'sent',
    sentAt: '2026-11-28T23:59:00.000Z',
    to: ['old@example.com'],
    subject: 'Yesterday',
  });
  await EmailDelivery.create({
    dedupeKey: 'today',
    status: 'sent',
    sentAt: '2026-11-29T00:01:00.000Z',
    to: ['new@example.com'],
    subject: 'Today',
  });
  const count = await countEmailsSentToday(new Date('2026-11-29T12:00:00.000Z'));
  assert.equal(count, 1);
});

test('concurrent queue processing is skipped in the second caller', async () => {
  setupStore();
  process.env.SMTP_ENABLED = 'true';
  process.env.EMAIL_SMTP_HOST = 'smtp.example.com';
  process.env.EMAIL_SMTP_PORT = '587';
  process.env.EMAIL_SMTP_USER = 'updates@tylocare.com';
  process.env.SMTP_PASS = 'secret';
  process.env.EMAIL_SMTP_FROM = 'updates@tylocare.com';
  process.env.EMAIL_SMTP_FROM_NAME = 'Tylo Care';
  process.env.EMAIL_SMTP_REPLY_TO = 'updates@tylocare.com';

  await ensureEmailCenterDefaults();
  const settings = await EmailCenterSettings.findOne({ _id: 'default', isDeleted: false });
  settings.enabled = true;
  settings.dailyQuota = 5;
  await settings.save();

  setEmailTransportFactoryForTests(() => ({
    sendMail: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { messageId: 'msg-1' };
    },
  }));

  await queueEmail({
    templateCode: 'critical-action',
    to: ['lock@example.com'],
    payload: {
      subject: 'Lock',
      title: 'Lock',
      recipientName: 'Lock',
      message: 'Test concurrency guard',
      moduleLabel: 'System',
      reference: 'LOCK-1',
    },
    dedupeKey: 'lock-1',
  });

  const [first, second] = await Promise.all([
    processEmailQueue({ limit: 10 }),
    processEmailQueue({ limit: 10 }),
  ]);
  assert.equal(first.sent, 1);
  assert.equal(second.skipped, true);

  setEmailTransportFactoryForTests(null);
});

test('resolveEmailNotificationPolicy keeps fewer meaningful emails', () => {
  assert.deepEqual(resolveEmailNotificationPolicy('critical'), { inApp: true, email: 'immediate' });
  assert.deepEqual(resolveEmailNotificationPolicy('important'), { inApp: true, email: 'optional' });
  assert.deepEqual(resolveEmailNotificationPolicy('routine'), { inApp: true, email: 'none' });
});

test('EmailDelivery._wrap restores save for native Mongo claim docs', async () => {
  setupStore();
  const plain = {
    _id: 'delivery-plain-1',
    status: 'queued',
    to: ['wrap@example.com'],
    subject: 'Wrap test',
    html: '<p>Hi</p>',
    text: 'Hi',
    attempts: 0,
    maxAttempts: 3,
    isDeleted: false,
  };
  const wrapped = EmailDelivery._wrap(plain);
  assert.equal(typeof wrapped.save, 'function');
  wrapped.status = 'sending';
  await wrapped.save();
  const stored = await EmailDelivery.findById('delivery-plain-1');
  assert.equal(stored.status, 'sending');
});

test('composeDirectEmail queues contact mail through Email Centre', async () => {
  setupStore();
  process.env.EMAIL_SMTP_HOST = 'smtp.example.com';
  process.env.EMAIL_SMTP_PORT = '587';
  process.env.EMAIL_SMTP_USER = 'noreply@example.com';
  process.env.SMTP_PASS = 'secret';
  process.env.EMAIL_SMTP_FROM_EMAIL = 'noreply@example.com';
  process.env.EMAIL_SMTP_FROM_NAME = 'Tylo Care';

  await ensureEmailCenterDefaults();
  const settings = await EmailCenterSettings.findOne({ _id: 'default', isDeleted: false });
  settings.enabled = true;
  settings.dailyQuota = 20;
  await settings.save();

  setEmailTransportFactoryForTests(() => ({
    sendMail: async ({ to, subject }) => ({ messageId: `compose-${to}-${subject}` }),
  }));

  const result = await composeDirectEmail({
    to: 'doctor@clinic.example',
    subject: 'Camp schedule update',
    message: 'Please confirm availability for Thursday.',
    recipientName: 'Dr Rao',
    contactId: 'contact-1',
    source: 'contact-directory',
    actor: { _id: 'u1', email: 'ops@tylo.example', name: 'Ops' },
    processNow: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.to, 'doctor@clinic.example');
  assert.equal(result.queued, true);
  assert.ok(result.deliveryId);
  assert.equal(result.queue?.sent, 0, 'it waits, so it can still be cancelled');
  assert.ok(result.heldUntil > new Date().toISOString());

  const delivery = await EmailDelivery.findById(result.deliveryId);
  assert.equal(delivery.triggerCode, 'document-one-direct');
  assert.equal(delivery.templateCode, 'direct-compose');
  assert.match(delivery.subject, /Camp schedule update/);
  assert.match(delivery.text, /Dr Rao/);
  assert.match(delivery.html, /Thursday/);

  setEmailTransportFactoryForTests(null);
});

test('a queued email reaches its CC and BCC, with its file, sender name and reply address', async () => {
  setupStore();
  const saved = { ...process.env };
  Object.assign(process.env, { EMAIL_SMTP_HOST: 'smtp.example', SMTP_PASS: 'test-only', EMAIL_SMTP_FROM: 'updates@tylo.example' });
  const sent = [];
  let online = false;
  setEmailTransportFactoryForTests(() => ({
    sendMail: async (mail) => {
      if (!online) throw new Error('Server busy');
      sent.push(mail);
      return { messageId: 'm1' };
    },
  }));
  try {
    await ensureEmailCenterDefaults();
    const settings = await EmailCenterSettings.findOne({ _id: 'default' });
    settings.enabled = true;
    await settings.save();
    const content = Buffer.from('camp file');
    const { deliveryId } = await queueEmail({
      to: ['a@example.com'], cc: ['b@example.com'], bcc: ['c@example.com'], subject: 'MIS', html: '<p>Hi</p>',
      fromName: 'Tylo Reports', replyTo: 'ops@example.com',
      attachments: [{ filename: 'mis.xlsx', contentType: 'application/octet-stream', content }],
    });
    await processEmailQueue();
    const retry = await EmailDelivery.findOne({ _id: deliveryId });
    assert.equal(sent.length, 0);
    assert.equal((await EmailAttachment.find({})).length, 1, 'the file waits for the retry');

    online = true;
    retry.nextAttemptAt = new Date(0).toISOString();
    await retry.save();
    await processEmailQueue();
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0].cc, sent[0].bcc], [['b@example.com'], ['c@example.com']]);
    assert.deepEqual(sent[0].from, { name: 'Tylo Reports', address: 'updates@tylo.example' });
    assert.equal(sent[0].replyTo, 'ops@example.com');
    assert.deepEqual(sent[0].attachments[0].content, content);
    const done = await EmailDelivery.findOne({ _id: deliveryId });
    assert.equal(done.status, 'sent');
    assert.equal(done.attachments[0].filename, 'mis.xlsx');
    assert.equal((await EmailAttachment.find({})).length, 0, 'the file is removed once sent');

    await assert.rejects(
      queueEmail({ to: ['a@example.com'], attachments: [{ filename: 'big', content: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1) }] }),
      /too large/,
    );
  } finally {
    setEmailTransportFactoryForTests(null);
    process.env = saved;
  }
});
