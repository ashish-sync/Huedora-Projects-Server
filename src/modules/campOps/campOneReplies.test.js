import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { readMessages, toMetaTemplate } from '../../../scripts/submit-whatsapp-templates.mjs';
import { bothBackends, freshWorld, stopBackends } from '../whatsapp/testing/harness.js';
import { setWhatsAppProviderForTests } from '../whatsapp/provider/index.js';
import { createMockProvider } from '../whatsapp/provider/mockProvider.js';
import { syncTemplates } from '../whatsapp/templates.service.js';
import { findMany, updateById } from '../whatsapp/whatsapp.atomic.js';
import { getSettings } from '../whatsapp/whatsapp.model.js';
import { handleInbound } from '../whatsapp/webhook/webhook.service.js';
import { whatsapp } from '../whatsapp/index.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { env } from '../../config/env.js';
import { Notification } from '../notifications/notification.model.js';
import { User } from '../users/user.model.js';
import { CampOpsCamp, CampOpsClientMaster } from './campOps.model.js';
import { recordHcwAssignment } from './campAccountability.js';
import { URGENT_TEMPLATE, runCoordinatorAlertSweep } from './campCoordinatorAlerts.js';
import { isBackoutOpen, saysCannotAttend, settleBackout } from './campHcwBackout.js';
import { CAMP_ONE_TEMPLATES } from './campOneTemplates.js';
import { runCampOneSweep } from './campOneMessages.js';
import { REPLIES, answerCampOneReply } from './campOneReplies.js';

const at = (day, time) => new Date(`2027-01-${String(day).padStart(2, '0')}T${time}:00+05:30`);
mock.timers.enable({ apis: ['Date'], now: at(12, '09:00') });
let on = true;
whatsapp.registerReplyHandler((reply) => answerCampOneReply(reply, { enabled: on }));
env.campOneMessagesClients = 'all';
test.after(async () => {
  mock.timers.reset();
  await stopBackends();
});

const DOC = readMessages(fs.readFileSync(new URL('../../../docs/whatsapp-centre/04-messages-for-approval.md', import.meta.url), 'utf8'));
const ALL = [...Object.values(CAMP_ONE_TEMPLATES), URGENT_TEMPLATE];
const KIND = Object.fromEntries(Object.entries(CAMP_ONE_TEMPLATES).map(([kind, t]) => [t.name, kind]));
const messages = async () => (await findMany('whatsapp_messages', { direction: 'outbound' }, { limit: 300 })).data;
const ASHA = '919876543210';
const VIKRAM = '919876511111';
let settings;
let n = 0;

async function world(backend = 'file') {
  on = true;
  mock.timers.setTime(at(1, '09:00').getTime());
  await freshWorld(backend, { sync: false });
  setWhatsAppProviderForTests(createMockProvider({
    templates: ALL.map(({ name }) => ({ ...toMetaTemplate(DOC.find((m) => m.name === name), primaryClientOrigin()), id: name, status: 'APPROVED', category: 'UTILITY' })),
  }));
  await syncTemplates();
  settings = await getSettings();
  const boss = await User.create({ fullName: 'Boss', email: 'boss@t.test', phone: '9000000001', systemRole: 'User' });
  await User.create({ fullName: 'Priya', email: 'priya@t.test', phone: '9000000003', systemRole: 'User', reportingManagerId: boss._id });
  await User.create({ fullName: 'Ad Min', email: 'admin@t.test', phone: '9000000002', systemRole: 'Super Admin' });
  await CampOpsClientMaster.create({ clientId: 'c1', clientName: 'Intas', assignedUserEmails: ['priya@t.test'] });
}

/** A camp on 13 January at 10:30 AM, given to Asha on the 11th. */
async function camp(over = {}) {
  mock.timers.setTime(at(11, '10:00').getTime());
  const row = await CampOpsCamp.create({
    campId: 'CMP-1', clientId: 'c1', clientName: 'Intas', doctorName: 'Dr. RAO', campAddress: '12 MG Road, Pune', city: 'Pune', campDate: '2027-01-13', startTime: '10:30', endTime: '13:30',
    contactPersons: [{ name: 'vikram shah', phone: '98765 11111' }], status: 'approved', lifecycleStage: 'execution', assignmentDecision: 'assign', assignmentStatus: 'Assigned', isDeleted: false, ...over,
  });
  await assign(row, 11, '10:00', { hcwName: 'asha patil', hcwContact: '9876543210' });
  return row;
}
async function assign(row, day, time, hcw) {
  mock.timers.setTime(at(day, time).getTime());
  const before = row.toObject();
  Object.assign(row, hcw);
  recordHcwAssignment(row, { before, now: at(day, time) });
  await row.save();
}

async function sweep(run, day, time) {
  mock.timers.setTime(at(day, time).getTime());
  const before = new Set((await messages()).map((m) => m._id));
  const result = await run({ now: at(day, time), enabled: true });
  assert.equal(result.failed, 0);
  return (await messages()).filter((m) => !before.has(m._id));
}
const main = async (day, time) => (await sweep(runCampOneSweep, day, time)).map((m) => KIND[m.template.name]).sort();
const alertSweep = async (day, time) => (await sweep(runCoordinatorAlertSweep, day, time)).map(urgent).sort();
const urgent = (m) => `${m.template.params[1]}: ${m.template.params[2]}`;

/** Our message of this kind, as Meta would know it. */
async function sent(kind) {
  const message = (await messages()).filter((m) => m.template && KIND[m.template.name] === kind).at(-1);
  assert.ok(message, `${kind} was sent`);
  const wamid = `wamid.OUT.${message._id}`;
  await updateById('whatsapp_messages', message._id, { set: { wamid } });
  return wamid;
}
/** Someone writes or taps. Returns our reply and the urgent alerts it raised. */
async function inbound(from, content, day, time, contextWamid = '') {
  mock.timers.setTime(at(day, time).getTime());
  const before = new Set((await messages()).map((m) => m._id));
  n += 1;
  await handleInbound({
    from, phoneNumberId: 'pn1', wamid: `wamid.IN${n}`, at: at(day, time).toISOString(), contextWamid,
    content: { text: '', interactive: null, ...content },
  }, settings);
  const fresh = (await messages()).filter((m) => !before.has(m._id));
  const reply = fresh.find((m) => !m.template);
  return { reply: reply?.renderedBody || null, choices: reply?.choices, alerts: fresh.filter((m) => m.template).map(urgent) };
}
const tap = async (from, title, kind, day, time) => inbound(from, { type: 'button', text: title }, day, time, await sent(kind));
const type = (from, text, day, time) => inbound(from, { type: 'text', text }, day, time);
const pick = (from, id, day, time) => inbound(from, { type: 'interactive', text: 'x', interactive: { id } }, day, time);
const waiting = () => Notification.find({ type: 'WHATSAPP_CLIENT_WAITING' });
const reload = (row) => CampOpsCamp.findOne({ _id: row._id });

test('Cannot attend: noted, coordinator alerted once, message 4 and reminders wait until it is settled', (t) => bothBackends(t, 'absent', async (backend) => {
  await world(backend);
  const row = await camp();
  assert.deepEqual(await main(11, '10:05'), ['campAssigned', 'hcwAssigned', 'received']);
  const first = await tap(ASHA, 'Cannot attend', 'campAssigned', 12, '09:30');
  assert.equal(first.reply, REPLIES.cannotAttend);
  assert.deepEqual(first.alerts, ['Priya: HCW cannot attend']);
  const again = await tap(ASHA, 'Cannot attend', 'campAssigned', 12, '09:31');
  assert.deepEqual([again.reply, again.alerts], [REPLIES.cannotAttend, []]);

  const noted = (await reload(row)).toObject();
  assert.equal(isBackoutOpen(noted), true);
  assert.equal(noted.hcwName, 'asha patil', 'Zen never removes the HCW');
  assert.deepEqual(await alertSweep(12, '09:35'), [], 'the sweep does not repeat it');
  assert.deepEqual(await main(12, '10:00'), []);
  assert.deepEqual(await main(12, '11:30'), []);
  assert.deepEqual(await alertSweep(12, '11:30'), [], 'not within 3 hours of the start');

  await settleBackout(noted, { actor: { email: 'priya@t.test' }, now: at(12, '12:00') });
  assert.deepEqual(await main(12, '12:05'), ['dayBefore', 'hcwDetails'], 'still coming: both go now');
  assert.equal((await tap(ASHA, 'Cannot attend', 'dayBefore', 12, '13:00')).alerts.length, 1, 'a new back-out is a new alert');
}));

test('a replacement settles it: the contact person gets the new HCW', async () => {
  await world();
  const row = await camp();
  await main(11, '10:05');
  await tap(ASHA, 'Cannot attend', 'campAssigned', 12, '09:30');
  await assign(await reload(row), 12, '10:30', { hcwName: 'Meena', hcwContact: '9876500000' });
  assert.equal(isBackoutOpen((await reload(row)).toObject()), false);
  assert.deepEqual(await main(12, '11:30'), ['campAssigned', 'hcwDetails']);
  assert.equal((await tap(ASHA, 'Cannot attend', 'campAssigned', 12, '11:40')).reply, REPLIES.released);
});

test('typed back-out close to the start: own words, then the reporting manager after 15 minutes', (t) => bothBackends(t, 'typed', async (backend) => {
  await world(backend);
  const row = await camp();
  const { reply, alerts } = await type(ASHA, 'Sorry sir, I can’t come\ntoday "fever"', 13, '08:00');
  assert.equal(reply, REPLIES.cannotAttend);
  assert.deepEqual(alerts, ['Priya: HCW cannot attend: "Sorry sir, I can’t come today \'fever\'"']);
  assert.deepEqual(await alertSweep(13, '08:14'), []);
  assert.deepEqual(await alertSweep(13, '08:15'), ['Boss: HCW cannot attend, and nothing is settled after 15 minutes']);
  assert.deepEqual(await alertSweep(13, '08:20'), []);
  assert.deepEqual(await main(13, '10:15'), [], 'no start reminder');
  assert.equal((await waiting()).length, 0);
  assert.equal((await reload(row)).hcwName, 'asha patil');
}));

test('settled within 15 minutes, or far from the start: the manager hears nothing until it is close', async () => {
  await world();
  const row = await camp();
  await type(ASHA, 'cannot attend', 12, '20:00');
  assert.deepEqual(await alertSweep(12, '21:00'), []);
  assert.deepEqual(await alertSweep(13, '07:25'), []);
  assert.deepEqual(await alertSweep(13, '07:30'), ['Boss: HCW cannot attend, and nothing is settled after 15 minutes']);

  await world();
  const other = await camp();
  await type(ASHA, 'cannot attend', 13, '08:00');
  await settleBackout((await reload(other)).toObject(), { now: at(13, '08:10') });
  assert.deepEqual(await alertSweep(13, '08:20'), []);
  assert.ok(row);
});

test('backing out just before the start still reaches the manager, and no manager means Super Admins', async () => {
  await world();
  await User.findOneAndUpdate({ email: 'boss@t.test' }, { $set: { isActive: false } });
  await camp();
  await type(ASHA, 'main nahi aa paungi', 13, '10:20');
  assert.deepEqual(await alertSweep(13, '10:35'), ['Ad Min: HCW cannot attend, and nothing is settled after 15 minutes']);
});

test('several camps: Zen asks which one, and the coordinator already knows', async () => {
  await world();
  const one = await camp();
  const two = await camp({ campId: 'CMP-2', doctorName: 'Mehta', startTime: '15:00', endTime: '17:00' });
  const three = await camp({ campId: 'CMP-3', doctorName: 'Iyer', campDate: '2027-01-20' });
  assert.ok((await main(12, '10:00')).includes('dayBeforeList2'));
  const asked = await tap(ASHA, 'Cannot attend', 'dayBeforeList2', 12, '10:10');
  assert.equal(asked.reply, REPLIES.whichCamp);
  assert.deepEqual(asked.alerts, []);
  assert.equal((await waiting()).length, 1);
  const { data: [reply] } = await findMany('whatsapp_messages', { sourceModule: 'camp-one-reply' }, { limit: 5 });
  assert.ok(reply);
  assert.equal((await pick(ASHA, `zen:absent:${two._id}`, 12, '10:11')).alerts.length, 1);
  assert.deepEqual((await Promise.all([one, two, three].map(reload))).map(isBackoutOpen), [false, true, false]);

  assert.equal((await pick(ASHA, 'zen:absent:all:2027-01-13', 12, '10:12')).alerts.length, 1, 'only the one not yet alerted');
  assert.deepEqual((await Promise.all([one, two, three].map(reload))).map(isBackoutOpen), [true, true, false]);

  assert.equal((await type(ASHA, 'I cannot come on 20-01', 12, '10:15')).alerts.length, 1, 'the date names the camp');
  assert.equal(isBackoutOpen(await reload(three)), true);
  assert.equal((await type(ASHA, 'I cannot come on 25-01', 12, '10:16')).reply, null, 'no camp that day: left to the coordinator');
});

test('a combined reminder about camps they no longer have: passed on as from the HCW', async () => {
  await world();
  const rows = [await camp(), await camp({ campId: 'CMP-2', doctorName: 'Mehta', startTime: '15:00', endTime: '17:00' })];
  await main(12, '10:00');
  for (const row of rows) await assign(row, 12, '10:05', { hcwName: 'Meena', hcwContact: '9876500000' });
  assert.equal((await tap(ASHA, 'Cannot attend', 'dayBeforeList2', 12, '10:10')).reply, REPLIES.asked);
  const [note] = await waiting();
  assert.match(note.title, /\(Health Care Worker\)/);
});

test('Running late: urgent alert, once', async () => {
  await world();
  await camp();
  await main(13, '10:15');
  const { reply, alerts } = await tap(ASHA, 'Running late', 'startSoon', 13, '10:20');
  assert.equal(reply, REPLIES.runningLate);
  assert.deepEqual(alerts, ['Priya: HCW is running late']);
  assert.deepEqual((await tap(ASHA, 'Running late', 'startSoon', 13, '10:25')).alerts, []);
});

test('Ask coordinator and Need help reach the coordinator in WhatsApp Centre, once', async () => {
  await world();
  await camp();
  await main(11, '10:05');
  const first = await tap(VIKRAM, 'Ask coordinator', 'received', 11, '10:30');
  assert.deepEqual([first.reply, first.alerts], [REPLIES.asked, []]);
  let [note] = await waiting();
  assert.match(`${note.title} ${note.body}`, /Vikram Shah \(contact person\).*Tapped Ask coordinator.*Dr\. Rao/);
  assert.equal((await tap(VIKRAM, 'Ask coordinator', 'received', 11, '10:31')).reply, REPLIES.askedAlready);
  assert.equal((await waiting()).length, 1);

  await main(13, '15:30');
  assert.equal((await tap(ASHA, 'Need help', 'formPending', 13, '15:40')).reply, REPLIES.asked);
  note = (await waiting()).find((row) => /Need help/.test(row.body));
  assert.match(note.title, /Asha Patil \(Health Care Worker\)/);
});

test('a tap on an old message about a cancelled camp', async () => {
  await world();
  const row = await camp();
  await main(11, '10:05');
  await CampOpsCamp.findOneAndUpdate({ _id: row._id }, { $set: { status: 'cancelled' } });
  const { reply, alerts } = await tap(ASHA, 'Cannot attend', 'campAssigned', 12, '09:30');
  assert.deepEqual([reply, alerts], [REPLIES.cancelled, []]);
});

test('a number WhatsApp hides is known from the message they tapped', async () => {
  await world();
  const row = await camp();
  await main(11, '10:05');
  const wamid = await sent('campAssigned');
  const { data: [conversation] } = await findMany('whatsapp_conversations', {}, { limit: 1 });
  mock.timers.setTime(at(12, '09:30').getTime());
  assert.equal(await answerCampOneReply({ type: 'button', text: 'Cannot attend', contextWamid: wamid, wamid: 'wamid.H', phoneE164: '', waContactId: conversation.waContactId, conversation }, { enabled: true }), true);
  assert.equal(isBackoutOpen(await reload(row)), true);
});

test('everything else, strangers and a switched-off server are left to Zen', async () => {
  await world();
  await camp();
  assert.equal((await type(ASHA, 'What is the address?', 12, '09:00')).reply, null);
  assert.equal((await type('919811111111', 'I cannot come', 12, '09:00')).reply, null);
  on = false;
  assert.equal((await type(ASHA, 'I cannot come', 12, '09:05')).reply, null);
  assert.equal((await CampOpsCamp.findOne({ campId: 'CMP-1' })).hcwBackout, null);
});

test('which texts mean "I can’t come"', () => {
  for (const text of [
    'Cannot attend', "I can't come", 'i cant come tomorrow', 'Sorry I will not be able to attend the camp', 'I am unable to attend', 'I wont come today', "can't make it", 'I am not coming',
    'I’m not available tomorrow', 'not available', 'Sir I can not go to camp', 'please send someone else', "I can't come, can you send someone?", 'I have fever. I cannot attend', 'cannot do the camp today',
    'main nahi aa paungi', 'Mai kal nahi aa sakta', 'nahi aaunga', 'kal nhi aa paunga sir', 'main camp nahi kar paungi', 'aana nahi ho payega', 'mujhse nahi ho payega', 'main nahi aa raha hu', 'aa nahi paunga', 'nahi ja paungi',
    'मैं नहीं आ पाऊंगी', 'मैं कल नहीं आ सकता', 'मैं नहीं आऊंगा', 'कैंप नहीं कर पाऊंगा', 'मैं नहीं आ रही हूं',
  ]) assert.equal(saysCannotAttend(text), true, text);
  for (const text of [
    '', 'ok', 'yes I will come', 'I will attend', 'Running 10 minutes late', "If I can't come what should I do", 'Can I not come?', 'the doctor cannot come', 'doctor is not available', 'patients are not coming',
    'I cannot upload the selfie', 'link is not coming', 'otp nahi aa raha', 'network nahi aa raha', 'form nahi kar paunga', 'late nahi hounga, aa jaunga', 'main aa raha hu', 'I cannot reach on time', 'cannot find the clinic',
    'doctor nahi aa rahe', 'I cannot reach the doctor', 'What is the address?', 'मैं आ रहा हूं', 'लिंक नहीं खुल रहा', 'camp ho gaya', 'I am going', 'no problem I am coming',
  ]) assert.equal(saysCannotAttend(text), false, text);
});
