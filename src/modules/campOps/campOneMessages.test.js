import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { readMessages, toMetaTemplate } from '../../../scripts/submit-whatsapp-templates.mjs';
import { bothBackends, freshWorld, stopBackends } from '../whatsapp/testing/harness.js';
import { setWhatsAppProviderForTests } from '../whatsapp/provider/index.js';
import { createMockProvider } from '../whatsapp/provider/mockProvider.js';
import { syncTemplates } from '../whatsapp/templates.service.js';
import { findMany } from '../whatsapp/whatsapp.atomic.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { env } from '../../config/env.js';
import { CampOpsCamp, CampOpsClientMaster } from './campOps.model.js';
import { recordHcwAssignment } from './campAccountability.js';
import { CAMP_ONE_TEMPLATES } from './campOneTemplates.js';
import { dueCampOneMessages, runCampOneSweep } from './campOneMessages.js';

const at = (day, time) => new Date(`2027-01-${String(day).padStart(2, '0')}T${time}:00+05:30`);
mock.timers.enable({ apis: ['Date'], now: at(12, '09:00') });
env.campOneMessagesClients = 'all';
test.after(async () => {
  mock.timers.reset();
  await stopBackends();
});

const DOC = new Map(readMessages(fs.readFileSync(new URL('../../../docs/whatsapp-centre/04-messages-for-approval.md', import.meta.url), 'utf8')).map((m) => [m.name, m]));
const KIND = Object.fromEntries(Object.entries(CAMP_ONE_TEMPLATES).map(([kind, t]) => [t.name, kind]));
const messages = async () => (await findMany('whatsapp_messages', {}, { limit: 200 })).data;

async function world(backend, { only = Object.keys(CAMP_ONE_TEMPLATES) } = {}) {
  mock.timers.setTime(at(1, '09:00').getTime());
  await freshWorld(backend, { sync: false });
  setWhatsAppProviderForTests(createMockProvider({
    templates: only.map((kind) => {
      const { name } = CAMP_ONE_TEMPLATES[kind];
      return { ...toMetaTemplate(DOC.get(name), primaryClientOrigin()), id: name, status: 'APPROVED', category: 'UTILITY' };
    }),
  }));
  await syncTemplates();
  await CampOpsClientMaster.create({ clientId: 'c1', clientName: 'Intas', programName: 'Aleron', campName: 'BMD', displayName: 'INTAS Aleron', isActive: true, isDeleted: false });
}

/** Runs the sweep and returns what it sent, as "kind to number". */
async function sweep(day, time) {
  mock.timers.setTime(at(day, time).getTime());
  const before = new Set((await messages()).map((m) => m._id));
  const result = await runCampOneSweep({ now: at(day, time), enabled: true });
  assert.equal(result.failed, 0);
  sweep.last = (await messages()).filter((m) => !before.has(m._id));
  sweep.result = result;
  return sweep.last.map((m) => `${KIND[m.template.name]} ${m.idempotencyKey.split('|').at(-1).slice(-4) || '-'}`).sort();
}
const body = (kind) => sweep.last.find((m) => KIND[m.template.name] === kind).renderedBody;

const booking = (over = {}) => ({
  campId: 'CMP-1', clientId: 'c1', clientName: 'Intas', campaignType: 'Aleron', campaignName: 'BMD', doctorName: 'Dr. RAO', campAddress: '12 MG Road,\nPune.', city: 'Pune',
  campDate: '2027-01-15', startTime: '10:30', endTime: '13:30', expectedPatients: 40, contactPersons: [{ name: 'vikram shah', phone: '98765 11111' }],
  status: 'pending_review', isDeleted: false, ...over,
});
const ASSIGNED = { status: 'approved', lifecycleStage: 'execution', assignmentDecision: 'assign', assignmentStatus: 'Assigned', hcwName: 'asha patil', hcwContact: '9876543210' };
async function book(day, time, over) {
  mock.timers.setTime(at(day, time).getTime());
  return CampOpsCamp.create(booking(over));
}
async function assign(camp, day, time, over = {}) {
  mock.timers.setTime(at(day, time).getTime());
  const before = camp.toObject();
  Object.assign(camp, ASSIGNED, over);
  recordHcwAssignment(camp, { before, now: at(day, time) });
  await camp.save();
  return camp;
}
const SIGN = '\n\n– Zen, your Tylo Assistant';

test('the wording for Meta is the wording the app sends', () => {
  for (const t of Object.values(CAMP_ONE_TEMPLATES)) {
    const doc = DOC.get(t.name);
    assert.equal(doc.body, t.body, t.name);
    assert.equal(doc.samples.length, t.paramCount, t.name);
    assert.equal(Boolean(doc.link), t.hasLinkButton, t.name);
    assert.equal(doc.quickReply, t.replyButtons[0], t.name);
    assert.deepEqual([...t.body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])), Array.from({ length: t.paramCount }, (_, i) => i + 1), t.name);
  }
});

test('one camp from booking to the form, each message once', (t) => bothBackends(t, 'whole camp', async (backend) => {
  await world(backend);
  const camp = await book(12, '10:00');
  assert.deepEqual(await sweep(12, '10:04'), []);
  assert.deepEqual(await sweep(12, '10:05'), ['received -']);
  assert.equal(body('received'), `Good Morning, Vikram Shah!\n\nYour camp booking has been received, and our team is working on the arrangements.\n\nHere are your booking details:\n\n*Doctor:* Dr. Rao\n*Clinic Date:* Friday, 15 January 2027\n*Camp Time:* 10:30 AM – 01:30 PM\n*Booking ID:* CMP-1\n\nIf anything is incorrect, tap Ask coordinator. I'll keep you updated right here as your booking progresses.${SIGN}`);

  await assign(camp, 12, '14:00');
  assert.deepEqual(await sweep(12, '14:05'), ['campAssigned 3210', 'hcwAssigned -']);
  assert.match(body('hcwAssigned'), /^Good Afternoon, Vikram Shah!\n\nA Health Care Worker has been assigned to your camp\. I'll share their name and contact number with you one day before the camp\.\n/);
  assert.equal(body('campAssigned'), `Good Afternoon, Asha Patil!\n\nA new camp has been assigned to you. Here are the details:\n\n*Programme:* INTAS Aleron\n*Doctor Name:* Dr. Rao\n*Clinic Date:* Friday, 15 January 2027\n*Clinic Timing:* 10:30 AM – 01:30 PM\n*Clinic Address:* 12 MG Road, Pune\n*Expected Patients:* 40\n*Contact Person:* Vikram Shah\n*Contact Number:* 98765 11111\n\nPlease fill in the Activity Form on the camp day. If you cannot attend, tap Cannot attend and I'll inform your coordinator.${SIGN}`);
  const link = sweep.last.find((m) => m.template.linkButton).template.linkButton.value;
  assert.match(link, /^[\w-]+$/);

  assert.deepEqual(await sweep(14, '09:55'), []);
  assert.deepEqual(await sweep(14, '10:00'), ['dayBefore 3210']);
  assert.equal(sweep.last[0].template.linkButton.value, link, 'the same form link every time');
  assert.deepEqual(await sweep(14, '11:25'), []);
  assert.deepEqual(await sweep(14, '11:30'), ['hcwDetails 1111']);
  assert.match(body('hcwDetails'), /\*HCW Name:\* Asha Patil\n\*HCW Number:\* 9876543210\n\*Doctor:\* Dr\. Rao\n.*\n.*\n\*Location:\* 12 MG Road, Pune\n\*Booking ID:\* CMP-1\n/);
  assert.deepEqual(await sweep(14, '11:35'), []);

  assert.deepEqual(await sweep(15, '10:09'), []);
  assert.deepEqual(await sweep(15, '10:14'), ['startSoon 3210']);
  assert.match(body('startSoon'), /^Good Morning, Asha Patil!\n\nYour camp starts at 10:30 AM today\. /);
  assert.deepEqual(await sweep(15, '10:19'), []);
  assert.deepEqual(await sweep(15, '15:25'), []);
  assert.deepEqual(await sweep(15, '15:30'), ['formPending 3210']);
  assert.deepEqual(await sweep(15, '15:35'), []);
  assert.deepEqual(await sweep(16, '10:00'), []);
}));

test('several camps tomorrow: one schedule for the HCW, one list for the contact person', (t) => bothBackends(t, 'lists', async (backend) => {
  await world(backend);
  const first = await assign(await book(10, '10:00', { campId: 'CMP-1', startTime: '15:00', endTime: '17:00', doctorName: 'Mehta' }), 10, '10:00');
  await assign(await book(10, '10:00', { campId: 'CMP-2' }), 10, '10:00');
  await assign(await book(10, '10:00', { campId: 'CMP-3', contactPersons: [{ name: 'Neha', phone: '9876522222' }] }), 10, '10:00', { hcwName: 'Meena', hcwContact: '9876500000' });
  assert.deepEqual(await sweep(14, '10:00'), ['dayBefore 0000', 'dayBeforeList 3210']);
  assert.match(body('dayBeforeList'), /\*Clinic Date:\* Friday, 15 January 2027\n\*Number of Camps:\* 2\n\*Schedule:\* 10:30 AM Dr\. Rao, Pune \(CMP-2\); 03:00 PM Dr\. Mehta, Pune \(CMP-1\)\n/);
  assert.deepEqual(await sweep(14, '11:30'), ['hcwDetails 2222', 'hcwDetailsList 1111']);
  assert.match(body('hcwDetailsList'), /10:30 AM Dr\. Rao, Pune, HCW Asha Patil 9876543210 \(CMP-2\); 03:00 PM Dr\. Mehta, Pune, HCW Asha Patil 9876543210 \(CMP-1\)/);
  assert.deepEqual(await sweep(14, '11:35'), []);

  // One HCW changes: the new HCW is told, and the contact person gets the new details, for that camp only.
  await assign(first, 14, '16:00', { hcwName: 'Meena', hcwContact: '9876500000' });
  assert.deepEqual(await sweep(14, '16:05'), ['campAssigned 0000', 'hcwDetails 1111']);
  assert.match(body('hcwDetails'), /\*HCW Name:\* Meena\n[\s\S]*CMP-1\n/);
  assert.deepEqual(await sweep(14, '16:10'), []);
}));

test('many camps are split into lists WhatsApp accepts', async () => {
  await world('file');
  for (let i = 1; i <= 11; i += 1) {
    await assign(await book(10, '10:00', {
      campId: `CMP-0000${10 + i}`, doctorName: `Dr. ${'Venkatanarasimharajuvaripeta '.repeat(3)}`, city: 'Thiruvananthapuram Rural District', bulkBooking: true,
    }), 10, '10:00', { hcwName: `${'Lakshminarayanamma '.repeat(3)}`, hcwContact: `98765432${10 + i}` });
  }
  assert.deepEqual((await sweep(14, '11:30')).filter((m) => m.startsWith('hcwDetails')), Array(3).fill('hcwDetailsList 1111'));
  for (const m of sweep.last) assert.ok(m.renderedBody.length <= 1024, `${m.renderedBody.length}`);
  assert.deepEqual(await sweep(14, '11:35'), []);
});

test('bulk bookings get no message 1 or 2, but the HCW details still go', async () => {
  await world('file');
  await assign(await book(12, '10:00', { bulkBooking: true }), 12, '10:00');
  assert.deepEqual(await sweep(12, '10:05'), ['campAssigned 3210']);
  assert.deepEqual(await sweep(14, '11:30'), ['dayBefore 3210', 'hcwDetails 1111']);
});

test('a late assignment: "shortly", then the details 15 minutes later, and no day-before reminder', async () => {
  await world('file');
  const camp = await book(12, '10:00');
  await sweep(12, '10:05');
  await assign(camp, 14, '15:00');
  assert.deepEqual(await sweep(14, '15:05'), ['campAssigned 3210', 'hcwAssigned -']);
  assert.match(body('hcwAssigned'), /contact number with you shortly\./);
  assert.deepEqual(await sweep(14, '15:15'), []);
  assert.deepEqual(await sweep(14, '15:20'), ['hcwDetails 1111']);
  assert.deepEqual(await sweep(14, '15:25'), []);
});

test('assigned at night: the HCW hears at 6 AM, the contact person from 8 AM', async () => {
  await world('file');
  const camp = await book(12, '10:00');
  await sweep(12, '10:05');
  await assign(camp, 14, '23:00');
  assert.deepEqual(await sweep(14, '23:10'), []);
  assert.deepEqual(await sweep(15, '06:00'), ['campAssigned 3210']);
  assert.deepEqual(await sweep(15, '08:00'), ['hcwAssigned -']);
  assert.deepEqual(await sweep(15, '08:15'), ['hcwDetails 1111']);
});

test('the details do not wait for a message 2 that Meta has not approved', async () => {
  await world('file', { only: ['hcwDetails'] });
  await assign(await book(12, '10:00'), 14, '15:00');
  assert.deepEqual(await sweep(14, '15:10'), []);
  assert.deepEqual(await sweep(14, '15:20'), ['hcwDetails 1111']);
});

test('a gap approval days later still tells everyone', async () => {
  await world('file');
  const camp = await book(9, '10:00');
  await assign(camp, 9, '10:00', { hcwGapOverridePendingApproval: true });
  assert.deepEqual(await sweep(9, '10:05'), ['received -']);
  mock.timers.setTime(at(11, '12:00').getTime());
  Object.assign(camp, { hcwGapOverridePendingApproval: false, hcwGapApprovedAt: at(11, '12:00').toISOString() });
  await camp.save();
  assert.deepEqual(await sweep(11, '12:05'), ['campAssigned 3210', 'hcwAssigned -']);
});

test('a camp date that could not be read holds everything until staff settle it', async () => {
  await world('file');
  const camp = await book(12, '10:00', { campDate: '2027-01-12', startTime: '18:00', endTime: '20:00', campDateUnconfirmed: true });
  assert.deepEqual(await sweep(12, '10:05'), []);
  mock.timers.setTime(at(14, '12:00').getTime());
  Object.assign(camp, { campDate: '2027-01-20', campDateUnconfirmed: false, campDateConfirmedAt: at(14, '12:00').toISOString() });
  await camp.save();
  assert.deepEqual(await sweep(14, '12:05'), ['received -']);
  assert.match(body('received'), /Wednesday, 20 January 2027/);
});

test('a missing doctor or number holds a message, and it goes once filled in', async () => {
  await world('file');
  const camp = await book(12, '10:00', { doctorName: '', contactPersons: [{ name: 'V', phone: '12345' }] });
  assert.deepEqual(await sweep(12, '10:05'), []);
  assert.equal(sweep.result.noPhone, 1);
  camp.contactPersons = [{ name: '', phone: '12345 / 98765 11111' }];
  await camp.save();
  assert.deepEqual(await sweep(12, '10:10'), []);
  assert.equal(sweep.result.incomplete, 1);
  camp.doctorName = 'Rao';
  await camp.save();
  assert.deepEqual(await sweep(12, '10:15'), ['received -']);
  assert.match(body('received'), /^Good Morning, Team!/);
});

test('nothing is sent while switched off or before Meta approves', async () => {
  assert.deepEqual(await runCampOneSweep({ enabled: false }), { skipped: 'off' });
  await world('file', { only: [] });
  await book(12, '10:00');
  assert.deepEqual(await sweep(12, '10:05'), []);
  assert.equal(sweep.result.notReady.length, 17);
});

test('which messages are due, and when', () => {
  const row = (over = {}, assignedAt = at(10, '10:00')) => recordHcwAssignment(
    { createdAt: at(5, '09:00').toISOString(), ...booking(), ...ASSIGNED, _id: 'x', ...over }, { now: assignedAt });
  const due = (camp, day, time, told) => dueCampOneMessages(camp, at(day, time), told);

  // Message 5
  for (const [time, expected] of [['10:09', false], ['10:10', true], ['10:15', true], ['10:30', false]]) {
    assert.equal(due(row(), 15, time).includes('startSoon'), expected, time);
  }
  assert.ok(!due(row({}, at(15, '09:31')), 15, '10:12').includes('startSoon'), 'assigned under an hour before');
  assert.ok(!due(row({ inTimeSelfieUrl: '/x.jpg' }), 15, '10:12').includes('startSoon'), 'already there');
  assert.ok(due(row({ startTime: '05:00', endTime: '07:00' }), 15, '04:42').includes('startSoon'), 'at any hour');
  const noTime = { startTime: '09:00', startTimeMissing: true };
  assert.ok(!due(row(noTime), 15, '08:42').includes('startSoon'), 'never from a filled-in time');

  // Message 6
  const evening = row({ startTime: '17:00', endTime: '19:30' });
  assert.ok(!due(evening, 15, '21:30').includes('formPending'));
  assert.ok(due(evening, 16, '08:00').includes('formPending'), 'due after 9 PM, so the next morning');
  assert.ok(!due(row({ executorFormStatus: 'submitted' }), 15, '15:30').includes('formPending'));
  assert.ok(!due(row(noTime), 15, '15:30').includes('formPending'));
  assert.ok(due(row(noTime), 16, '08:00').includes('formPending'));
  assert.ok(!due(row(), 17, '10:00').includes('formPending'), 'too old');

  // Day before
  assert.ok(due(row({}, at(14, '06:00')), 14, '10:00').includes('dayBefore'));
  assert.ok(!due(row({}, at(14, '06:01')), 14, '10:05').includes('dayBefore'));

  // Stopped, or already over
  for (const status of ['cancelled', 'rejected']) assert.deepEqual(due(row({ status }), 14, '11:30'), []);
  assert.deepEqual(due({ ...booking({ campDate: '2027-01-11' }), createdAt: at(12, '10:00').toISOString() }, 12, '10:10'), [], 'past camp');
  assert.deepEqual(due(row({ hcwGapOverridePendingApproval: true }), 14, '11:30'), []);
});
