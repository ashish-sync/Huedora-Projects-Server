import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { readMessages, toMetaTemplate } from '../../../scripts/submit-whatsapp-templates.mjs';
import { bothBackends, freshWorld, stopBackends } from '../whatsapp/testing/harness.js';
import { setWhatsAppProviderForTests } from '../whatsapp/provider/index.js';
import { createMockProvider } from '../whatsapp/provider/mockProvider.js';
import { syncTemplates } from '../whatsapp/templates.service.js';
import { findMany } from '../whatsapp/whatsapp.atomic.js';
import { Notification } from '../notifications/notification.model.js';
import { User } from '../users/user.model.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { env } from '../../config/env.js';
import { CampOpsCamp, CampOpsClientMaster } from './campOps.model.js';
import { campTiming, greetingParams, longDate } from './campMessageLayout.js';
import { alertLowRating } from './campFeedbackMessages.js';
import { URGENT_TEMPLATE, dueCoordinatorAlerts, runCoordinatorAlertSweep } from './campCoordinatorAlerts.js';

mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-12T09:00:00+05:30') });
env.campOneMessagesClients = 'all';
test.after(async () => {
  mock.timers.reset();
  await stopBackends();
});

const at = (day, time) => new Date(`2027-01-${day}T${time}:00+05:30`);
const TEMPLATE = readMessages(fs.readFileSync(new URL('../../../docs/whatsapp-centre/04-messages-for-approval.md', import.meta.url), 'utf8'))
  .find((m) => m.name === URGENT_TEMPLATE.name);
const messages = async () => (await findMany('whatsapp_messages', {}, { limit: 100 })).data;
const alerts = () => Notification.find({ type: 'CAMP_COORDINATOR_ALERT' });
const sweep = (now) => {
  mock.timers.setTime(now.getTime());
  return runCoordinatorAlertSweep({ now, enabled: true });
};

async function world(backend, { status = 'APPROVED', assigned = true } = {}) {
  mock.timers.setTime(at(12, '09:00').getTime());
  await freshWorld(backend, { sync: false });
  setWhatsAppProviderForTests(createMockProvider({
    templates: [{ ...toMetaTemplate(TEMPLATE, primaryClientOrigin()), id: 'x', status, category: 'UTILITY' }],
  }));
  await syncTemplates();
  const boss = await User.create({ fullName: 'Boss', email: 'boss@t.test', phone: '9000000001', systemRole: 'User' });
  await User.create({ fullName: 'priya shah', email: 'priya@t.test', phone: '98765 00001', systemRole: 'User', reportingManagerId: boss._id });
  await User.create({ fullName: 'No Phone', email: 'nophone@t.test', systemRole: 'User' });
  await User.create({ fullName: 'Ad Min', email: 'admin@t.test', phone: '9000000002', systemRole: 'Super Admin' });
  await CampOpsClientMaster.create({ clientId: 'c1', clientName: 'Intas', assignedUserEmails: assigned ? ['priya@t.test', 'nophone@t.test'] : [] });
}
const camp = (over = {}) => ({
  campId: 'CMP-1', clientId: 'c1', doctorName: 'Dr. RAO', campDate: '2027-01-13', startTime: '10:30', endTime: '13:30', campAddress: '12 MG Road',
  fieldPersonPhone: '9876511111', status: 'approved', executionStatus: '', ...over,
});
const withHcw = (over) => camp({ hcwContactId: 'h1', hcwName: 'Asha', hcwContact: '9876543210', ...over });
const events = (row, now) => dueCoordinatorAlerts({ createdAt: at('01', '09:00').toISOString(), updatedAt: now.toISOString(), ...row }, now).map((a) => a.event);

test('greeting, date and time are written the agreed way', () => {
  assert.deepEqual(greetingParams('priya shah', at(12, '11:59')), ['Morning', 'Priya Shah']);
  assert.deepEqual(greetingParams('', at(12, '12:00')), ['Afternoon', 'Team']);
  assert.equal(greetingParams('A', at(12, '16:59'))[0], 'Afternoon');
  assert.equal(greetingParams('A', at(12, '17:00'))[0], 'Evening');
  assert.equal(longDate('2027-01-15'), 'Friday, 15 January 2027');
  assert.equal(longDate(''), '');
  assert.equal(campTiming(camp()), '10:30 AM – 01:30 PM');
  assert.equal(campTiming(camp({ startTime: '09:00', startTimeMissing: true })), 'To be confirmed');
});

test('the wording for Meta is the wording the app expects', () => {
  assert.equal(TEMPLATE.body, URGENT_TEMPLATE.body);
  assert.equal(TEMPLATE.samples.length, URGENT_TEMPLATE.paramCount);
});

test('no HCW by 11:30 AM: coordinators only, once, in Tylo One and on WhatsApp', (t) => bothBackends(t, 'no hcw', async (backend) => {
  await world(backend);
  const saved = await CampOpsCamp.create(camp());
  assert.equal((await sweep(at(12, '11:25'))).notified, 0);
  const first = await sweep(at(12, '11:30'));
  assert.deepEqual([first.notified, first.queued, first.noPhone, first.failed], [2, 1, 1, 0]);
  const again = await sweep(at(12, '11:35'));
  assert.deepEqual([again.notified, again.queued], [0, 0]);
  const [message] = await messages();
  assert.equal(message.renderedBody, 'Good Morning, Priya Shah!\n\nA camp needs your attention now. Here are the details:\n\n*What Happened:* No HCW assigned for this camp\n*Doctor:* Dr. Rao\n*Clinic Date:* Wednesday, 13 January 2027\n*Clinic Timing:* 10:30 AM – 01:30 PM\n*HCW Name:* Not assigned\n*HCW Number:* Not assigned\n*Booking ID:* CMP-1\n\nPlease open the camp and take action.\n\n– Zen, your Tylo Assistant');
  assert.equal(message.template.linkButton.value, `${saved._id}/edit`);
  const [note] = await alerts();
  assert.equal(note.title, 'CMP-1: No HCW assigned for this camp');
  assert.equal(note.priority, 'critical');
}));

test('Super Admins are told when nobody is assigned to the client', async () => {
  await world('file', { assigned: false });
  await CampOpsCamp.create(camp());
  const r = await sweep(at(12, '11:30'));
  assert.deepEqual([r.notified, r.queued], [1, 1]);
});

test('Tylo One still shows it while Meta has not approved the wording, and WhatsApp follows', async () => {
  await world('file', { status: 'PENDING' });
  await CampOpsCamp.create(camp());
  const r = await sweep(at(12, '11:30'));
  assert.deepEqual([r.notified, r.queued], [2, 0]);
  assert.equal((await messages()).length, 0);
});

test('a cancelled camp still names the HCW who had it', async () => {
  await world('file');
  await CampOpsCamp.create(camp({
    campDate: '2027-01-12', status: 'cancelled', cancelledAt: at(12, '09:00').toISOString(),
    hcwAssignmentHistory: [{ hcwName: 'Asha', hcwContact: '9876543210', assignedAt: at(11, '09:00').toISOString(), endedAt: at(12, '09:00').toISOString() }],
  }));
  assert.equal((await sweep(at(12, '09:05'))).queued, 1);
  assert.match((await messages())[0].renderedBody, /within 3 hours of its start\n[\s\S]*\*HCW Name:\* Asha\n\*HCW Number:\* 9876543210\n/);
});

test('nothing happens while switched off', async () => {
  assert.deepEqual(await runCoordinatorAlertSweep({ enabled: false }), { skipped: 'off' });
});

test('which alert is due, and when', () => {
  const now = at(12, '10:45');
  const today = { campDate: '2027-01-12' };
  assert.deepEqual(events(withHcw(today), at(12, '10:44')), []);
  assert.deepEqual(events(withHcw(today), now), ['noInSelfie']);
  assert.deepEqual(events(withHcw({ ...today, startTime: '09:00', startTimeMissing: true }), now), [], 'never timed from a filled-in start');
  assert.deepEqual(events(withHcw({ ...today, inTimeSelfieUrl: '/x.jpg' }), now), []);
  assert.deepEqual(events(withHcw({ ...today, executionDocuments: [{ docType: 'gps_selfie', url: '/x.jpg' }] }), now), []);
  assert.deepEqual(events(withHcw(today), at(12, '13:00')), [], 'too old to raise');

  assert.deepEqual(events(withHcw({ campDate: '2027-01-11' }), at(12, '09:55')), []);
  assert.deepEqual(events(withHcw({ campDate: '2027-01-11' }), at(12, '10:00')), ['formMissing']);
  assert.deepEqual(events(withHcw({ campDate: '2027-01-11', executorFormStatus: 'submitted' }), at(12, '10:00')), []);

  const booked = at(12, '10:00').toISOString();
  assert.deepEqual(events(camp({ campDate: '2027-01-20', fieldPersonPhone: '', createdAt: booked }), at(12, '10:03')), [], 'time to finish the booking');
  assert.deepEqual(events(camp({ campDate: '2027-01-20', fieldPersonPhone: '', createdAt: booked }), at(12, '10:10')), ['contactMissing']);
  assert.deepEqual(events(withHcw({ campDate: '2027-01-20', campAddress: '', hcwAssignmentHistory: [{ assignedAt: booked }] }), at(12, '10:10')), ['detailsMissing']);

  assert.deepEqual(events(camp({ campDate: '2027-01-20', fieldPersonPhone: '12345', createdAt: booked }), at(12, '10:10')), ['contactMissing']);
  assert.deepEqual(events(withHcw({ campDate: '2027-01-20', hcwContact: '', hcwAssignmentHistory: [{ assignedAt: booked }] }), at(12, '10:10')), ['detailsMissing']);
  assert.deepEqual(events(camp({ ...today, startTime: '18:00', campDateUnconfirmed: true, createdAt: booked }), at(12, '10:10')), ['dateUnread'], 'and not "no HCW" for a guessed date');

  const cancelled = (time, over = {}) => events(camp({ ...today, status: 'cancelled', cancelledAt: at(12, time).toISOString(), ...over }), at(12, '12:00'));
  assert.deepEqual(cancelled('07:29'), []);
  assert.deepEqual(cancelled('07:30'), ['cancelledLate']);
  assert.deepEqual(cancelled('10:30'), ['cancelledAfterStart']);
  assert.deepEqual(cancelled('08:00', { startTime: '09:00', startTimeMissing: true }), ['cancelledLate']);
  assert.deepEqual(events(camp({ status: 'rejected' }), at(12, '11:30')), []);
});

test('9 AM: each coordinator hears how many camps from yesterday are not marked complete', (t) => bothBackends(t, 'not completed', async (backend) => {
  await world(backend);
  await CampOpsClientMaster.create({ clientId: 'c2', clientName: 'Cipla', assignedUserEmails: ['nophone@t.test'] });
  const yesterday = (campId, over = {}) => CampOpsCamp.create(withHcw({ campId, campDate: '2027-01-11', executorFormStatus: 'submitted', ...over }));
  for (const n of [1, 2, 3, 4, 5]) await yesterday(`CMP-${n}`);
  await yesterday('CMP-6', { status: 'pending_review' });
  await yesterday('CMP-7', { clientId: 'c2' });
  await yesterday('DONE', { status: 'executed' });
  await yesterday('CANCELLED', { status: 'cancelled' });
  await yesterday('TODAY', { campDate: '2027-01-12' });
  const counts = async () => Object.fromEntries((await alerts()).filter((n) => n.meta.event === 'notCompleted')
    .map((n) => [String(n.userId), n]));
  const [priya, noPhone] = await Promise.all(['priya@t.test', 'nophone@t.test'].map((email) => User.findOne({ email })));

  await sweep(at(12, '08:55'));
  assert.deepEqual(await counts(), {});
  await sweep(at(12, '09:00'));
  const told = await counts();
  assert.equal(Object.keys(told).length, 2);
  assert.equal(told[String(priya._id)].title, '6 camps from yesterday are not marked complete');
  assert.match(told[String(priya._id)].body, /by 10 AM.* and 1 more$/);
  assert.equal(told[String(noPhone._id)].title, '7 camps from yesterday are not marked complete');
  assert.equal(told[String(priya._id)].meta.campDate, '2027-01-11');
  await sweep(at(12, '09:05'));
  assert.equal((await alerts()).filter((n) => n.meta.event === 'notCompleted').length, 2, 'once a day');
}));

test('9 AM: nothing when every camp is complete, and nothing from 10 AM', (t) => bothBackends(t, 'all completed', async (backend) => {
  await world(backend);
  await CampOpsCamp.create(withHcw({ campDate: '2027-01-11', status: 'executed', executorFormStatus: 'submitted' }));
  await sweep(at(12, '09:00'));
  assert.deepEqual(await alerts(), []);
  await CampOpsCamp.create(withHcw({ campId: 'CMP-2', campDate: '2027-01-11', executorFormStatus: 'submitted' }));
  await sweep(at(12, '10:00'));
  assert.deepEqual(await alerts(), []);
}));

test('a low rating: the coordinator and their manager, in Tylo One and on WhatsApp, in the daytime', (t) => bothBackends(t, 'low rating', async (backend) => {
  await world(backend);
  const saved = await CampOpsCamp.create(withHcw({ status: 'executed' }));
  const row = { _id: String(saved._id), ratings: { punctuality: 2 }, submittedAt: at(14, '22:00').toISOString() };
  const alert = (day, time) => { mock.timers.setTime(at(day, time).getTime()); return alertLowRating(row, saved.toObject(), at(day, time)); };
  await alert(14, '22:00');
  assert.deepEqual(await alerts(), [], 'waits for the morning');
  await alert(15, '08:00');
  await alert(15, '08:05');
  const names = new Map((await User.find({})).map((user) => [String(user._id), user.fullName]));
  assert.deepEqual((await alerts()).map((n) => names.get(String(n.userId))).sort(), ['Boss', 'No Phone', 'priya shah']);
  assert.deepEqual((await messages()).map((m) => m.idempotencyKey.slice(-10)).sort(), ['9000000001', '9876500001']);
}));
