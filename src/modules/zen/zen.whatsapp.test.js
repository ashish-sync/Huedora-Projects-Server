import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { env } from '../../config/env.js';
import { CampOpsCamp, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { ClientOneAccess, ClientOneMember } from '../clientOne/clientOne.model.js';
import { Notification } from '../notifications/notification.model.js';
import { searchCamps, selfieAnswerText } from './zen.whatsapp.js';
import { MAX_READS_PER_PERSON, READER_SYSTEM, clearReader } from './zen.whatsapp.read.js';
import { User } from '../users/user.model.js';
import { bothBackends, freshWorld, inboundText, metaPayload, stopBackends, userActor } from '../whatsapp/testing/harness.js';
import { sendMessage } from '../whatsapp/engine/messagingEngine.js';
import { persistWebhookEvent, processWebhookEventById } from '../whatsapp/webhook/webhook.service.js';
import { findMany, insertIfAbsent } from '../whatsapp/whatsapp.atomic.js';
import { updateSettings } from '../whatsapp/whatsapp.model.js';

const START = Date.parse('2027-01-12T10:30:00+05:30');
mock.timers.enable({ apis: ['Date'], now: START });
test.before(() => { env.zenWhatsAppEnabled = true; });
test.after(async () => {
  env.zenWhatsAppEnabled = false;
  mock.timers.reset();
  await stopBackends();
});

const TERRITORY = '9820000001';
const SPOC = '9820000002';
const STRANGER = '9820000009';
let clock;
let n = 0;

/** Send Zen a message and return the reply, or null when Zen stays silent. */
async function say(from, text, { minutes = 1, extra = {} } = {}) {
  clock += minutes * 60_000;
  mock.timers.setTime(clock);
  n += 1;
  const payload = metaPayload({ messages: [{ ...inboundText({ from: `91${from}`, id: `wamid.Z${n}`, text, ts: Math.floor(clock / 1000) }), ...extra }] });
  const { id } = await persistWebhookEvent(Buffer.from(JSON.stringify(payload)), payload);
  await processWebhookEventById(id);
  const { data } = await findMany('whatsapp_messages', { sourceModule: 'zen', idempotencyKey: `reply:wamid.Z${n}` }, { limit: 5 });
  assert.ok(data.length <= 1);
  return data[0]?.renderedBody || null;
}

const camp = (over) => CampOpsCamp.create({
  clientId: 'c1', clientName: 'Demo Pharma', campaignType: 'Bone Health', campaignName: 'BMD', city: 'Pune', state: 'Maharashtra',
  campDate: '2027-01-12', startTime: '10:00', status: 'approved', lifecycleStage: 'execution', assignmentStatus: 'Assigned',
  assignmentDecision: 'assign', isDeleted: false, campAddress: '12 MG Road', ...over,
});

const alerts = () => Notification.find({ type: 'WHATSAPP_CLIENT_WAITING' });

async function world(backend = 'file') {
  clock = START;
  mock.timers.setTime(clock);
  const { provider } = await freshWorld(backend);
  await User.create({ email: 'coord@tylo.test', fullName: 'Coord', isActive: true, isDeleted: false });
  await User.create({ email: 'desk@tylo.test', fullName: 'Desk', systemRole: 'Super Admin', isActive: true, isDeleted: false, grantedPermissions: ['whatsapp:manage'] });
  const master = await CampOpsClientMaster.create({
    clientId: 'c1', clientName: 'Demo Pharma', programName: 'Bone Health', campName: 'BMD', isActive: true, isDeleted: false,
    spocName: 'Meera Nair', spocNumber: '+91 98200 00002', assignedUserEmails: ['coord@tylo.test'],
  });
  const access = await ClientOneAccess.create({
    clientMasterId: master._id, clientId: 'c1', clientName: 'Demo Pharma', programName: 'Bone Health', campName: 'BMD', accessId: 'A1', isActive: true,
  });
  const member = await ClientOneMember.create({
    clientMasterId: master._id, clientId: 'c1', accessId: 'A1', fullName: 'vikram shah', mobile: TERRITORY, level: 'territory', locations: ['Pune'], status: 'active',
  });
  await camp({ campId: 'BMD-0101', doctorName: 'Rao', hcwName: 'asha patil', hcwContact: '9876543210', inTime: '10:02',
    selfieReceipts: [{ type: 'in', receivedAt: '2027-01-12T04:32:00.000Z' }] });
  await camp({ campId: 'BMD-0102', doctorName: 'Dr. Mehta', campDate: '2027-01-13', hcwName: '', assignmentStatus: 'Pending', assignmentDecision: '' });
  await camp({ campId: 'BMD-0103', doctorName: 'Iyer', campDate: '2027-02-20', hcwName: 'Neha', hcwContact: '9876500000' });
  await camp({ campId: 'BMD-0104', doctorName: 'Kulkarni', city: 'Nagpur' });
  await camp({ campId: 'OTH-0001', doctorName: 'Secret', clientId: 'c2', clientName: 'Other Pharma' });
  return { master, access, member, provider };
}

test('a field person says Hi, picks a camp and asks about others', (t) => bothBackends(t, 'conversation', async (backend) => {
  await world(backend);
  assert.equal(await say(TERRITORY, 'Hi'), 'Hello Vikram Shah, I am Zen, the Tylo assistant. How can I help you today?');
  const list = await say(TERRITORY, 'my camps');
  assert.match(list, /^\*Your Camps\*\n1\. Today, 10:00 AM, Dr\. Rao, Pune\n2\. Tomorrow, 10:00 AM, Dr\. Mehta, Pune\n\n/);
  assert.doesNotMatch(list, /Kulkarni|Secret/);

  const rao = await say(TERRITORY, '1');
  assert.match(rao, /^\*Dr\. Rao\*\n\*Status:\* Health Care Worker has reached\n\*Clinic Date:\* .+\n\*Clinic Timing:\* 10:00 AM\n\*Clinic Address:\* 12 MG Road\n\*HCW Name:\* Asha Patil\n\*HCW Number:\* 9876543210\n\*GPS Selfie:\* Received at 10:02 AM\n\*In Time:\* 10:02 AM\n\*Camp ID:\* BMD-0101$/);
  assert.match(await say(TERRITORY, '2'), /being arranged[\s\S]*\*HCW Name:\* Not assigned yet\n/);
  assert.match(await say(TERRITORY, 'has selfie come?'), /^\*Dr\. Mehta\*, .+\n\nThis camp has not taken place yet\./, 'the camp just viewed');
  assert.match(await say(TERRITORY, 'What is the status for Dr Iyer?'), /GPS Selfie:\* Not received yet[\s\S]*BMD-0103/);
  assert.match(await say(TERRITORY, 'bmd 0101'), /BMD-0101/);
  assert.match(await say(TERRITORY, '20-02'), /BMD-0103/);
  assert.match(await say(TERRITORY, 'dr kulkarni'), /could not find that camp/, 'another city');
  assert.match(await say(TERRITORY, 'OTH-0001'), /did not understand/, 'another client');
  await say(TERRITORY, 'my camps');
  assert.equal(await say(TERRITORY, 'Thanks!'), null);
  assert.match(await say(TERRITORY, '9'), /number from 1 to 2/);
}));

test('"has the selfie come?" gets one clear sentence for every state of a camp', () => {
  const now = new Date(START);
  const answer = (over) => selfieAnswerText({ doctorName: 'Rao', campDate: '2027-01-12', status: 'approved', hcwName: 'Asha', ...over }, now).split('\n\n')[1];
  assert.match(answer({}), /has not been received yet\. For an update, please tap \*Ask coordinator\*/);
  assert.equal(answer({ inTimeSelfieUrl: '/x' }), 'The Health Care Worker\'s GPS selfie was received.');
  assert.match(answer({ hcwName: '' }), /still being arranged/);
  assert.match(answer({ status: 'cancelled' }), /This camp is cancelled/);
  assert.match(answer({ campDate: '2027-01-13' }), /has not taken place yet/);
});

test('finds camps the way people type', () => {
  const now = new Date(START);
  const camps = [['A-0101', 'Rao', 12], ['A-0102', 'Dr. Anil Mehta', 13], ['A-0103', 'Sunita Rao', 14], ['A-0104', 'Raj Kumar', 11], ['A-0105', 'Om', 15]]
    .map(([campId, doctorName, day]) => ({ campId, doctorName, campDate: `2027-01-${day}` }));
  const ids = (q) => searchCamps(camps, q, now)?.map((c) => c.campId.slice(-1)).join('') ?? null;
  for (const [q, want] of [
    ['aaj ka camp', '1'], ['kal kaun aa raha hai', '2'], ['kal kaisa raha tha', '4'], ['kal', '24'], ['parso kaun aayegi', '3'], ['friday', '5'], ['last monday', '4'], ['this week', '12345'], ['next week', ''], ['कल', '24'], ['tomorrow?', '2'], ['15 jan', '5'], ['15th January camp', '5'],
    ['jan 15', '5'], ['15.01.2027', '5'], ['15/1', '5'], ['14 jan rao', '3'], ['dr rao', '13'], ['Mehta sir ka camp', '2'], ['dr om', '5'],
    ['0102', '2'], ['a0103', '3'], ['Dr Verma', ''], ['15-01-2026', ''], ['dr rao 15 jan', ''], ['camp status', null], ['at 10.30', null], ['bolo', null],
  ]) assert.equal(ids(q), want, q);
});

test('greetings, thanks, questions and change requests in everyday words', async () => {
  await world();
  assert.equal(await say(TERRITORY, 'selfie aaya kya'), '*Dr. Rao*, Tuesday, 12-01-2027\n\nThe Health Care Worker\'s GPS selfie was received at 10:02 AM.', 'the only camp today');
  for (const hello of ['Hello sir', 'Good morning', 'hii zen', 'नमस्ते']) assert.match(await say(TERRITORY, hello), /How can I help/, hello);
  // Written quickly, so not to reach the limit of replies in an hour.
  const openings = ['Hiiii', 'Heyyy', 'Hellooo!!', 'Hlo', 'Helo ji', 'Namaste ji', 'Namaskaram', 'Vanakkam', 'Kem cho', 'Ram Ram', 'Sat Sri Akal', 'Assalamualaikum', 'Salaam',
    'नमस्कार', 'வணக்கம்', '👋', 'Good evening team', 'Hello, how are you?', 'Kaise ho', 'Anyone there?', 'I need help', 'Can you help me?'];
  for (const hello of openings) assert.match(await say(TERRITORY, hello, { minutes: 3 }), /How can I help/, hello);
  for (const other of ['Hello, status of Dr Mehta camp', 'Hi, aaj ka camp']) assert.match(await say(TERRITORY, other, { minutes: 3 }), /BMD-010/, 'a real question is answered at once');
  for (const ack of ['ok sir', 'Thank you Zen', 'theek hai', '👍']) assert.equal(await say(TERRITORY, ack), null, ack);
  assert.match(await say(TERRITORY, 'is my camp cancelled'), /Your Camps|BMD-/);
  assert.match(await say(TERRITORY, 'please cancel dr mehta camp'), /I have told your Tylo coordinator/);
  const [note] = await Notification.find({ type: 'WHATSAPP_CLIENT_WAITING' });
  assert.match(note.body, /Dr\. Mehta/);
  assert.equal(await say(TERRITORY, 'time change karna hai'), null, 'the coordinator is already on it');
});

test('SPOC sees the whole programme; unknown numbers see nothing', async () => {
  const { access, master, member } = await world();
  assert.match(await say(SPOC, 'hello'), /^Hello Meera Nair/);
  assert.match(await say(SPOC, 'my camps'), /Dr\. Kulkarni, Nagpur/);
  assert.equal(await say(STRANGER, 'Hi'), 'Hello, I am Zen, the Tylo assistant. How can I help you today? Please type your name, company and question.');
  assert.equal((await alerts()).length, 0, 'a greeting needs nobody');
  assert.equal(await say(STRANGER, 'Ravi from ABC, status of Dr Rao camp'), 'Thank you. I have passed your message to the Tylo team, who will reply here during working hours.');
  assert.match((await alerts()).at(-1).body, /Ravi from ABC/);
  assert.equal(await say(STRANGER, 'Dr Rao'), null, 'told once');
  assert.match((await alerts()).at(-1).title, /not in our lists/, 'WhatsApp managers hear about it');

  access.moduleVisibility = { territory: { campTracker: false } };
  await access.save();
  assert.match(await say(TERRITORY, 'Hi'), /type your name, company/, 'Camps hidden for this level in Client One');
  assert.match(await say(SPOC, 'my camps'), /Your Camps/);
  access.moduleVisibility = null;
  access.isActive = false;
  await access.save();
  assert.match(await say(SPOC, 'Hi'), /type your name, company/, 'access switched off');
  await ClientOneAccess.deleteOne({ _id: access._id });
  assert.match(await say(SPOC, 'my camps'), /Your Camps/, 'SPOC without a Client One login');
  assert.match(await say(TERRITORY, 'Hi'), /type your name, company/);
  void master; void member;
});

test('asking for the coordinator alerts them once and Zen steps back', async () => {
  await world();
  await say(TERRITORY, 'my camps');
  await say(TERRITORY, '1');
  assert.match(await say(TERRITORY, '0'), /I have told your Tylo coordinator/);
  assert.match(await say(TERRITORY, '0'), /already has your request/);
  assert.equal(await say(TERRITORY, 'The clinic has moved, please call'), null);
  const notes = await Notification.find({ type: 'WHATSAPP_CLIENT_WAITING' });
  assert.equal(notes.length, 1);
  assert.match(`${notes[0].title} ${notes[0].body}`, /vikram shah.*About Dr\. Rao/i);
  assert.match(await say(TERRITORY, 'menu'), /^Please choose an option/);
  assert.match(await say(TERRITORY, 'my camps'), /^\*Your Camps/);
  assert.match(await say(TERRITORY, '1'), /BMD-0101/);
});

test('Zen is silent while a colleague is replying, after STOP, for media, and when switched off', async () => {
  await world();
  await say(TERRITORY, 'Hi');
  const { data: [contact] } = await findMany('whatsapp_contacts', {}, { limit: 1 });
  clock += 60_000;
  mock.timers.setTime(clock);
  await sendMessage({
    actor: userActor(), idempotencyKey: 'k1', to: { waContactId: contact._id }, type: 'text', purpose: 'service', text: 'Hello, Coord here',
  });
  assert.equal(await say(TERRITORY, 'Dr Rao'), null);
  assert.match(await say(TERRITORY, 'Hi'), /How can I help/);
  assert.match(await say(TERRITORY, 'bmd-0101'), /BMD-0101/, 'asked for Zen again');

  assert.equal(await say(TERRITORY, 'hi', { extra: { type: 'image', image: { id: 'm1', caption: 'hi' } } }), null);
  assert.equal(await say(TERRITORY, 'STOP'), null);
  env.zenWhatsAppEnabled = false;
  assert.equal(await say(TERRITORY, 'Hi'), null);
  env.zenWhatsAppEnabled = true;
  await updateSettings({ enabled: false });
  assert.equal(await say(TERRITORY, 'Hi'), null);
});

test('Zen asks someone who hides their number to share it, then shows their camps', async () => {
  await world();
  const hidden = { from: undefined, from_user_id: 'IN.123' };
  assert.equal(await say(TERRITORY, 'Thanks for yesterday', { extra: hidden }), null);
  assert.match(await say(TERRITORY, 'Hi', { extra: hidden }), /share it/);
  const { data } = await findMany('whatsapp_messages', { sourceModule: 'zen' }, { limit: 5 });
  assert.deepEqual([data[0].providerPayload.recipient, data[0].providerPayload.interactive.type], ['IN.123', 'request_contact_info']);

  const card = (origin) => ({ ...hidden, type: 'contacts', contacts: [{ origin, phones: [{ wa_id: `91${TERRITORY}` }] }] });
  assert.equal(await say(TERRITORY, '', { extra: card('other') }), null, 'a card anyone could forward proves nothing');
  assert.match(await say(TERRITORY, '', { extra: card('contact_request') }), /Vikram Shah.*How can I help/);
  await say(TERRITORY, 'my camps', { extra: hidden });
  assert.match(await say(TERRITORY, '1', { extra: hidden }), /BMD-0101/, 'remembered without the number');
});

/** What the person's phone was sent last. */
async function lastSent() {
  const { data } = await findMany('whatsapp_messages', { direction: 'outbound' }, { sort: { createdAt: -1 }, limit: 1 });
  return data[0].providerPayload;
}
const tap = (id, title) => ({ extra: { type: 'interactive', interactive: { type: 'list_reply', list_reply: { id, title } } } });

test('camps and the coordinator can be tapped instead of typed', async () => {
  await world();
  await say(TERRITORY, 'my camps');
  const { interactive } = await lastSent();
  assert.equal(interactive.type, 'list');
  const [camps, results, help] = interactive.action.sections;
  assert.deepEqual(camps.rows.map((r) => [r.title, r.description]), [['Dr. Rao', 'Today, 10:00 AM, Pune'], ['Dr. Mehta', 'Tomorrow, 10:00 AM, Pune']]);
  const [rao, mehta] = camps.rows;

  assert.match(await say(TERRITORY, '', tap(rao.id, rao.title)), /BMD-0101/);
  const buttons = (await lastSent()).interactive.action.buttons.map((b) => b.reply);
  assert.deepEqual(buttons.map((b) => b.title), ['My camps', 'Ask coordinator']);
  assert.match(await say(TERRITORY, '', tap(buttons[0].id, buttons[0].title)), /^\*Your Camps/);

  assert.match(await say(TERRITORY, '', tap(buttons[1].id, buttons[1].title)), /told your Tylo coordinator/);
  assert.match((await alerts())[0].body, /About Dr\. Rao/);
  assert.match(await say(TERRITORY, '', tap(buttons[1].id, buttons[1].title)), /already has your request/);
  assert.match(await say(TERRITORY, '', tap(mehta.id, mehta.title)), /BMD-0102/, 'a tap is answered while they wait');
  const ask = (await lastSent()).interactive.action.buttons[1].reply;
  assert.match(await say(TERRITORY, '', tap(ask.id, ask.title)), /told your Tylo coordinator/, 'another camp is a new request');
  assert.match((await alerts())[0].body, /About Dr\. Mehta/);

  const secret = await CampOpsCamp.findOne({ campId: 'OTH-0001' });
  assert.match(await say(TERRITORY, '', tap(`zen:camp:${secret._id}`, 'Dr. Secret')), /no longer in your list/, 'another client');
  assert.equal(help.rows[0].title, 'Ask coordinator');
  assert.match(await say(TERRITORY, '', tap(results.rows[0].id, results.rows[0].title)), /^\*Your Camp Results/, 'a tap is answered while they wait');
});

test('a client greeting shows a menu, and each option works', async () => {
  const { access } = await world();
  const rows = async () => (await lastSent()).interactive.action.sections[0].rows;
  await say(TERRITORY, 'Namaste');
  const menu = await rows();
  assert.deepEqual(menu.map((r) => r.title), ["Today's camps", 'Coming camps', 'Find a camp', 'Photos and forms', 'Camp summary', 'Talk to my coordinator']);
  const pick = (title) => say(TERRITORY, '', tap(menu.find((r) => r.title === title).id, title));
  assert.match(await pick("Today's camps"), /^\*Today's Camps\*\n1\. Today, 10:00 AM, Dr\. Rao, Pune\n\n/);
  assert.match(await pick('Coming camps'), /^\*Coming Camps\*\n1\. Tomorrow, 10:00 AM, Dr\. Mehta, Pune\n\n/);
  assert.match(await say(TERRITORY, '1'), /BMD-0102/);
  assert.match(await pick('Find a camp'), /type a doctor's name, a camp ID or a date/);
  assert.match(await say(TERRITORY, 'iyer'), /BMD-0103/);
  assert.match(await pick('Photos and forms'), /no camp with photos or forms yet/, 'asks about all camps, not the one just viewed');
  assert.match(await pick('Camp summary'), /^\*Your Camp Results/);
  assert.match(await pick('Talk to my coordinator'), /told your Tylo coordinator/);
  assert.match(await pick("Today's camps"), /Dr\. Rao/, 'a tap is answered while they wait');

  await CampOpsCamp.deleteOne({ campId: 'BMD-0101' });
  assert.match(await pick("Today's camps"), /^You have no camps today\./);
  await ClientOneAccess.findOneAndUpdate({ _id: access._id }, { $set: { features: { dashboard: false, clinicInsights: false } } });
  await say(TERRITORY, 'Hello');
  assert.deepEqual((await rows()).map((r) => r.title), ["Today's camps", 'Coming camps', 'Find a camp', 'Talk to my coordinator'], 'only what is switched on');
});

test('a Health Care Worker picks from three buttons, and "I can\'t attend" names the camp', async () => {
  await world();
  await say(WORKER, 'Hello');
  const buttons = (await lastSent()).interactive.action.buttons.map((b) => b.reply);
  assert.deepEqual(buttons.map((b) => b.title), ['My coming camps', "I can't attend", 'Message coordinator']);
  const [mine, absent, message] = buttons.map((b) => () => say(WORKER, '', tap(b.id, b.title)));
  assert.equal(await mine(), '*Your Coming Camps*\n- Today, 10:00 AM, Dr. Rao, Pune');
  assert.match(await absent(), /Which camp can you not attend/);
  assert.equal((await alerts()).length, 0, 'nobody is told before the camp is chosen');
  const { sections } = (await lastSent()).interactive.action;
  assert.deepEqual(sections.map((x) => x.rows.map((r) => r.title)), [['Dr. Rao']]);
  assert.match(await say(WORKER, '', tap(sections[0].rows[0].id, 'Dr. Rao')), /told your Tylo coordinator[\s\S]*Today, 10:00 AM, Dr\. Rao[\s\S]*stays in your name/);
  const [note] = await alerts();
  assert.match(`${note.title} ${note.body}`, /Asha Patil \(Health Care Worker\).*I can't attend this camp.*About Dr\. Rao/);
  assert.equal((await CampOpsCamp.findOne({ campId: 'BMD-0101' })).hcwName, 'asha patil', 'Zen changes nothing');

  const other = await CampOpsCamp.findOne({ campId: 'BMD-0103' });
  assert.match(await say(WORKER, '', tap(`zen:absent:${other._id}`, 'Dr. Iyer')), /no longer in your list/, 'someone else\'s camp');
  assert.match(await message(), /type your message here/);
  assert.match(await say(WORKER, 'Running 10 minutes late'), /passed your message/);
});

test('a client can ask for the month’s results, limited to their own camps and to logins with the Dashboard', async () => {
  const { access } = await world();
  await camp({ campId: 'BMD-0090', doctorName: 'Sen', campDate: '2027-01-05', status: 'executed', inTime: '10:00', actualPatients: 40, hcwName: 'Neha' });
  await camp({ campId: 'BMD-0091', doctorName: 'Das', campDate: '2027-01-06', status: 'executed', actualPatients: 500, city: 'Nagpur' });
  await camp({ campId: 'BMD-0092', doctorName: 'Pai', campDate: '2027-01-14', status: 'pending_review', requestReviewStatus: 'information_requested' });
  const reply = await say(TERRITORY, 'summary');
  assert.match(reply, /01-01-2027 to 12-01-2027/);
  assert.match(reply, /\*Completed:\* 1 of 1 camp \(100%\)/);
  assert.match(reply, /\*People screened:\* 40/);
  assert.match(reply, /\*We Need Details From You\*\n- .*Dr\. Pai/);
  assert.match(await say(TERRITORY, 'last month ka total'), /01-12-2026 to 31-12-2026\n\nNo camps have taken place/);
  await ClientOneAccess.findOneAndUpdate({ _id: access._id }, { $set: { features: { dashboard: false } } });
  assert.doesNotMatch(await say(TERRITORY, 'summary'), /Results|screened/i, 'no Dashboard, no results');
});

test('a waiting person is marked until a colleague replies, and Zen leaves blue ticks', async () => {
  const { provider } = await world();
  const waiting = async () => (await findMany('whatsapp_conversations', {}, { limit: 1 })).data[0].waitingSince;
  await say(TERRITORY, 'Hi');
  assert.equal(await waiting(), null);
  assert.equal(provider.reads.length, 1);
  assert.deepEqual((await findMany('whatsapp_conversations', {}, { limit: 1 })).data[0].knownAs, { name: 'Vikram Shah', role: 'Client, Demo Pharma' });
  await say(TERRITORY, '0');
  const since = await waiting();
  assert.ok(since);
  await say(TERRITORY, 'The clinic has moved');
  assert.equal(await waiting(), since, 'keeps the first time they asked');
  const { data: [contact] } = await findMany('whatsapp_contacts', {}, { limit: 1 });
  await sendMessage({ actor: userActor(), idempotencyKey: 'w1', to: { waContactId: contact._id }, type: 'text', purpose: 'service', text: 'Noted' });
  assert.equal(await waiting(), null);
});

const WORKER = '9876543210';
const userId = async (email) => String((await User.findOne({ email }))._id);

test('a Health Care Worker reply reaches the camp coordinator, and they are told so once', async () => {
  await world();
  assert.match(await say(WORKER, 'Hi'), /^Hello Asha Patil, I am Zen, the Tylo assistant\. How can I help you today\?$/);
  assert.equal((await alerts()).length, 0, 'a greeting needs nobody');
  assert.match(await say(WORKER, 'I cannot come today, fever'), /passed your message to your Tylo coordinator/);
  const [note, ...rest] = await alerts();
  assert.equal(rest.length, 0, 'only the coordinator, not the whole desk');
  assert.equal(String(note.userId), await userId('coord@tylo.test'));
  assert.match(`${note.title} ${note.body}`, /Asha Patil \(Health Care Worker\).*"I cannot come today, fever" About Dr\. Rao.*call \+919876543210/);
  assert.equal(await say(WORKER, 'Please send someone else'), null, 'already told');
  assert.match((await alerts())[0].body, /send someone else/, 'but the coordinator still hears about it');
  assert.match(await say(WORKER, '', { extra: { type: 'button', button: { text: 'Cannot attend' } } }), /passed your message/, 'a pressed button is always answered');
  assert.equal(await say(WORKER, 'ok thanks'), null);
  assert.match((await alerts())[0].title, /3 updates/, 'a thank-you alerts nobody');
  await say(WORKER, 'no');
  assert.match((await alerts())[0].title, /4 updates/, 'a "no" can be an answer');
});

test('photos, buttons and replies while Zen is off still reach someone', async () => {
  await world();
  await say(WORKER, '', { extra: { type: 'image', image: { id: 'm1' } } });
  assert.match((await alerts())[0].body, /\[image\]/);
  assert.match(await say(TERRITORY, '', { extra: { type: 'button', button: { text: 'Ask coordinator' } } }), /told your Tylo coordinator/);
  env.zenWhatsAppEnabled = false;
  assert.equal(await say(STRANGER, 'Hi'), null);
  env.zenWhatsAppEnabled = true;
  const notes = await alerts();
  assert.equal(String(notes.at(-1).userId), await userId('desk@tylo.test'));
  await updateSettings({ enabled: false });
  await say(SPOC, 'Where is the nurse?');
  assert.match((await alerts()).at(-1).body, /Where is the nurse/);
});

test('a reply also goes to the colleague who wrote', async () => {
  await world();
  const desk = await userId('desk@tylo.test');
  await say(WORKER, 'Hi');
  const { data: [contact] } = await findMany('whatsapp_contacts', {}, { limit: 1 });
  await sendMessage({ actor: userActor(undefined, desk), idempotencyKey: 'd1', to: { waContactId: contact._id }, type: 'text', purpose: 'service', text: 'Can you go at 11?' });
  assert.equal(await say(WORKER, 'Yes'), null, 'Zen stays out of it');
  assert.deepEqual((await alerts()).map((n) => String(n.userId)).sort(), [desk, await userId('coord@tylo.test')].sort());
});

test('a camp with no coordinator falls back to WhatsApp managers, and button replies name the camp', async () => {
  await world();
  await CampOpsClientMaster.updateMany({}, { $set: { assignedUserEmails: [] } });
  const other = await camp({ campId: 'BMD-0200', doctorName: 'Desai', campDate: '2027-01-20', hcwName: 'asha patil', hcwContact: '98765 43210' });
  await insertIfAbsent('whatsapp_messages', { _id: 'wam_x', wamid: 'wamid.OUT', direction: 'outbound', sourceModule: 'camp-one', sourceRef: String(other._id), createdBy: null });
  await say(WORKER, 'Cannot attend this one', { extra: { context: { id: 'wamid.OUT' } } });
  const [note] = await alerts();
  assert.equal(String(note.userId), await userId('desk@tylo.test'));
  assert.match(note.body, /About Dr\. Desai/, 'the camp they replied to, not the nearest one');
});

/** A stand-in AI: returns the given form and remembers what it was sent. */
function withReader(form) {
  const real = globalThis.fetch;
  clearReader();
  const saved = { key: env.geminiApiKey, provider: env.zenProvider, on: env.zenAiEnabled };
  const sent = [];
  let next = form;
  Object.assign(env, { zenWhatsAppAiEnabled: true, geminiApiKey: 'test-key', zenProvider: 'gemini', zenAiEnabled: true });
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('generativelanguage')) return real(url, init);
    sent.push(JSON.parse(init.body).contents[0].parts[0].text);
    if (next === 'busy') return new Response('{}', { status: 503 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(next) }] } }] }), { status: 200 });
  };
  return {
    sent,
    form: (value) => { next = value; },
    stop: () => {
      globalThis.fetch = real;
      Object.assign(env, { zenWhatsAppAiEnabled: false, geminiApiKey: saved.key, zenProvider: saved.provider, zenAiEnabled: saved.on });
    },
  };
}

test('a city narrows the list, and only to camps they may see', () => {
  const camps = [['1', 'Rao', 'Pune', 13], ['2', 'Mehta', 'Nagpur', 13], ['3', 'Nagpure', 'Pune', 14]].map(([campId, doctorName, city, day]) => ({ campId: `A-010${campId}`, doctorName, city, campDate: `2027-01-${day}` }));
  const ids = (q) => searchCamps(camps, q, new Date(START))?.map((c) => c.campId.slice(-1)).join('') ?? null;
  for (const [q, want] of [['kal pune wale camp mein kaun aa raha hai', '1'], ['tomorrow nagpur who is visiting', '2'], ['pune', '13'], ['mumbai', null], ['dr rao pune', '1'], ['dr rao nagpur', '']]) assert.equal(ids(q), want, q);
});

test('AI only sorts the message; the rules pick the camp and the reply is fixed', async () => {
  await world();
  const ai = withReader({ wants: 'camps' });
  try {
    await say(TERRITORY, 'dr mehta');
    assert.match(await say(TERRITORY, 'did she manage it okay, my number is 9876543210'), /BMD-0102/, 'the camp just viewed');
    ai.form({ wants: 'coordinator' });
    assert.match(await say(TERRITORY, 'nobody picking up, kulkarni sir standing outside'), /I have told your Tylo coordinator/);
    assert.equal(ai.sent.length, 2);
    assert.doesNotMatch(ai.sent.join(), /kulkarni|98765/i, 'names and numbers never leave');
    assert.ok(READER_SYSTEM.length < 260, 'the instruction stays short');
  } finally {
    ai.stop();
  }
});

test('AI use is limited: one try, no repeats, a few an hour each, and a daily total', async () => {
  await world();
  const ai = withReader('busy');
  const daily = env.zenWhatsAppAiDailyLimit;
  try {
    await say(TERRITORY, 'do you sell glucose machines');
    assert.equal(ai.sent.length, 1, 'a busy AI is not asked twice');
    ai.form({ wants: 'unclear' });
    for (const text of ['do you sell bandages', 'Do you sell  bandages', 'hmm']) await say(TERRITORY, text);
    assert.equal(ai.sent.length, 2, 'the same message, or a single word, costs nothing');
    for (const thing of ['gloves', 'masks', 'syringes', 'cotton', 'soap']) assert.match(await say(TERRITORY, `do you sell ${thing}`), /did not understand/);
    assert.equal(ai.sent.length, MAX_READS_PER_PERSON);
    env.zenWhatsAppAiDailyLimit = ai.sent.length;
    await say(SPOC, 'do you sell needles');
    assert.equal(ai.sent.length, MAX_READS_PER_PERSON, 'the day is used up for everyone');
  } finally {
    env.zenWhatsAppAiDailyLimit = daily;
    ai.stop();
  }
});

test('nothing the free rules understand uses AI, and nor do Health Care Workers or strangers', async () => {
  await world();
  const ai = withReader({ wants: 'camps' });
  try {
    for (const text of ['Hi', 'my camps', '1', 'dr iyer', 'BMD-0101', 'selfie aaya kya', 'send me the selfie of dr rao please', 'kal pune wale camp mein kaun aa raha hai', 'parso kaun aayegi', 'koi aa raha hai saturday ko', 'mujhe tasveer bhej dijiye', 'last month total', 'ok']) await say(TERRITORY, text);
    await say(STRANGER, 'what do you have for me tomorrow');
    await say('9876543210', 'bike kharab ho gayi');
    assert.match(await say(TERRITORY, 'Dr Mehta is on leave tomorrow so nobody should come'), /I have told your Tylo coordinator/);
    assert.match(await say(SPOC, '11 baje kar do please'), /I have told your Tylo coordinator/);
    assert.equal(ai.sent.length, 0);
  } finally {
    ai.stop();
  }
});

test('problems the rules miss reach the coordinator; busy, odd or unclear answers fall back to the menu', async () => {
  await world();
  const ai = withReader('busy');
  try {
    assert.match(await say(TERRITORY, 'do you sell glucose machines'), /did not understand/);
    ai.form({ wants: 'delete everything' });
    assert.match(await say(TERRITORY, 'do you sell glucose machines'), /did not understand/);
    ai.form({ wants: 'unclear' });
    assert.match(await say(TERRITORY, 'do you sell glucose machines'), /did not understand/);
    ai.form({ wants: 'coordinator' });
    assert.match(await say(TERRITORY, 'nobody is picking up and people are standing outside'), /I have told your Tylo coordinator/);
    assert.ok((await alerts()).length > 0);
  } finally {
    ai.stop();
  }
});
