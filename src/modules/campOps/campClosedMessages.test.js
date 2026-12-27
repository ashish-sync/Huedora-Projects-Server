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
import { CampOpsCamp } from './campOps.model.js';
import { applyCampClosure } from './campOps.closure.js';
import { recordHcwAssignment } from './campAccountability.js';
import { clearCampHcwAssignment } from './hcwAssignmentGap.js';
import { dueCoordinatorAlerts } from './campCoordinatorAlerts.js';
import { CAMP_ONE_TEMPLATES } from './campOneTemplates.js';
import { runCampOneSweep } from './campOneMessages.js';
import { contactCancellation, runCampClosedSweep } from './campClosedMessages.js';

const at = (day, time) => new Date(`2027-01-${String(day).padStart(2, '0')}T${time}:00+05:30`);
mock.timers.enable({ apis: ['Date'], now: at(12, '09:00') });
env.campOneMessagesClients = 'all';
test.after(async () => {
  mock.timers.reset();
  await stopBackends();
});

const DOC = readMessages(fs.readFileSync(new URL('../../../docs/whatsapp-centre/04-messages-for-approval.md', import.meta.url), 'utf8'));
const KIND = Object.fromEntries(Object.entries(CAMP_ONE_TEMPLATES).map(([kind, t]) => [t.name, kind]));
const messages = async () => (await findMany('whatsapp_messages', {}, { limit: 200 })).data;

async function world(backend = 'file') {
  mock.timers.setTime(at(1, '09:00').getTime());
  await freshWorld(backend, { sync: false });
  setWhatsAppProviderForTests(createMockProvider({
    templates: Object.values(CAMP_ONE_TEMPLATES).map(({ name }) => (
      { ...toMetaTemplate(DOC.find((m) => m.name === name), primaryClientOrigin()), id: name, status: 'APPROVED', category: 'UTILITY' })),
  }));
  await syncTemplates();
}

let last = [];
async function run(sweep, day, time) {
  mock.timers.setTime(at(day, time).getTime());
  const before = new Set((await messages()).map((m) => m._id));
  const result = await sweep({ now: at(day, time), enabled: true });
  assert.equal(result.failed, 0);
  last = (await messages()).filter((m) => !before.has(m._id));
  return last.map((m) => `${KIND[m.template.name]} ${m.idempotencyKey.split('|').at(-1).slice(-4) || '-'}`).sort();
}
const closedSweep = (day, time) => run(runCampClosedSweep, day, time);
const mainSweep = (day, time) => run(runCampOneSweep, day, time);
const body = (kind) => last.find((m) => KIND[m.template.name] === kind).renderedBody;

const ASHA = { hcwName: 'asha patil', hcwContact: '9876543210' };
const MEENA = { hcwName: 'Meena', hcwContact: '9876500000' };
async function change(camp, day, time, apply, opts = {}) {
  mock.timers.setTime(at(day, time).getTime());
  const before = camp.toObject();
  apply(camp);
  recordHcwAssignment(camp, { before, now: at(day, time), ...opts });
  await camp.save({ clearKeys: ['hcwContactId', 'hcwName', 'hcwContact'] });
  return camp;
}
/** A camp on 15 January at 10:30 AM, given to Asha on the 12th, who has been told about it. */
async function toldCamp(over = {}) {
  mock.timers.setTime(at(12, '10:00').getTime());
  const camp = await CampOpsCamp.create({
    campId: 'CMP-1', clientId: 'c1', clientName: 'Intas', doctorName: 'Dr. RAO', campAddress: '12 MG Road, Pune', city: 'Pune', campDate: '2027-01-15', startTime: '10:30', endTime: '13:30',
    contactPersons: [{ name: 'vikram shah', phone: '98765 11111' }], status: 'approved', lifecycleStage: 'execution', assignmentDecision: 'assign', assignmentStatus: 'Assigned', isDeleted: false, ...over,
  });
  await change(camp, 12, '10:00', (c) => Object.assign(c, ASHA));
  await mainSweep(12, '10:05');
  return camp;
}
const cancel = (camp, day, time, over = {}) => change(camp, day, time, (c) => applyCampClosure(c, {
  closureType: 'Cancelled by Tylo', reasonCategory: 'Resource Issue', subReason: 'hcw_backout', chargeableStatus: 'Non-Chargeable', cancellationSource: 'Call', ...over,
}));
const BY_CLIENT = { closureType: 'Cancelled by Client', reasonCategory: 'Client Decision', subReason: 'client_rescheduled' };
const DETAILS = '*Clinic Date:* Friday, 15 January 2027\n';
const SIGN = '\n\n– Zen, your Tylo Assistant';

test('cancelled by Tylo: 8A with the main reason only, 8C to the HCW, once, and nothing else after', (t) => bothBackends(t, 'tylo', async (backend) => {
  await world(backend);
  const camp = await toldCamp();
  await cancel(camp, 13, '11:00');
  assert.deepEqual(await closedSweep(13, '11:04'), []);
  assert.deepEqual(await closedSweep(13, '11:05'), ['cancelledByTylo -', 'hcwCancelled 3210']);
  assert.equal(body('cancelledByTylo'), `Good Morning, Vikram Shah!\n\nWe are sorry, but we have had to cancel your camp. Here are the details:\n\n*Doctor:* Dr. Rao\n${DETAILS}*Camp Time:* 10:30 AM – 01:30 PM\n*Booking ID:* CMP-1\n*Reason:* Resource Issue\n\nPlease let the doctor's clinic know. To discuss a new date, tap Ask coordinator.${SIGN}`);
  assert.equal(body('hcwCancelled'), `Good Morning, Asha Patil!\n\nYour camp has been cancelled. Please do not travel to the clinic. Here are the details:\n\n*Doctor Name:* Dr. Rao\n${DETAILS}*Clinic Timing:* 10:30 AM – 01:30 PM\n*Clinic Address:* 12 MG Road, Pune\n\nIf you have a question, tap Need help.${SIGN}`);
  assert.deepEqual(await closedSweep(13, '11:06'), []);
  for (const [day, time] of [[14, '10:00'], [14, '11:30'], [15, '10:15'], [15, '15:30']]) assert.deepEqual(await mainSweep(day, time), [], `${day} ${time}`);
}));

test('cancelled or rescheduled by the client: 8B with no apology and no reason, and 8C', async () => {
  await world();
  await cancel(await toldCamp(), 13, '11:00', BY_CLIENT);
  assert.deepEqual(await closedSweep(13, '11:05'), ['cancelledByClient -', 'hcwCancelled 3210']);
  assert.match(body('cancelledByClient'), /^Good Morning, Vikram Shah!\n\nYour camp has been cancelled, as requested by your team\./);
  assert.doesNotMatch(body('cancelledByClient'), /Reason|sorry/);
});

test('bulk bookings: a cancellation is not announced, except to an HCW who already knew about the camp', async () => {
  await world();
  await cancel(await toldCamp({ bulkBooking: true }), 13, '11:00', BY_CLIENT);
  assert.deepEqual(await closedSweep(13, '11:05'), [], 'nobody was told about the camp');

  await world();
  const camp = await toldCamp();
  camp.bulkBooking = true;
  await cancel(camp, 13, '11:00', BY_CLIENT);
  assert.deepEqual(await closedSweep(13, '11:05'), ['hcwCancelled 3210']);
});

test('typed remarks are never sent: Other shows as Others', async () => {
  await world();
  await cancel(await toldCamp(), 13, '11:00', { reasonCategory: 'Other', subReason: 'other_mandatory_remarks', closureRemarks: 'secret note' });
  await closedSweep(13, '11:05');
  assert.match(body('cancelledByTylo'), /\*Reason:\* Others\n/);
  assert.ok(!last.some((m) => m.renderedBody.includes('secret')));
});

test('an HCW who was never told gets nothing', async () => {
  await world();
  const camp = await toldCamp();
  await change(camp, 13, '10:00', (c) => Object.assign(c, MEENA));
  await cancel(camp, 13, '10:02');
  assert.deepEqual(await closedSweep(13, '10:07'), ['cancelledByTylo -', 'hcwCancelled 3210'], 'Asha still thinks she has it; Meena never heard');
});

test('hours: at night it waits, within 3 hours of the start it does not', async () => {
  await world();
  await cancel(await toldCamp(), 13, '22:30');
  assert.deepEqual(await closedSweep(13, '22:40'), []);
  assert.deepEqual(await closedSweep(14, '05:59'), []);
  assert.deepEqual(await closedSweep(14, '06:00'), ['hcwCancelled 3210']);
  assert.deepEqual(await closedSweep(14, '08:00'), ['cancelledByTylo -']);

  await world();
  const early = await toldCamp({ startTime: '07:00', endTime: '09:00' });
  await cancel(early, 15, '04:10');
  assert.deepEqual(await closedSweep(15, '04:11'), ['cancelledByTylo -', 'hcwCancelled 3210']);
});

test('once the camp has started nothing is sent, and the coordinator is told to phone', async () => {
  await world();
  const camp = await toldCamp();
  // Staff may enter an earlier cancellation time; what counts is when Tylo One learned of it.
  await cancel(camp, 15, '10:31', { cancelledAt: at(14, '09:00').toISOString() });
  assert.deepEqual(await closedSweep(15, '10:32'), []);
  assert.deepEqual(dueCoordinatorAlerts(camp.toObject(), at(15, '10:32')).map((a) => a.event), ['cancelledAfterStart']);

  await world();
  const there = await toldCamp({ inTimeSelfieUrl: '/x.jpg' });
  await cancel(there, 15, '10:20');
  assert.deepEqual(await closedSweep(15, '10:21'), [], 'the HCW is already at the clinic');
  assert.deepEqual(dueCoordinatorAlerts(there.toObject(), at(15, '10:21')).map((a) => a.event), ['cancelledAfterStart']);
});

test('cancelled a minute before the start still goes out with the next sweep', async () => {
  await world();
  await cancel(await toldCamp(), 15, '10:29');
  assert.equal((await closedSweep(15, '10:30')).length, 2);
});

test('HCW replaced: 8E to the old one only, with the details they were told', (t) => bothBackends(t, 'replaced', async (backend) => {
  await world(backend);
  const camp = await toldCamp();
  camp.campAddress = '99 New Road, Pune';
  await camp.save();
  await change(camp, 13, '11:00', (c) => Object.assign(c, MEENA));
  assert.deepEqual(await closedSweep(13, '11:05'), ['hcwReleased 3210']);
  assert.equal(body('hcwReleased'), `Good Morning, Asha Patil!\n\nYou are no longer assigned to this camp. Please do not travel to the clinic. Here are the details:\n\n*Doctor Name:* Dr. Rao\n${DETAILS}*Clinic Timing:* 10:30 AM – 01:30 PM\n*Clinic Address:* 12 MG Road, Pune\n\nIf you have a question, tap Need help.${SIGN}`);
  assert.deepEqual(await mainSweep(13, '11:05'), ['campAssigned 0000']);
  await cancel(camp, 13, '12:00');
  assert.deepEqual(await closedSweep(13, '12:05'), ['cancelledByTylo -', 'hcwCancelled 0000'], 'Asha already knows');
}));

test('taken off and given back within minutes: the HCW hears nothing', async () => {
  await world();
  const camp = await toldCamp();
  await change(camp, 13, '11:00', (c) => Object.assign(c, MEENA));
  await change(camp, 13, '11:03', (c) => Object.assign(c, ASHA));
  assert.deepEqual(await closedSweep(13, '11:08'), []);
});

test('an HCW told in a combined schedule is also told, even when it is filed under another camp', async () => {
  await world();
  await toldCamp({ campId: 'CMP-1', startTime: '09:00', endTime: '10:00' });
  const second = await toldCamp({ campId: 'CMP-2', startTime: '15:00', endTime: '16:00' });
  assert.ok((await mainSweep(14, '10:00')).includes('dayBeforeList2 3210'));
  await cancel(second, 14, '12:00');
  assert.ok((await closedSweep(14, '12:05')).includes('hcwCancelled 3210'));
  assert.match(body('hcwCancelled'), /03:00 PM – 04:00 PM/);
});

test('refused requests, and camps nobody should hear about', () => {
  const now = at(12, '10:10');
  const row = (over) => ({ campDate: '2027-01-15', startTime: '10:30', status: 'rejected', closedAt: at(12, '10:00').toISOString(), ...over });
  assert.equal(contactCancellation(row(), now), 'cancelledByTylo');
  assert.equal(contactCancellation(row({ closureSubReason: 'duplicate_request' }), now), null);
  assert.equal(contactCancellation(row({ campDateUnconfirmed: true }), now), null);
  assert.equal(contactCancellation(row({ closedAt: null }), now), null, 'closed before this existed');
  assert.equal(contactCancellation(row({ status: 'approved' }), now), null, 'reopened');
  assert.equal(contactCancellation(row({ campDate: '2027-01-11' }), now), null);
  assert.equal(contactCancellation(row({ campDate: '2027-01-12', startTimeMissing: true }), at(12, '10:01')), 'cancelledByTylo', 'camp day without a time: at once');
});

test('taking the HCW off without a new one is announced too; switched off, nothing is', async () => {
  await world();
  await change(await toldCamp(), 13, '11:00', clearCampHcwAssignment);
  assert.deepEqual(await runCampClosedSweep({ enabled: false }), { skipped: 'off' });
  assert.deepEqual(await closedSweep(13, '11:05'), ['hcwReleased 3210']);
});
