/** Sending client MIS emails, against a file store and a real (in-memory) MongoDB. No real email is sent. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { env } from '../../config/env.js';
import { clearPersistenceCache, configurePersistence } from '../../store/persistence.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { EmailCenterSettings, EmailDelivery } from '../emailCenter/emailCenter.model.js';
import { processEmailQueue, setEmailTransportFactoryForTests } from '../emailCenter/emailCenter.service.js';
import { Notification } from '../notifications/notification.model.js';
import { User } from '../users/user.model.js';
import { ClientMisRun, ClientMisSchedule } from './clientMis.model.js';
import { createRun } from './clientMis.runs.js';
import { latestSlot, nextSlot } from './clientMis.schedule.js';
import { history, runClientMisTick, sendAgain, sendToClient, setStatus } from './clientMis.sender.js';
import { cancelEmail, sendHeldNow } from '../emailCenter/emailRecall.js';
import { correctMis, describeMisCorrection } from './clientMis.correction.js';
import { createSchedule, deleteSchedule, getOptions, listSchedules, sendTest, updateSchedule } from './clientMis.service.js';

/** Sunday, 10 January 2027: `india('09:30')` is 09:30 AM that day in India. */
const india = (time, date = '2027-01-10') => new Date(`${date}T${time}:00+05:30`);
const req = (body, params = {}) => ({
  body, params, headers: {}, ip: '127.0.0.1', user: { _id: 'u1', email: 'admin@tylo.example' },
});

let mongo;
let client;
let databases = 0;
test.before(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  client = await new MongoClient(mongo.getUri()).connect();
});
test.after(async () => {
  clearPersistenceCache();
  await client?.close();
  await mongo?.stop();
});

const backends = {
  file: () => configurePersistence({ backend: 'file', dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-mis-send-')) }),
  mongo: () => configurePersistence({ backend: 'mongo', db: client.db(`mis_${databases += 1}`) }),
};

/** A live site with one client, two programmes (SPOCs on both) and a tested MIS that is on, daily at 09:00. */
async function setup(t, backend, { settings = {}, live = true, active = true } = {}) {
  backends[backend]();
  const mail = { sent: [], error: null, rejected: [] };
  const savedEnv = { ...process.env };
  const savedSite = { nodeEnv: env.nodeEnv, clientOrigin: env.clientOrigin };
  Object.assign(process.env, { EMAIL_SMTP_HOST: 'smtp.example', SMTP_PASS: 'test-only', EMAIL_SMTP_FROM: 'updates@tylo.example' });
  Object.assign(env, live ? { nodeEnv: 'production', clientOrigin: 'https://live.example' } : { nodeEnv: 'qa', clientOrigin: 'https://qa.example' });
  setEmailTransportFactoryForTests(() => ({
    sendMail: async (message) => {
      if (mail.error) throw new Error(mail.error);
      mail.sent.push(message);
      return { messageId: 'm', rejected: mail.rejected };
    },
  }));
  t.after(() => {
    setEmailTransportFactoryForTests(null);
    process.env = savedEnv;
    Object.assign(env, savedSite);
  });

  await CampOpsClient.create({ _id: 'c1', name: 'Acme', isDeleted: false });
  for (const [_id, programName, spocEmail] of [['p1', 'Bone', 'bone@acme.example'], ['p2', 'Heart', 'heart@acme.example']]) {
    await CampOpsClientMaster.create({ _id, clientId: 'c1', programName, campName: 'BMD', spocEmail, isDeleted: false });
    await CampOpsCamp.create({
      campId: `27-01-${_id}`, clientId: 'c1', clientName: 'Acme', campaignType: programName, campaignName: 'BMD',
      campDate: '2027-01-08', startTime: '10:00', status: 'approved', isDeleted: false,
    });
  }
  await User.create({ _id: 'alert-user', email: 'ashish.singh@tylocare.com', isDeleted: false });
  const { defaults } = await getOptions();
  const emailSettings = await EmailCenterSettings.findOne({ _id: 'default' });
  emailSettings.enabled = true;
  await emailSettings.save();

  const input = { ...defaults, clientId: 'c1', frequency: 'daily', weekdays: [], ...settings };
  const { _id: id } = await createSchedule(req(input));
  const change = (fields) => ClientMisSchedule.updateOne({ _id: id }, { $set: fields });
  if (active) {
    await sendTest(req({}, { id }));
    await setStatus(req({ status: 'active' }, { id }));
    await change({ startsAfter: india('00:00', '2027-01-01').toISOString() });
    mail.sent.length = 0;
  }
  return {
    id, input, mail, change,
    tick: (now) => runClientMisTick({ now }),
    /** Lets waiting retries happen now. "Send now" starts the queue itself, so this waits for its turn. */
    async deliver() {
      while ((await processEmailQueue()).skipped) await new Promise((resolve) => setTimeout(resolve, 20));
      for (const row of await EmailDelivery.find({ status: 'queued', isDeleted: false })) {
        row.nextAttemptAt = new Date(0).toISOString();
        await row.save();
      }
      await processEmailQueue();
    },
    runs: () => history(req({}, { id })),
  };
}

const recipients = (mail) => mail.sent.map((one) => String(one.to)).sort();
const alerts = (mail) => mail.sent.filter((one) => one.to === 'ashish.singh@tylocare.com');

test('send times follow the chosen days, in India time', () => {
  const daily = { frequency: 'daily', sendTime: '09:00' };
  assert.equal(latestSlot(daily, india('08:59')).date, '2027-01-09');
  assert.equal(latestSlot(daily, india('09:00')).date, '2027-01-10');
  assert.equal(nextSlot(daily, india('09:00')).date, '2027-01-11');
  const monToSat = { frequency: 'weekdays', weekdays: [1, 2, 3, 4, 5, 6], sendTime: '00:15' };
  assert.equal(latestSlot(monToSat, india('12:00')).date, '2027-01-09', 'Sunday is skipped');
  assert.equal(nextSlot(monToSat, india('12:00')).date, '2027-01-11');
  assert.equal(latestSlot({ frequency: 'weekly', weekdays: [2], sendTime: '09:00' }, india('12:00')).date, '2027-01-05');
  const monthly = { frequency: 'monthly', dayOfMonth: 28, sendTime: '09:00' };
  assert.equal(latestSlot(monthly, india('12:00')).date, '2026-12-28');
  assert.equal(nextSlot(monthly, india('12:00')).date, '2027-01-28');
});

for (const backend of Object.keys(backends)) {
  test(`[${backend}] sends once a day to each SPOC, with a BCC, only after its time`, async (t) => {
    const { tick, deliver, runs, mail, id, input, change } = await setup(t, backend);
    await change({ startsAfter: india('09:30', '2027-01-09').toISOString() });
    await tick(india('08:44'));
    assert.equal((await runs()).length, 0, 'nothing is made before 08:45');
    await tick(india('08:45'));
    const [early] = await runs();
    assert.deepEqual(early.emails.map((email) => email.heldUntil), [india('09:00').toISOString(), india('09:00').toISOString()], 'made early, leaves on time');
    while ((await processEmailQueue()).skipped) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(mail.sent.length, 0, 'nothing leaves while it is on hold');

    await Promise.all([tick(india('09:00')), tick(india('09:00'))]);
    await deliver();
    for (const time of ['09:01', '12:00', '20:00']) await tick(india(time));
    await deliver();
    assert.deepEqual(recipients(mail), ['bone@acme.example', 'heart@acme.example']);
    assert.ok(mail.sent.every((one) => String(one.bcc) === 'updates@tylocare.com' && one.attachments.filter((file) => !file.cid).length === 1));
    assert.equal(mail.sent.find((one) => /Bone/.test(one.subject)).subject, 'Acme | Bone – BMD | Camp MIS | 01-01-2027 to 10-01-2027');
    const [run] = await runs();
    assert.deepEqual([run.status, run.campCount, run.emails.map((email) => email.status)], ['sent', 2, ['sent', 'sent']]);

    // Changing the time after today's MIS went out does not send a second one today.
    await updateSchedule(req({ ...input, sendTime: '11:00' }, { id }));
    await change({ startsAfter: india('10:00').toISOString() });
    await tick(india('11:05'));
    await deliver();
    assert.equal(mail.sent.length, 2);
    await tick(india('11:05', '2027-01-11'));
    await deliver();
    assert.equal(mail.sent.length, 4, 'the next day is a new MIS');
    assert.equal(alerts(mail).length, 0);
  });

  test(`[${backend}] of several servers, one sends`, async (t) => {
    await setup(t, backend, { active: false });
    const count = backend === 'mongo' ? 8 : 1;
    const started = await Promise.all(Array.from({ length: count }, () => createRun({ _id: 'x:2027-01-10', scheduleId: 'x' })));
    started.push(await createRun({ _id: 'x:2027-01-10', scheduleId: 'x' }));
    assert.equal(started.filter(Boolean).length, 1);
  });

  test(`[${backend}] a failed email is tried three times, alerted once, and can be sent again`, async (t) => {
    const { tick, deliver, runs, mail, id } = await setup(t, backend);
    await tick(india('09:00'));
    mail.error = 'Mailbox server is down';
    await deliver();
    assert.match((await runs())[0].emails[0].error, /Trying again\. Mailbox server is down/);
    await tick(india('09:20'));
    await deliver();
    assert.equal((await runs())[0].status, 'sending', 'still has a try left');
    await deliver();
    await tick(india('09:50'));
    const [failed] = await runs();
    assert.deepEqual([failed.status, failed.emails[0].status, failed.emails[0].error], ['failed', 'failed', 'Mailbox server is down']);
    assert.equal((await ClientMisRun.findOne({ _id: failed._id })).alert, 'pending', 'the alert could not be emailed either');
    const inApp = await Notification.find({ userId: 'alert-user' });
    assert.equal(inApp.length, 1, 'so it is shown in the app');

    mail.error = null;
    const run = await ClientMisRun.findOne({ _id: failed._id });
    run.alertNextAt = new Date(0).toISOString();
    await run.save();
    await tick(india('10:10'));
    await tick(india('10:11'));
    await deliver();
    assert.equal(mail.sent.length, 1, 'one alert, and the late emails are not retried by themselves');
    assert.equal(alerts(mail).length, 1);
    assert.match(mail.sent[0].text, /Bone – BMD \(bone@acme\.example\): Mailbox server is down/);
    assert.equal((await Notification.find({ userId: 'alert-user' })).length, 1);

    const key = failed.emails[0].key;
    const result = await sendAgain(req({ runId: failed._id, key }, { id }));
    assert.equal(result.emails, 1);
    await deliver();
    assert.deepEqual(recipients(mail), ['ashish.singh@tylocare.com', 'bone@acme.example'], 'only the chosen one goes again');
    await assert.rejects(sendAgain(req({ runId: (await runs())[0]._id, key }, { id })), /Only an email that was not sent/);
  });

  test(`[${backend}] pausing takes back what has not left, and deleting stops everything`, async (t) => {
    const { tick, deliver, runs, mail, id } = await setup(t, backend);
    await tick(india('09:00'));
    await setStatus(req({ status: 'paused' }, { id }));
    await deliver();
    await tick(india('09:05'));
    assert.equal(mail.sent.length, 0);
    assert.equal((await runs())[0].status, 'cancelled');
    await tick(india('09:00', '2027-01-11'));
    assert.equal((await runs()).length, 1, 'a paused MIS does not start');
    await setStatus(req({ status: 'active' }, { id }));
    await deleteSchedule(req({ deletionReason: 'No longer needed' }, { id }));
    await tick(india('09:00', '2027-01-12'));
    await deliver();
    assert.equal(mail.sent.length, 0);
  });
}

const byAdmin = { actor: { _id: 'u1', email: 'admin@tylo.example' } };
const emailTo = (address) => EmailDelivery.findOne({ to: [address], triggerCode: 'client-mis' });

test('an MIS on hold can be stopped for one programme or all, or sent early', async (t) => {
  const { tick, deliver, runs, mail } = await setup(t, 'mongo');
  await User.create({ _id: 'u1', email: 'admin@tylo.example', isDeleted: false });
  await tick(india('08:45'));
  assert.equal((await Notification.find({ userId: 'u1' })).length, 1, 'whoever turned it on is told');
  const bone = await EmailDelivery.findOne({ to: ['bone@acme.example'] });
  await cancelEmail(bone, { reason: 'Wrong camps', ...byAdmin });
  await sendHeldNow(await EmailDelivery.findOne({ to: ['heart@acme.example'] }), byAdmin);
  await deliver();
  assert.deepEqual(recipients(mail), ['heart@acme.example']);
  await tick(india('09:01'));
  const [run] = await runs();
  assert.equal(run.status, 'partial');
  assert.equal(run.emails[0].error, 'Cancelled before it was sent: Wrong camps');
  await assert.rejects(cancelEmail(bone, { reason: 'Wrong camps', ...byAdmin }), /Too late/);

  await tick(india('08:45', '2027-01-11'));
  const next = (await EmailDelivery.find({ to: ['bone@acme.example'], status: 'queued' }))[0];
  assert.equal((await cancelEmail(next, { reason: 'Wrong month', wholeMis: true, ...byAdmin })).cancelled, 2);
  await deliver();
  assert.equal(mail.sent.length, 1);
});

for (const backend of Object.keys(backends)) {
  test(`[${backend}] a wrong MIS is replaced for the same dates, and people taken off it are told`, async (t) => {
    const { tick, deliver, mail, runs, id } = await setup(t, backend);
    await tick(india('09:00'));
    await deliver();
    await tick(india('09:01'));
    mail.sent.length = 0;
    const wrong = await emailTo('bone@acme.example');
    const bone = await CampOpsClientMaster.findOne({ _id: 'p1' });
    bone.spocEmail = 'new@acme.example';
    await bone.save();

    assert.deepEqual((await describeMisCorrection(wrong)).now, { key: (await runs())[0].emails[0].key, to: ['new@acme.example'], cc: [] });
    const body = { mistake: 'content', reason: 'Wrong camp count' };
    await assert.rejects(correctMis(req({ ...body, reason: 'x' }), wrong), /Give a reason/);
    const result = await correctMis(req(body), wrong);
    assert.equal(result.emails, 2);
    assert.ok(result.heldUntil > new Date().toISOString(), 'a correction can be stopped too');
    await deliver();
    await tick(india('09:10'));
    assert.deepEqual(recipients(mail), ['bone@acme.example', 'new@acme.example'], 'the other programme gets nothing');
    const made = mail.sent.find((one) => String(one.to) === 'new@acme.example');
    assert.equal(made.subject, 'Correction: Acme | Bone – BMD | Camp MIS | 01-01-2027 to 10-01-2027');
    assert.match(made.html, /please ignore the MIS we sent on/);
    assert.equal(made.inReplyTo, 'm');
    assert.match(mail.sent.find((one) => String(one.to) === 'bone@acme.example').text, /had a mistake\. Please ignore it/);
    assert.ok((await EmailDelivery.findOne({ _id: wrong._id })).correctedAt);
    assert.equal((await runs())[0].kind, 'correction');
    assert.equal(id.length > 0, true);
  });
}

test('an MIS sent to the wrong person: they delete it, the right person gets it', async (t) => {
  const { tick, deliver, mail } = await setup(t, 'mongo');
  await tick(india('09:00'));
  await deliver();
  await tick(india('09:01'));
  mail.sent.length = 0;
  const wrong = await emailTo('bone@acme.example');
  const body = { mistake: 'recipient', wrong: ['bone@acme.example'], resend: true, reason: 'Left the company' };
  await assert.rejects(correctMis(req(body), wrong), /bone@acme\.example is still on this MIS/);
  assert.equal(await EmailDelivery.countDocuments({ status: 'queued' }), 0, 'nothing was made');
  await CampOpsClientMaster.updateOne({ _id: 'p1' }, { $set: { spocEmail: 'new@acme.example' } });
  await correctMis(req(body), wrong);
  await deliver();
  assert.deepEqual(recipients(mail), ['bone@acme.example', 'new@acme.example']);
  assert.match(mail.sent.find((one) => String(one.to) === 'bone@acme.example').text, /Please delete it and the attached file/);
  assert.equal(mail.sent.find((one) => String(one.to) === 'new@acme.example').subject, 'Acme | Bone – BMD | Camp MIS | 01-01-2027 to 10-01-2027');
});

test('away from the live site a correction reaches only the admin', async (t) => {
  const { tick, deliver, mail } = await setup(t, 'file', { live: false, settings: { programIds: ['p1'] } });
  await tick(india('09:00'));
  await deliver();
  await tick(india('09:01'));
  const [sent] = await EmailDelivery.find({ triggerCode: 'client-mis', status: 'sent' });
  await CampOpsClientMaster.updateOne({ _id: 'p1' }, { $set: { spocEmail: 'new@acme.example' } });
  await correctMis(req({ mistake: 'content', reason: 'Wrong count' }), sent);
  await deliver();
  assert.ok(mail.sent.length >= 3);
  assert.ok(mail.sent.every((one) => String(one.to) === 'admin@tylo.example' && !one.cc && !one.bcc));
});

test('away from the live site nothing reaches a client', async (t) => {
  const { tick, deliver, mail, runs, id } = await setup(t, 'file', { live: false, settings: { extraTo: ['head@acme.example'], cc: ['boss@acme.example'] } });
  assert.equal((await getOptions()).live, false);
  await tick(india('09:00'));
  await deliver();
  await sendToClient(req({}, { id }));
  await deliver();
  assert.equal(mail.sent.length, 6);
  assert.ok(mail.sent.every((one) => String(one.to) === 'admin@tylo.example' && !one.cc && !one.bcc && /^\[Practice\]/.test(one.subject)));
  assert.match(mail.sent.find((one) => /All programmes/.test(one.subject)).html, /would go to: head@acme\.example\. CC: boss@acme\.example/);
  assert.equal((await runs())[0].practiceTo, 'admin@tylo.example');
});

test('it can be turned on or sent only after a test, and a change needs a new test', async (t) => {
  const { id, input, mail } = await setup(t, 'file', { active: false });
  await assert.rejects(setStatus(req({ status: 'active' }, { id })), /Send yourself a test first/);
  await assert.rejects(sendToClient(req({}, { id })), /Send yourself a test first/);
  await sendTest(req({}, { id }));
  const on = await setStatus(req({ status: 'active' }, { id }));
  assert.equal(on.status, 'active');
  assert.ok(new Date(on.nextAt) > new Date());
  await runClientMisTick();
  assert.equal((await history(req({}, { id }))).length, 0, 'a time that had passed before it was turned on is not sent');
  await updateSchedule(req({ ...input, message: 'New words' }, { id }));
  await assert.rejects(sendToClient(req({}, { id })), /Send yourself a test first/);
  assert.equal((await listSchedules())[0].status, 'active', 'a change does not silently stop the MIS');
  const settings = await EmailCenterSettings.findOne({ _id: 'default' });
  settings.enabled = false;
  await settings.save();
  await sendTest(req({}, { id }));
  await assert.rejects(sendToClient(req({}, { id })), /Email sending is turned off/);
  assert.ok(mail.sent.every((one) => one.to === 'admin@tylo.example'));
});

test('Send now goes out at once, and a second click does not send it twice', async (t) => {
  const { id, deliver, mail, runs } = await setup(t, 'file');
  const clicks = await Promise.allSettled([sendToClient(req({}, { id }))]);
  clicks.push(...await Promise.allSettled([sendToClient(req({}, { id }))]));
  assert.deepEqual(clicks.map((one) => one.status), ['fulfilled', 'rejected']);
  await deliver();
  assert.deepEqual(recipients(mail), ['bone@acme.example', 'heart@acme.example']);
  assert.deepEqual([(await runs())[0].kind, (await runs())[0].startedByEmail], ['manual', 'admin@tylo.example']);
});

test('after a restart it still sends the same day; a day later it is reported as missed instead', async (t) => {
  const late = await setup(t, 'file');
  await late.tick(india('14:00'));
  await late.deliver();
  assert.equal(late.mail.sent.length, 2);
  assert.match(late.mail.sent[0].subject, /to 10-01-2027/);

  const missed = await setup(t, 'file', { settings: { frequency: 'monthly', dayOfMonth: 8 } });
  await missed.tick(india('14:00'));
  await missed.tick(india('14:01'));
  await missed.deliver();
  const [run] = await missed.runs();
  assert.equal(run.status, 'missed');
  assert.deepEqual(recipients(missed.mail), ['ashish.singh@tylocare.com']);
  assert.match(missed.mail.sent[0].text, /not running at 08-01-2027 09:00 AM/);
  await sendAgain(req({ runId: run._id }, { id: missed.id }));
  await missed.deliver();
  assert.equal(missed.mail.sent.length, 3);
});

for (const backend of Object.keys(backends)) test(`[${backend}] work cut off by a restart is finished without sending anything twice, or old mail`, async (t) => {
  const { tick, deliver, mail, runs } = await setup(t, backend);
  await tick(india('09:00'));
  const run = await ClientMisRun.findOne({});
  // As if the server stopped after queuing the first email but before writing down the second.
  Object.assign(run, { status: 'preparing', nextTryAt: new Date(0).toISOString(), emails: run.emails.slice(0, 1) });
  await run.save();
  await tick(india('09:15'));
  // And as if it stopped again after taking one email from the queue.
  const [waiting] = await EmailDelivery.find({ status: 'queued' });
  Object.assign(waiting, { claimToken: 'old', claimedAt: new Date(Date.now() - 20 * 60_000).toISOString() });
  await waiting.save();
  await EmailDelivery.create({ status: 'queued', to: ['old@x.example'], claimToken: 'old', claimedAt: '2026-01-01T00:00:00.000Z' });
  await deliver();
  await tick(india('09:20'));
  assert.deepEqual(recipients(mail), ['bone@acme.example', 'heart@acme.example']);
  assert.equal((await runs())[0].status, 'sent');
});

test('an email stopped halfway is reported, never sent again by itself', async (t) => {
  const { tick, deliver, mail, runs } = await setup(t, 'file', { settings: { programIds: ['p1'] } });
  await tick(india('09:00'));
  const row = await EmailDelivery.findOne({});
  Object.assign(row, { status: 'sending', claimToken: 'old', claimedAt: new Date(Date.now() - 20 * 60_000).toISOString() });
  await row.save();
  await deliver();
  await tick(india('09:20'));
  assert.equal((await runs())[0].status, 'unknown');
  assert.deepEqual(recipients(mail), ['ashish.singh@tylocare.com']);
});

test('an address refused by the mail server is reported although the BCC copy was accepted', async (t) => {
  const { tick, deliver, mail, runs } = await setup(t, 'file', { settings: { programIds: ['p1'] } });
  mail.rejected = ['bone@acme.example'];
  await tick(india('09:00'));
  await deliver();
  await tick(india('09:01'));
  const [run] = await runs();
  assert.deepEqual([run.status, run.emails[0].error], ['failed', 'The mail server refused bone@acme.example']);
  assert.equal(alerts(mail).length, 1);
});

test('camps without a SPOC are reported once, and again only when that changes', async (t) => {
  const { tick, deliver, mail } = await setup(t, 'file');
  const heart = await CampOpsClientMaster.findOne({ _id: 'p2' });
  heart.spocEmail = '';
  await heart.save({ clearKeys: ['spocEmail'] });
  for (const date of ['2027-01-10', '2027-01-11', '2027-01-12']) {
    await tick(india('09:00', date));
    await deliver();
  }
  assert.equal(alerts(mail).length, 1);
  assert.match(alerts(mail)[0].text, /1 of 2 camps reached nobody\. No SPOC email: Heart – BMD/);
  assert.equal(mail.sent.length, 4, 'Bone still got its MIS each day');
});

test('a full daily limit is reported the same day instead of sending yesterday\'s MIS tomorrow', async (t) => {
  const { tick, deliver, mail, runs } = await setup(t, 'file', { settings: { programIds: ['p1'] } });
  const settings = await EmailCenterSettings.findOne({ _id: 'default' });
  settings.dailyQuota = 1;
  await settings.save();
  await EmailDelivery.create({ status: 'sent', sentAt: new Date().toISOString(), to: ['x@y.example'] });
  await tick(india('09:00'));
  await EmailDelivery.updateMany({ status: 'queued' }, { $set: { expiresAt: new Date(Date.now() + 1000).toISOString() } });
  await deliver();
  await tick(india('09:01'));
  assert.equal((await runs())[0].emails[0].error, 'Daily quota reached');
  assert.equal(alerts(mail).length, 1);
});

test('an MIS without camps is skipped when the client chose that', async (t) => {
  const { tick, deliver, mail, runs } = await setup(t, 'file', { settings: { whenEmpty: 'skip' } });
  await tick(india('09:00', '2027-02-02'));
  await deliver();
  await tick(india('09:01', '2027-02-02'));
  assert.equal(mail.sent.length, 0);
  assert.equal((await runs())[0].status, 'skipped');
});
