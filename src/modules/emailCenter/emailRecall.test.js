/** Hold, cancel and correction of client emails, on a file store. No real email is sent. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configurePersistence } from '../../store/persistence.js';
import { EmailCenterSettings, EmailDelivery } from './emailCenter.model.js';
import {
  composeDirectEmail,
  ensureEmailCenterDefaults,
  getEmailCenterSettings,
  processEmailQueue,
  queueEmail,
  setEmailTransportFactoryForTests,
  updateEmailCenterSettings,
} from './emailCenter.service.js';
import { cancelEmail, correctEmail, describeCorrection, findEmail, sendHeldNow } from './emailRecall.js';

const actor = { _id: 'u1', email: 'ops@tylo.example', name: 'Ops' };
const by = { actor, requestMeta: {} };
const mail = [];

async function send() {
  while ((await processEmailQueue()).skipped) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** Everything on hold leaves now. */
async function deliver() {
  await EmailDelivery.updateMany({ status: 'queued' }, { $set: { nextAttemptAt: new Date(0).toISOString(), heldUntil: null } });
  await send();
}

const typed = (to = 'doctor@clinic.example') => composeDirectEmail({
  to, subject: 'Camp time', message: 'The camp is at 9.', recipientName: 'Dr Rao', actor,
});

test.beforeEach(async () => {
  configurePersistence({ backend: 'file', dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-recall-')) });
  Object.assign(process.env, { EMAIL_SMTP_HOST: 'smtp.example', SMTP_PASS: 'test-only', EMAIL_SMTP_FROM: 'updates@tylo.example' });
  await ensureEmailCenterDefaults();
  await EmailCenterSettings.updateOne({ _id: 'default' }, { $set: { enabled: true } });
  mail.length = 0;
  setEmailTransportFactoryForTests(() => ({
    sendMail: async (message) => {
      mail.push(message);
      return { messageId: `<${mail.length}@tylo>`, rejected: [] };
    },
  }));
  await send();
});
test.after(() => setEmailTransportFactoryForTests(null));

test('a typed email waits, can be cancelled by its sender only, and never leaves after that', async () => {
  const { deliveryId, heldUntil } = await typed();
  assert.ok(Date.parse(heldUntil) - Date.now() > 100_000);
  await send();
  assert.equal(mail.length, 0);
  await assert.rejects(findEmail(deliveryId, { actor: { _id: 'other' }, ownOnly: true }), /not found/);
  const row = await findEmail(deliveryId, { actor, ownOnly: true });
  await cancelEmail(row, { reason: 'Wrong time', ...by });
  await deliver();
  assert.equal(mail.length, 0);
  const after = await findEmail(deliveryId);
  assert.deepEqual([after.status, after.cancelReason], ['cancelled', 'Wrong time']);
});

test('Send now ends the hold; password and staff emails are never held; 0 turns the hold off', async () => {
  const { deliveryId } = await typed();
  await sendHeldNow(await findEmail(deliveryId), by);
  await send();
  assert.equal(mail.length, 1);
  await assert.rejects(sendHeldNow(await findEmail(deliveryId), by), /no longer on hold/);
  const alert = await queueEmail({ triggerCode: 'account-security', to: ['a@tylo.example'], subject: 'S', text: 'T' });
  assert.equal(alert.heldUntil, null);
  await updateEmailCenterSettings({ enabled: true, hold: { mis: 30, direct: 0 } }, actor);
  assert.deepEqual((await getEmailCenterSettings()).hold, { mis: 30, direct: 0 });
  assert.equal((await typed('b@clinic.example')).heldUntil, null);
  await updateEmailCenterSettings({ enabled: true }, actor);
  assert.deepEqual((await getEmailCenterSettings()).hold, { mis: 30, direct: 0 }, 'an older page does not reset it');
});

test('wrong content: the same person gets a correction in reply, and cancelling it reopens the first', async () => {
  const { deliveryId } = await typed();
  await assert.rejects(correctEmail(await findEmail(deliveryId), {}, by), /Only an email that was sent/);
  await deliver();
  const row = await findEmail(deliveryId);
  assert.deepEqual(describeCorrection(row), {
    kind: 'typed', to: ['doctor@clinic.example'], cc: [], message: 'The camp is at 9.', isDocument: false,
  });
  const input = { mistake: 'content', message: 'The camp is at <10>.', reason: 'Wrong time' };
  await assert.rejects(correctEmail(row, { ...input, message: ' ' }, by), /Write the corrected message/);
  assert.equal((await correctEmail(row, input, by)).emails, 1);
  const waiting = await EmailDelivery.findOne({ status: 'queued' });
  await cancelEmail(waiting, { reason: 'Not needed', ...by });
  assert.equal((await findEmail(deliveryId)).correctedAt, null);

  await EmailDelivery.deleteOne?.({ _id: waiting._id });
  await EmailDelivery.updateOne({ _id: waiting._id }, { $set: { dedupeKey: '' } });
  await correctEmail(await findEmail(deliveryId), input, by);
  await assert.rejects(correctEmail(await findEmail(deliveryId), input, by), /already made a moment ago/);
  await deliver();
  const [, sent] = mail;
  assert.equal(sent.subject, 'Correction: Camp time');
  assert.equal(sent.inReplyTo, '<1@tylo>');
  assert.match(sent.html, /at &lt;10&gt;\./);
  assert.ok((await findEmail(deliveryId)).correctedAt);
});

test('wrong person: they are asked to delete it and the right person gets the message', async () => {
  const { deliveryId } = await typed();
  await deliver();
  const row = await findEmail(deliveryId);
  const input = { mistake: 'recipient', wrong: ['doctor@clinic.example'], sendTo: 'right@clinic.example', sendToName: 'Dr Sen', message: 'The camp is at 9.', reason: 'Wrong doctor' };
  await assert.rejects(correctEmail(row, { ...input, wrong: ['x@y.example'] }, by), /did not receive this email/);
  await assert.rejects(correctEmail(row, { ...input, sendTo: 'doctor@clinic.example' }, by), /cannot be one of the wrong/);
  assert.equal((await correctEmail(row, input, by)).emails, 2);
  await deliver();
  const to = (address) => mail.slice(1).find((one) => String(one.to) === address);
  assert.match(to('doctor@clinic.example').text, /Please delete it/);
  assert.doesNotMatch(to('doctor@clinic.example').text, /right@clinic|Dr Sen/);
  assert.match(to('right@clinic.example').text, /Hello Dr Sen/);
  assert.equal(to('right@clinic.example').subject, 'Camp time');
});

test('emails between TYLO ONE and its own users cannot be corrected', async () => {
  const row = await EmailDelivery.create({ status: 'sent', triggerCode: 'account-security', to: ['a@tylo.example'], sentAt: new Date().toISOString() });
  assert.throws(() => describeCorrection(row), /nothing to correct/);
});
