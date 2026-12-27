import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import express from 'express';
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
import { errorHandler } from '../../middleware/error.js';
import campFeedbackRoutes from './campFeedback.routes.js';
import { runCoordinatorAlertSweep } from './campCoordinatorAlerts.js';
import { evaluateRating, feedbackExport, feedbackForCamp, feedbackResults, lowRatingsForDoctors, openFeedbackForm, submitFeedback } from './campFeedback.js';
import { dueFeedback, feedbackVersion, isFeedbackCheckOpen, runCampFeedbackSweep, saveFeedbackCheck, unclearReason } from './campFeedbackMessages.js';
import { CAMP_ONE_TEMPLATES } from './campOneTemplates.js';
import { lateMinutes, leftEarlyMinutes } from './campOutcome.js';
import { CampOpsCamp, CampOpsClientMaster } from './campOps.model.js';
import { applyMarkCompleteTransition } from './campOps.workflow.js';

const at = (day, time) => new Date(`2027-01-${String(day).padStart(2, '0')}T${time}:00+05:30`);
mock.timers.enable({ apis: ['Date'], now: at(15, '14:00') });
env.campOneMessagesClients = 'all';
test.after(async () => {
  mock.timers.reset();
  await stopBackends();
});

const DOC = new Map(readMessages(fs.readFileSync(new URL('../../../docs/whatsapp-centre/04-messages-for-approval.md', import.meta.url), 'utf8')).map((m) => [m.name, m]));
const KINDS = ['feedbackSmooth', 'feedbackLate', 'feedbackProblem', 'feedbackNeutral'];
const KIND = Object.fromEntries(KINDS.map((kind) => [CAMP_ONE_TEMPLATES[kind].name, kind]));

async function world(backend, { status = 'APPROVED' } = {}) {
  mock.timers.setTime(at(15, '14:00').getTime());
  await freshWorld(backend, { sync: false });
  setWhatsAppProviderForTests(createMockProvider({
    templates: KINDS.map((kind) => {
      const { name } = CAMP_ONE_TEMPLATES[kind];
      return { ...toMetaTemplate(DOC.get(name), primaryClientOrigin()), id: name, status, category: 'UTILITY' };
    }),
  }));
  await syncTemplates();
  await User.create({ fullName: 'Priya', email: 'priya@t.test', phone: '9876500001', systemRole: 'User' });
  await CampOpsClientMaster.create({ clientId: 'c1', clientName: 'Intas', assignedUserEmails: ['priya@t.test'] });
}

const row = (over = {}) => ({
  campId: 'CMP-1', clientId: 'c1', clientName: 'Intas', campaignType: 'Aleron', campaignName: 'BMD', doctorName: 'Dr. RAO', campDate: '2027-01-15',
  startTime: '10:30', endTime: '13:30', inTime: '10:30', outTime: '13:30', actualPatients: 42, anyEscalation: 'No Escalation', chargeableStatus: 'Chargeable',
  contactPersons: [{ name: 'vikram shah', phone: '98765 11111' }], hcwContactId: 'h1', hcwName: 'Asha', status: 'executed',
  markedCompleteAt: at(15, '14:00').toISOString(), isDeleted: false, ...over,
});
const messages = async () => (await findMany('whatsapp_messages', {}, { limit: 200 })).data;
const alerts = async () => (await Notification.find({ type: 'CAMP_COORDINATOR_ALERT' })).map((n) => n.meta.event).sort();

async function sweep(day, time) {
  mock.timers.setTime(at(day, time).getTime());
  const before = new Set((await messages()).map((m) => m._id));
  const result = await runCampFeedbackSweep({ now: at(day, time), enabled: true });
  assert.equal(result.failed, 0);
  sweep.last = (await messages()).filter((m) => !before.has(m._id));
  return sweep.last.map((m) => `${KIND[m.template.name]} ${m.idempotencyKey.split('|')[1]}`).sort();
}
const visible = async (ids) => new Map((await CampOpsCamp.find({ _id: { $in: ids } })).map((camp) => [String(camp._id), camp]));
const tokenOf = (message) => message.template.linkButton.value;
const STARS = { punctuality: 5, behaviour: 4, knowledge: 4, equipment: 5, overall: 4 };

test('which version a camp gets', () => {
  const version = (over) => feedbackVersion(row(over));
  assert.equal(version(), 'feedbackSmooth');
  assert.equal(version({ inTime: '10:45' }), 'feedbackSmooth', '15 minutes is not late');
  assert.equal(version({ inTime: '10:46' }), 'feedbackLate');
  assert.equal(version({ inTime: '10:55', startTimeMissing: true }), 'feedbackSmooth', 'a filled-in start time proves nothing');
  assert.equal(version({ actualPatients: 0 }), 'feedbackNeutral');
  assert.equal(version({ actualPatients: 1 }), 'feedbackNeutral');
  for (const problem of ['HCW Backout', 'HCW Unavailability', 'Device / Inventory Issue', 'Grooming & Knowledge', 'SOP Not Followed']) {
    assert.equal(version({ anyEscalation: problem, inTime: '11:30' }), 'feedbackProblem', problem);
  }
  for (const other of ['Request Issue', 'Delayed Confirmation', 'Onboarding & Training']) {
    assert.equal(version({ anyEscalation: other, chargeableStatus: 'Partial' }), 'feedbackSmooth', other);
    assert.equal(version({ anyEscalation: other, inTime: '11:00' }), 'feedbackLate', other);
  }
  assert.equal(version({ anyEscalation: 'Punctuality Related', inTime: '10:40' }), 'feedbackLate');
  assert.equal(version({ anyEscalation: 'Punctuality Related' }), 'feedbackProblem');
  assert.equal(version({ feedbackCheck: { result: 'problem' }, inTime: '11:00' }), 'feedbackProblem');
});

test('late and early are counted across midnight', () => {
  assert.equal(lateMinutes({ startTime: '23:50', inTime: '00:20' }), 30);
  assert.equal(lateMinutes({ startTime: '10:00', inTime: '' }), 0);
  assert.equal(leftEarlyMinutes({ startTime: '20:00', endTime: '00:30', outTime: '23:50' }), 40);
  assert.equal(leftEarlyMinutes({ startTime: '10:00', endTime: '13:00', outTime: '13:20' }), 0);
});

test('unclear camps wait for the coordinator until 12 noon the next day', () => {
  const unclear = (over) => row({ chargeableStatus: 'Partial', ...over });
  assert.match(unclearReason(unclear()), /marked Partial/);
  assert.match(unclearReason(row({ outTime: '12:59' })), /left 31 minutes early/);
  assert.equal(unclearReason(row({ outTime: '13:00' })), '');
  assert.equal(isFeedbackCheckOpen(unclear(), at(15, '15:00')), true);
  assert.equal(dueFeedback(unclear(), at(16, '11:59')), null);
  assert.equal(dueFeedback(unclear(), at(16, '12:00')), 'feedbackNeutral');
  assert.equal(isFeedbackCheckOpen(unclear(), at(16, '12:00')), false);
  assert.equal(dueFeedback(unclear({ inTime: '11:00' }), at(16, '12:00')), 'feedbackLate');
  const settled = unclear({ feedbackCheck: { result: 'ok' } });
  assert.equal(dueFeedback(settled, at(15, '15:00')), null, 'the answer does not send it a day early');
  assert.equal(dueFeedback(settled, at(16, '10:00')), 'feedbackSmooth');
  assert.equal(dueFeedback(unclear({ anyEscalation: 'SOP Not Followed' }), at(16, '10:00')), 'feedbackProblem', 'recording a problem settles it');
});

test('only camps marked complete, on the day after the camp, from 10 AM', () => {
  assert.equal(dueFeedback(row(), at(15, '14:05')), null, 'never on the camp day');
  assert.equal(dueFeedback(row(), at(16, '09:59')), null);
  assert.equal(dueFeedback(row(), at(16, '10:00')), 'feedbackSmooth');
  assert.equal(dueFeedback(row({ bulkBooking: true }), at(16, '10:00')), 'feedbackSmooth', 'a bulk booking is asked about too');
  assert.equal(dueFeedback(row(), at(16, '19:59')), 'feedbackSmooth');
  assert.equal(dueFeedback(row(), at(16, '20:00')), null);
  assert.equal(dueFeedback(row(), at(17, '10:00')), null, 'never after the next day');
  const completed = (day, time) => row({ markedCompleteAt: at(day, time).toISOString() });
  assert.equal(dueFeedback(completed(16, '10:00'), at(16, '10:04')), null);
  assert.equal(dueFeedback(completed(16, '10:00'), at(16, '10:05')), 'feedbackSmooth', 'completed just in time');
  assert.equal(dueFeedback(completed(16, '10:01'), at(16, '10:10')), null, 'completed after 10 AM');
  assert.equal(isFeedbackCheckOpen({ ...completed(16, '10:01'), chargeableStatus: 'Partial' }, at(16, '10:10')), false, 'and nothing to ask the coordinator');
  assert.equal(dueFeedback(completed(17, '09:00'), at(17, '10:00')), null);
  assert.equal(dueFeedback(row({ campDate: '2027-01-31', markedCompleteAt: at(31, '14:00').toISOString() }), new Date('2027-02-01T10:00:00+05:30')), 'feedbackSmooth');
  assert.equal(dueFeedback(row({ markedCompleteAt: null }), at(16, '10:00')), null, 'not marked complete');
  assert.equal(dueFeedback(row({ status: 'cancelled' }), at(16, '10:00')), null);
});

test('Mark Complete records when', () => {
  mock.timers.setTime(at(15, '14:00').getTime());
  const camp = {
    ...row({ status: 'approved', markedCompleteAt: null }), lifecycleStage: 'execution', executionStatus: 'Marked Executed', attire: 'No Issues', kmRoundTrip: 5, rxCount: 1,
    executionDocuments: [{ docType: 'doctor_form' }, { docType: 'patient_form' }],
  };
  applyMarkCompleteTransition(camp, []);
  assert.equal(camp.status, 'executed');
  assert.equal(camp.markedCompleteAt, at(15, '14:00').toISOString());
});

test('sent once, answered once, low stars alert the coordinator', (t) => bothBackends(t, 'whole', async (backend) => {
  await world(backend);
  const camp = await CampOpsCamp.create(row({ inTime: '10:55' }));
  assert.deepEqual(await sweep(16, '10:00'), [`feedbackLate ${camp._id}`]);
  assert.equal(sweep.last[0].renderedBody, 'Good Morning, Vikram Shah!\n\nYour camp has been completed. We know our Health Care Worker reached 25 minutes late, and we are sorry for the delay. We hope the rest of the camp went smoothly.\n\n*Doctor:* Dr. Rao\n*Clinic Date:* Friday, 15 January 2027\n*Booking ID:* CMP-1\n\nPlease rate the service at this camp. It takes less than a minute.\n\n– Zen, your Tylo Assistant');
  const token = tokenOf(sweep.last[0]);
  assert.match(token, /^[\w-]{16}$/);
  assert.deepEqual(await sweep(16, '10:05'), []);

  assert.deepEqual(await openFeedbackForm(token), { status: 'open', camp: { doctorName: 'Rao', date: 'Friday, 15 January 2027', bookingId: 'CMP-1' } });
  await assert.rejects(openFeedbackForm('wrong-token'), { code: 'LINK_INVALID' });
  for (const bad of [undefined, {}, { ratings: { ...STARS, overall: 6 } }, { ratings: { ...STARS, overall: '4' } }, { ratings: { ...STARS, overall: null } }]) {
    await assert.rejects(submitFeedback(token, bad), { code: 'VALIDATION_ERROR' });
  }
  const answer = { ratings: { ...STARS, punctuality: 2, extra: 9 }, comment: ' Came late\n', name: 'Vikram' };
  const both = await Promise.allSettled([submitFeedback(token, answer), submitFeedback(token, answer)]);
  assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(both.find((r) => r.reason).reason.code, 'ALREADY_ANSWERED');
  assert.equal((await openFeedbackForm(token)).status, 'answered');

  // The route raises the alert at once; the sweep makes up for one that was missed.
  assert.deepEqual(await alerts(), []);
  await sweep(16, '10:10');
  await sweep(16, '10:15');
  assert.deepEqual(await alerts(), ['lowRating']);
  assert.match((await Notification.find({}))[0].title, /Punctuality 2 stars$/);
  const saved = await feedbackForCamp(String(camp._id));
  assert.deepEqual(saved.ratings, { ...STARS, punctuality: 2 });
  assert.equal(saved.comment, 'Came late');
  assert.equal(saved.contactPhone.slice(-10), '9876511111');
  assert.equal('tokenSealed' in saved || 'tokenHash' in saved, false);
}));

test('the link stops after 7 days, or when the camp is cancelled', (t) => bothBackends(t, 'expiry', async (backend) => {
  await world(backend);
  const camp = await CampOpsCamp.create(row());
  await sweep(16, '10:00');
  const token = tokenOf(sweep.last[0]);
  assert.equal((await openFeedbackForm(token, at(23, '09:55'))).status, 'open');
  await assert.rejects(openFeedbackForm(token, at(23, '10:05')), { code: 'LINK_EXPIRED' });
  await assert.rejects(submitFeedback(token, { ratings: STARS }, at(23, '10:05')), { code: 'LINK_EXPIRED' });
  camp.status = 'cancelled';
  await camp.save();
  await assert.rejects(openFeedbackForm(token), { code: 'LINK_INVALID' });
}));

test('several camps for one person: one request for each', (t) => bothBackends(t, 'each', async (backend) => {
  await world(backend);
  const camps = [];
  for (const campId of ['CMP-1', 'CMP-2', 'CMP-3']) camps.push(await CampOpsCamp.create(row({ campId })));
  const today = await CampOpsCamp.create(row({ campId: 'CMP-4', campDate: '2027-01-16', markedCompleteAt: at(16, '09:00').toISOString() }));
  assert.deepEqual(await sweep(15, '14:05'), []);
  assert.deepEqual(await sweep(16, '10:00'), camps.map((camp) => `feedbackSmooth ${camp._id}`).sort());
  assert.equal(new Set(sweep.last.map(tokenOf)).size, 3, 'each with its own link');
  assert.deepEqual(await sweep(16, '10:05'), []);
  assert.deepEqual(await sweep(17, '10:00'), [`feedbackSmooth ${today._id}`]);
  assert.deepEqual(await sweep(18, '10:00'), []);
}));

test('a recorded problem: the coordinator hears at once, the client the next day', (t) => bothBackends(t, 'problem', async (backend) => {
  await world(backend);
  const camp = await CampOpsCamp.create(row({ anyEscalation: 'HCW Backout' }));
  assert.deepEqual(await sweep(15, '14:05'), []);
  assert.deepEqual(await alerts(), ['problemCamp']);
  assert.deepEqual(await sweep(16, '10:00'), [`feedbackProblem ${camp._id}`]);
  assert.deepEqual(await alerts(), ['problemCamp'], 'once');
}));

test('unclear: the coordinator is asked once, and "Had a problem" sends the apology', (t) => bothBackends(t, 'confirm', async (backend) => {
  await world(backend);
  const camp = await CampOpsCamp.create(row({ chargeableStatus: 'Non-Chargeable' }));
  assert.deepEqual(await sweep(15, '14:05'), []);
  assert.deepEqual(await sweep(15, '14:10'), []);
  assert.deepEqual(await alerts(), ['confirmFeedback']);
  await saveFeedbackCheck(camp.toObject(), { result: 'problem', actor: { email: 'priya@t.test' } });
  assert.deepEqual(await sweep(15, '15:00'), []);
  assert.deepEqual(await alerts(), ['confirmFeedback', 'problemCamp']);
  assert.deepEqual(await sweep(16, '10:00'), [`feedbackProblem ${camp._id}`]);
  assert.match(sweep.last[0].renderedBody, /did not go as planned.*Your coordinator has been informed/);
  assert.deepEqual(await alerts(), ['confirmFeedback', 'problemCamp']);
}));

test('nothing without approval or a number', (t) => bothBackends(t, 'not ready', async (backend) => {
  await world(backend, { status: 'PENDING' });
  await CampOpsCamp.create(row());
  assert.deepEqual(await sweep(16, '10:00'), [], 'not approved by Meta yet');
  assert.equal((await findMany('camp_ops_feedback', {})).data.length, 0, 'so it can still go later');
  await world(backend);
  await CampOpsCamp.create(row({ contactPersons: [], fieldPersonPhone: '' }));
  assert.deepEqual(await sweep(16, '10:00'), []);
  assert.equal((await findMany('camp_ops_feedback', {})).data.length, 0);
  assert.deepEqual(await runCampFeedbackSweep({ now: at(16, '10:00'), enabled: false }), { skipped: 'off' });
}));

test('averages cover only the camps this person may see', (t) => bothBackends(t, 'results', async (backend) => {
  await world(backend);
  const ids = [];
  for (const [i, over] of [{}, { hcwContactId: 'h2', hcwName: 'Meena' }, { clientId: 'c2', clientName: 'Sun' }].entries()) {
    const camp = await CampOpsCamp.create(row({ campId: `CMP-${i}`, contactPersons: [{ name: 'A', phone: `987651111${i}` }], ...over }));
    ids.push(String(camp._id));
  }
  await sweep(16, '10:00');
  const token = new Map(sweep.last.map((m) => [m.idempotencyKey.split('|')[1], tokenOf(m)]));
  await submitFeedback(token.get(ids[0]), { ratings: STARS });
  await submitFeedback(token.get(ids[1]), { ratings: { ...STARS, overall: 1 } });
  const all = await feedbackResults({ visible });
  assert.deepEqual([all.asked, all.answered, all.averages.overall], [3, 2, 2.5]);
  assert.deepEqual(all.byHcw.map((g) => [g.name, g.averages.overall]), [['Meena', 1], ['Asha', 4]]);
  assert.deepEqual(all.byProgramme.map((g) => [g.name, g.responses]), [['Intas · Aleron · BMD', 2]]);
  const some = await feedbackResults({ visible: async () => visible([ids[0]]) });
  assert.deepEqual([some.asked, some.responses.length, some.responses[0].id], [1, 1, ids[0]]);
  assert.equal((await feedbackResults({ dateFrom: '2027-01-16', visible })).asked, 0);
  assert.deepEqual(all.clients, ['Intas', 'Sun']);
  const sun = await feedbackResults({ client: 'Sun', visible });
  assert.deepEqual([sun.asked, sun.answered, sun.clients.length], [1, 0, 2]);

  const { headers, rows } = await feedbackExport({ visible }, at(16, '12:00'));
  const cell = (campId, header) => rows.find((r) => r[0] === campId)[headers.indexOf(header)];
  assert.equal(rows.length, 3, 'unanswered ones too');
  assert.ok(rows.every((r) => r.length === headers.length));
  assert.deepEqual(['Camp Date', 'Doctor', 'HCW', 'Status', 'Overall experience', 'Low Rating'].map((h) => cell('CMP-1', h)), ['15-01-2027', 'Rao', 'Meena', 'Answered', 1, 'Yes']);
  assert.deepEqual(['Status', 'Overall experience', 'Low Rating'].map((h) => cell('CMP-2', h)), ['Waiting for answer', '', '']);
  assert.equal(cell('CMP-0', 'Low Rating'), 'No');
  assert.equal((await feedbackExport({ client: 'Sun', visible })).rows.length, 1);
  await assert.rejects(feedbackExport({ dateFrom: '2027-01-16', visible }), { code: 'NOT_FOUND' });
  const by = { id: 'u1', name: 'Admin One' };
  const refused = (id, body) => assert.rejects(evaluateRating(id, body, by), (err) => [400, 404].includes(err.statusCode ?? err.status));
  await refused(ids[1], { rating: 'punctuality', result: 'valid' }); // 5 stars
  await refused(ids[1], { rating: 'overall', result: 'notValid', note: ' ' });
  await refused(ids[1], { rating: 'overall', result: 'constructor' });
  await refused(ids[1], { rating: '__proto__', result: 'valid' });
  await refused(ids[2], { rating: 'overall', result: 'valid' }); // not answered
  const { feedback } = await evaluateRating(ids[1], { rating: 'overall', result: 'notValid', note: 'HCW reached early' }, by);
  assert.deepEqual([feedback.ratings.overall, feedback.evaluations.overall.result, feedback.evaluations.overall.byName], [1, 'notValid', 'Admin One']);
  const after = await feedbackResults({ visible });
  assert.equal(after.averages.overall, 2.5, 'averages keep the client’s stars');
  assert.deepEqual(after.responses.find((r) => r.id === ids[1]).arrival, { startTime: '10:30', inTime: '10:30', minutes: 0 });
  assert.equal((await feedbackExport({ ids: [ids[1]], visible })).rows[0].at(-1), 'Overall experience: Not valid (HCW reached early)');
  assert.ok(!(await evaluateRating(ids[1], { rating: 'overall', result: '' }, by)).feedback.evaluations.overall);

  assert.deepEqual((await feedbackResults({ search: 'meena', visible })).responses.map((r) => r.id), [ids[1]]);
  assert.equal((await feedbackResults({ search: 'RAO', visible })).asked, 3, 'the doctor’s name too');
  assert.deepEqual((await feedbackExport({ ids: [ids[0]], visible })).rows.map((r) => r[0]), ['CMP-0']);
}));

test('over the web: the answer is saved and the coordinator alerted at once', (t) => bothBackends(t, 'route', async (backend) => {
  await world(backend);
  await CampOpsCamp.create(row());
  await sweep(16, '10:00');
  const app = express().use(express.json()).use('/f', campFeedbackRoutes).use(errorHandler);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const url = `http://127.0.0.1:${server.address().port}/f/${tokenOf(sweep.last[0])}`;
    assert.equal((await fetch(url)).headers.get('cache-control'), 'no-store');
    const post = (body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({ ratings: {} })).status, 400);
    const sent = await post({ ratings: { ...STARS, overall: 1 } });
    assert.equal(sent.status, 200);
    assert.equal('ratings' in (await sent.json()).data, false);
    assert.deepEqual(await alerts(), ['lowRating']);
    assert.equal((await post({ ratings: STARS })).status, 409);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}));

test('a low rating marks the doctor’s next camps, until a better answer', (t) => bothBackends(t, 'low doctor', async (backend) => {
  await world(backend);
  const answer = async (day, camp, stars) => {
    await sweep(day, '10:00');
    const message = sweep.last.find((m) => m.idempotencyKey.includes(String(camp._id)));
    await submitFeedback(tokenOf(message), { ratings: { ...STARS, ...stars }, comment: 'Came late' }, at(day, '10:30'));
  };
  const next = (over = {}) => row({ status: 'approved', markedCompleteAt: null, campDate: '2027-01-20', city: 'Pune', doctorCode: 'D1', ...over });
  const isMarked = async (over) => (await lowRatingsForDoctors([{ _id: 'new', ...next(over) }])).size === 1;

  await answer(16, await CampOpsCamp.create(row({ city: 'Pune', doctorCode: 'D1' })), { punctuality: 2 });
  assert.equal(await isMarked(), true);
  const [found] = [...(await lowRatingsForDoctors([{ _id: 'new', ...next() }])).values()];
  assert.deepEqual([found.campId, found.what, 'comment' in found], ['CMP-1', 'Punctuality 2 stars', false]);
  assert.equal(await isMarked({ doctorName: 'rao ' }), true, 'however the name is written');
  assert.equal(await isMarked({ doctorCode: '' }), true, 'no code: same name and city');
  assert.equal(await isMarked({ doctorCode: '', city: 'Delhi' }), false);
  assert.equal(await isMarked({ doctorCode: 'D2' }), false, 'another doctor with this name');
  assert.equal(await isMarked({ doctorName: 'Dr. Shah' }), false);
  assert.equal(await isMarked({ clientId: 'c2' }), false, 'another client');
  for (const status of ['executed', 'cancelled']) assert.equal(await isMarked({ status }), false, status);

  // The coordinator is told once when the new camp is booked, before it takes place.
  mock.timers.setTime(at(17, '11:00').getTime());
  await CampOpsCamp.create(next({ campId: 'CMP-2' }));
  for (const time of ['11:06', '11:11']) {
    mock.timers.setTime(at(17, time).getTime());
    assert.equal((await runCoordinatorAlertSweep({ now: at(17, time), enabled: true })).failed, 0);
  }
  const told = (await Notification.find({ type: 'CAMP_COORDINATOR_ALERT' })).filter((n) => n.meta.event === 'lowRatedDoctor');
  assert.equal(told.length, 1);
  assert.match(told[0].title, /^CMP-2: Doctor’s last camp CMP-1 got a low rating: Punctuality 2 stars$/);

  await answer(19, await CampOpsCamp.create(row({ campId: 'CMP-3', city: 'Pune', doctorCode: 'D1', campDate: '2027-01-18', markedCompleteAt: at(18, '14:00').toISOString() })), {});
  assert.equal(await isMarked(), false, 'a better answer clears it');
}));
