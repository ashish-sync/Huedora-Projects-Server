import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'http';
import express from 'express';
import sharp from 'sharp';
import XLSX from 'xlsx';
import jwt from 'jsonwebtoken';
import { freshWorld, stopBackends } from '../whatsapp/testing/harness.js';
import { env } from '../../config/env.js';
import { uploadDir } from '../../config/paths.js';
import { errorHandler } from '../../middleware/error.js';
import { flushAuditQueue } from '../../utils/audit.js';
import { AuditLog } from '../audit/audit.model.js';
import { installRecordChangeTracking, setRecordTrackingForTests } from '../audit/recordChanges.js';
import { requestContextMiddleware } from '../../utils/requestContext.js';
import { FormMaster } from '../forms/form.model.js';
import { User } from '../users/user.model.js';
import { findMany, insertIfAbsent } from '../whatsapp/whatsapp.atomic.js';
import { updateSettings } from '../whatsapp/whatsapp.model.js';
import { CampOpsCamp, CampOpsCampPatient, CampOpsClient, CampOpsClientMaster, CampOpsConsent } from './campOps.model.js';
import { createOrRefreshExecutionInvite } from './campExecute.service.js';
import campOpsRoutes from './campOps.routes.js';
import campExecuteRoutes from './campExecute.routes.js';
import { campConsentRoutes } from './campConsent.routes.js';

let server;
let base;
let link;
let camp;
let staff = '';

async function call(method, route, body) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${staff}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const hcw = (method, route, body) => call(method, `/camp-execute/${link}${route}`, body);

test.before(async () => {
  // The automatic change log runs in the real app, so it runs here too.
  installRecordChangeTracking();
  setRecordTrackingForTests(true);
  const app = express();
  app.use(requestContextMiddleware);
  app.use(express.json());
  app.use('/camp-ops', campOpsRoutes);
  app.use('/camp-execute', campExecuteRoutes);
  app.use('/camp-consent', campConsentRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  server?.close();
  await stopBackends();
});

async function signIn(systemRole) {
  const user = await User.create({
    email: `${systemRole}@tylo.local`, username: `${systemRole}@tylo.local`, fullName: systemRole, passwordHash: 'x',
    isActive: true, tokenVersion: 0, roleIds: [], systemRole, grantedPermissions: ['*'],
  });
  staff = jwt.sign({ sub: String(user._id), email: user.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
}

async function setUp({ digitalConsent = true, form = false, whatsappOn = true } = {}) {
  await freshWorld('file', { enabled: whatsappOn });
  staff = '';
  const client = await CampOpsClient.create({ name: 'Demo Pharma', code: 'DEMO' });
  const formRow = form ? await FormMaster.create({
    name: 'BMD tests', code: 'BMD_T', category: 'HCW_ACTIVITY', fields: [
      { key: 'inTime', label: 'In Time', type: 'time', required: true },
      { key: 'tscore', label: 'T-score', type: 'number', required: true, min: -6, max: 6 },
      { key: 'photo', label: 'Photo', type: 'image', required: true },
    ],
  }) : null;
  await CampOpsClientMaster.create({
    clientId: String(client._id), clientName: client.name, programName: 'Bone Health', campName: 'BMD', isActive: true,
    isDeleted: false, digitalConsent, activityFormMasterId: formRow ? String(formRow._id) : null,
  });
  camp = await CampOpsCamp.create({
    campId: 'CON-1', clientId: String(client._id), clientName: client.name, campaignType: 'Bone Health', campaignName: 'BMD',
    doctorName: 'Rao', clinicName: 'City Clinic', state: 'Maharashtra', campDate: new Date().toISOString().slice(0, 10), startTime: '09:00',
    status: 'approved', lifecycleStage: 'execution', assignmentDecision: 'assign', assignmentStatus: 'Assigned',
    hcwName: 'Ravi', hcwContact: '9876543210', isDeleted: false,
  });
  link = (await createOrRefreshExecutionInvite(camp, {})).token;
}

/** The private link from the latest WhatsApp message. */
async function sentLinks() {
  const rows = (await findMany('whatsapp_messages', {}, { sort: { createdAt: 1 } })).rows
    || (await findMany('whatsapp_messages', {})).data;
  return rows.map((row) => row.template.params[1].split('/consent/')[1]);
}
async function linkOf(consentId) {
  const { hashExecutionToken } = await import('./campExecute.service.js');
  const row = await CampOpsConsent.findOne({ _id: consentId });
  return (await sentLinks()).find((token) => hashExecutionToken(token) === row.tokenHash);
}
async function giveCode(consentId) {
  const res = await call('POST', `/camp-consent/${await linkOf(consentId)}/answer`, { agree: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.data.code, /^\d{6}$/);
  return res.body.data.code;
}
async function doctorConsented() {
  const res = await hcw('POST', '/consents', { role: 'doctor', name: 'Dr Rao', mobile: '9812345670' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { id } = res.body.data.fieldConsent.campConsent;
  const done = await hcw('POST', `/consents/${id}/verify`, { code: await giveCode(id) });
  assert.equal(done.body.data.fieldConsent.campConsent.status, 'verified');
  return id;
}

test('a programme without the switch keeps the old page and typed patient count', async () => {
  await setUp({ digitalConsent: false });
  const open = await hcw('GET', '');
  assert.deepEqual(open.body.data.fieldConsent, { enabled: false });
  assert.equal((await hcw('POST', '/consents', { role: 'doctor', name: 'A', mobile: '9812345670' })).status, 409);
  const draft = await hcw('PUT', '/draft', { patientsScreened: 12 });
  assert.equal(draft.body.data.form.patientsScreened, 12);
  const submit = await hcw('POST', '/submit', {});
  assert.doesNotMatch(JSON.stringify(submit.body), /consent/i);
});

test('full flow: doctor code, patient code, test values, then the count is taken from entries', async () => {
  await setUp({ form: true });
  let res = await hcw('GET', '');
  assert.deepEqual(res.body.data.fieldConsent.testFields.map((f) => f.key), ['tscore'], 'attendance and upload fields are not test values');

  res = await hcw('POST', '/patients', { age: 40, gender: 'Female', mobile: '9811111111' });
  assert.equal(res.body.error.code, 'CAMP_CONSENT_NEEDED');
  await doctorConsented();

  res = await hcw('POST', '/patients', { age: 40, gender: 'Female', mobile: '9811111111' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [patient] = res.body.data.fieldConsent.patients;
  assert.equal(patient.consent.status, 'sent');

  res = await hcw('PUT', `/patients/${patient.id}/tests`, { values: { tscore: -1.2 } });
  assert.equal(res.body.error.code, 'PATIENT_CONSENT_NEEDED', 'no health data before consent');

  res = await hcw('POST', '/submit', { productCount: 0 });
  assert.match(res.body.error.message, /Finish or remove patient 1/);

  const code = await giveCode(patient.consent.id);
  const page = JSON.stringify((await hcw('GET', '')).body);
  assert.ok(!page.includes(code), 'the worker page never carries the code');
  assert.ok(!page.includes('9811111111'), 'nor the full number');
  assert.ok(!page.includes('/consent/'), 'nor the private link');
  await hcw('POST', `/consents/${patient.consent.id}/verify`, { code });

  assert.equal((await hcw('PUT', `/patients/${patient.id}/tests`, { values: { tscore: 40 } })).status, 400, 'form limits apply');
  res = await hcw('PUT', `/patients/${patient.id}/tests`, { values: { tscore: -1.2 } });
  assert.equal(res.body.data.fieldConsent.patients[0].complete, true);
  assert.equal(res.body.data.form.patientsScreened, 1);
  res = await hcw('PUT', '/draft', { patientsScreened: 99 });
  assert.equal(res.body.data.form.patientsScreened, 1, 'a typed count cannot replace the entries');

  res = await hcw('POST', '/submit', { productCount: 0 });
  assert.doesNotMatch(JSON.stringify(res.body.error), /consent|patient \d/i, 'only the older checks are left');

  await flushAuditQueue();
  const log = JSON.stringify(await AuditLog.find({}));
  assert.ok(log.includes('consent_verify'));
  for (const secret of [code, '9811111111', '-1.2']) assert.ok(!log.includes(secret), `Activity Log must not hold ${secret}`);
  const messages = JSON.stringify((await findMany('whatsapp_messages', {})));
  assert.ok(!messages.includes(code), 'the code is not in WhatsApp history');
});

test('a code cannot be guessed, used before agreeing, or reused after a new link', async () => {
  await setUp();
  let res = await hcw('POST', '/consents', { role: 'fmr', name: 'Asha', mobile: '9812345670' });
  const { id } = res.body.data.fieldConsent.campConsent;
  assert.equal((await hcw('POST', `/consents/${id}/resend`)).status, 429, 'short wait between sends');
  const oldLink = await linkOf(id);
  const oldCode = await giveCode(id);
  const wrong = oldCode === '000000' ? '000001' : '000000';
  for (let i = 0; i < 5; i += 1) assert.equal((await hcw('POST', `/consents/${id}/verify`, { code: wrong })).status, 400);
  assert.equal((await hcw('POST', `/consents/${id}/verify`, { code: oldCode })).status, 429, 'locked after 5 wrong codes');

  const row = await CampOpsConsent.findOne({ _id: id });
  row.lastSentAt = new Date(Date.now() - 60_000).toISOString();
  await row.save();
  assert.equal((await hcw('POST', `/consents/${id}/resend`)).status, 200);
  assert.equal((await call('GET', `/camp-consent/${oldLink}`)).status, 404, 'the earlier link stops');
  assert.equal((await hcw('POST', `/consents/${id}/verify`, { code: oldCode })).status, 400);
  const fresh = await giveCode(id);
  res = await hcw('POST', `/consents/${id}/verify`, { code: fresh });
  assert.equal(res.body.data.fieldConsent.campConsent.status, 'verified');
  assert.equal((await call('POST', `/camp-consent/${await linkOf(id)}/answer`, { agree: false })).status, 409, 'recorded consent is not changed by the old page');
});

test('a refusal cannot be turned into paper consent; another person can be asked', async () => {
  await setUp();
  let res = await hcw('POST', '/consents', { role: 'doctor', name: 'Dr Rao', mobile: '9812345670' });
  const { id } = res.body.data.fieldConsent.campConsent;
  await call('POST', `/camp-consent/${await linkOf(id)}/answer`, { agree: false });
  assert.equal((await hcw('POST', `/consents/${id}/paper`, { reason: 'No phone' })).status, 409);
  assert.equal((await hcw('POST', `/consents/${id}/resend`)).status, 409);
  res = await hcw('POST', '/consents', { role: 'fmr', name: 'Asha', mobile: '9812345671' });
  assert.equal(res.body.data.fieldConsent.campConsent.role, 'fmr');
});

/** The same doctor's next camp; the calls below then use its link. */
async function nextCamp(changes = {}) {
  const { _id, ...copy } = camp.toObject();
  camp = await CampOpsCamp.create({ ...copy, campId: `CON-${Math.random()}`, ...changes });
  link = (await createOrRefreshExecutionInvite(camp, {})).token;
}
const askDoctor = async (body = {}) => {
  const res = await hcw('POST', '/consents', { role: 'doctor', name: 'Dr Rao', mobile: '9812345670', ...body });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data.fieldConsent.campConsent;
};

test('yearly consent: the same doctor is not asked again for the same client, and is told each time', async () => {
  await setUp();
  const first = await doctorConsented();
  const row = await CampOpsConsent.findOne({ _id: first });
  assert.match(JSON.stringify(row.textShown), /Demo Pharma.*12 months/);
  assert.ok(!JSON.stringify(row).includes('9812345670'), 'the number is never stored readable');
  const { unsealExecutionToken } = await import('./campExecute.service.js');
  assert.deepEqual([row.name, unsealExecutionToken(row.mobileSealed).slice(-10), row.state, row.agreedAt.slice(0, 10)], ['Rao', '9812345670', 'Maharashtra', new Date().toISOString().slice(0, 10)]);
  const firstCampId = camp.campId;

  await nextCamp({ doctorName: 'DR. RAO' });
  const reused = await askDoctor();
  assert.equal(reused.status, 'on_record');
  assert.match(reused.validTill, /^\d{2}-\d{2}-\d{4}$/);
  const messages = (await findMany('whatsapp_messages', {})).data;
  assert.equal(messages.filter((m) => m.template.name === 'camp_consent_on_record').length, 1);
  assert.equal((await hcw('POST', '/patients', { age: 40, gender: 'Female', mobile: '9811111111' })).body.data.fieldConsent.patients[0].consent.status, 'sent', 'patients are still asked');
  assert.equal((await hcw('POST', `/consents/${reused.id}/resend`)).status, 409);
  await signIn('Admin');
  const summary = (await call('GET', `/camp-ops/camps/${camp._id}/consent-summary`)).body.data;
  assert.deepEqual([summary.campConsent.fromCampId, summary.campConsent.yearly], [firstCampId, true]);

  // Reusing never extends the year.
  assert.equal((await CampOpsConsent.findOne({ _id: reused.id })).validUntil, row.validUntil);
  row.validUntil = new Date(Date.now() - 1000).toISOString();
  await row.save();
  await nextCamp();
  assert.equal((await askDoctor()).status, 'sent', 'asked again after 12 months');
});

test('yearly consent does not cover another client, doctor, number, person or paper consent', async () => {
  await setUp();
  await doctorConsented();
  const same = camp.toObject();
  const other = await CampOpsClient.create({ name: 'Other Pharma', code: 'OTH' });
  await CampOpsClientMaster.create({
    clientId: String(other._id), clientName: other.name, programName: 'Bone Health', campName: 'BMD', isActive: true, isDeleted: false, digitalConsent: true,
  });
  await nextCamp({ clientId: String(other._id), clientName: other.name });
  assert.equal((await askDoctor()).status, 'sent', 'another client');
  await nextCamp({ clientId: same.clientId, clientName: same.clientName, doctorName: 'Mehta' });
  assert.equal((await askDoctor()).status, 'sent', 'another doctor on the same clinic phone');
  await nextCamp({ doctorName: 'Rao' });
  assert.equal((await askDoctor({ mobile: '9812345679' })).status, 'sent', 'another number');
  assert.equal((await askDoctor({ role: 'fmr', name: 'Rao' })).status, 'sent', 'Others are asked every time');

  await setUp();
  await askDoctor({ mobile: '', paperReason: 'No phone' });
  await nextCamp();
  assert.equal((await askDoctor()).status, 'sent', 'paper covers one camp');
});

test('yearly consent stops from the notice, from the first link after the camp, by a later no, and from the office', async () => {
  await setUp();
  await doctorConsented();
  await nextCamp();
  let reused = await askDoctor();
  const notice = await linkOf(reused.id);
  let page = await call('GET', `/camp-consent/${notice}`);
  assert.equal(page.body.data.yearly.company, 'Demo Pharma');
  page = await call('POST', `/camp-consent/${notice}/withdraw`);
  assert.equal(page.body.data.status, 'declined');
  assert.equal((await call('POST', `/camp-consent/${notice}/withdraw`)).status, 409);
  assert.equal((await hcw('GET', '')).body.data.fieldConsent.campConsent.status, 'declined', 'this camp needs consent again');
  assert.equal((await hcw('POST', '/patients', { age: 40, gender: 'Male', paperReason: 'No phone' })).body.error.code, 'CAMP_CONSENT_NEEDED');
  assert.equal((await askDoctor()).status, 'sent');

  await setUp();
  const first = await doctorConsented();
  camp = await CampOpsCamp.findOne({ _id: camp._id });
  camp.executorFormStatus = 'submitted';
  await camp.save();
  page = await call('POST', `/camp-consent/${await linkOf(first)}/withdraw`);
  assert.equal(page.body.data.status, 'verified', 'the finished camp keeps its record');
  await nextCamp({ executorFormStatus: '' });
  assert.equal((await askDoctor()).status, 'sent');

  // A doctor who agreed under one number, then says no on a new request, is asked again next time.
  await setUp();
  await doctorConsented();
  const row = await CampOpsConsent.findOne({ clientId: camp.clientId });
  row.validUntil = `${camp.campDate}T23:59:59.000Z`;
  await row.save();
  await nextCamp({ campDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10) });
  const asked = await askDoctor();
  assert.equal(asked.status, 'sent', 'it must still be valid on the day of the camp');
  await call('POST', `/camp-consent/${await linkOf(asked.id)}/answer`, { agree: false });
  assert.ok((await CampOpsConsent.findOne({ _id: row._id })).withdrawnAt);

  await setUp();
  await doctorConsented();
  await signIn('User');
  assert.equal((await call('POST', `/camp-ops/camps/${camp._id}/yearly-consent/stop`)).status, 403);
  await signIn('Admin');
  const res = await call('POST', `/camp-ops/camps/${camp._id}/yearly-consent/stop`);
  assert.equal(res.body.data.campConsent.yearly, false, JSON.stringify(res.body));
  await nextCamp();
  assert.equal((await askDoctor()).status, 'sent');
  await flushAuditQueue();
  assert.ok(JSON.stringify(await AuditLog.find({})).includes('consent_withdrawn'));
});

test('Admins see and download every doctor consent: name, number, state and date', async () => {
  await setUp();
  await doctorConsented();
  await nextCamp();
  assert.equal((await askDoctor()).status, 'on_record');
  await nextCamp({ doctorName: 'Mehta', state: '' });
  await askDoctor({ mobile: '', paperReason: 'No phone' });
  await nextCamp({ doctorName: 'Waiting' });
  await askDoctor({ mobile: '9812345679' });

  await signIn('User');
  for (const url of ['/camp-ops/doctor-consents', '/camp-ops/doctor-consents/export', '/camp-ops/feedback', '/camp-ops/feedback/export', '/camp-ops/camps/any/feedback']) assert.equal((await call('GET', url)).status, 403);
  await signIn('Admin');
  const { data } = (await call('GET', '/camp-ops/doctor-consents')).body;
  assert.equal(data.length, 2, 'one row per consent given: not reuses, not links still waiting');
  const rao = data.find((row) => row.doctorName === 'Rao');
  assert.deepEqual([rao.mobile, rao.state, rao.clientName, rao.status, rao.laterCamps], ['9812345670', 'Maharashtra', 'Demo Pharma', 'active', 1]);
  assert.deepEqual([rao.division, rao.method], ['Bone Health', 'BMD']);
  assert.match(rao.consentDate, /^\d{2}-\d{2}-\d{4}$/);
  const paper = data.find((row) => row.doctorName === 'Mehta');
  const [master] = await CampOpsClientMaster.find({});
  const assignTo = (emails) => CampOpsClientMaster.updateMany({ _id: master._id }, { $set: { assignedUserEmails: emails } });
  const seen = async () => (await call('GET', '/camp-ops/doctor-consents')).body.data.length;
  await assignTo(['someone@tylo.local']);
  assert.equal(await seen(), 0, 'another team’s programme');
  assert.equal(await (await fetch(`${base}/camp-ops/doctor-consents/export`, { headers: { authorization: `Bearer ${staff}` } })).text().then((t) => t.includes('Mehta')), false);
  await assignTo(['Admin@tylo.local']);
  assert.equal(await seen(), 2, 'their own programme');
  assert.deepEqual([paper.mobile, paper.state, paper.status, paper.how], ['', '', 'one_camp', 'Signed paper form']);

  const res = await fetch(`${base}/camp-ops/doctor-consents/export`, { headers: { authorization: `Bearer ${staff}` } });
  const [head, ...rows] = XLSX.utils.sheet_to_json(XLSX.read(Buffer.from(await res.arrayBuffer())).Sheets['Doctor Consents'], { header: 1 });
  assert.deepEqual(head.slice(0, 4), ['Doctor Name', 'Contact Number', 'State', 'Date of Consent']);
  assert.ok(rows.some((row) => row[0] === 'Rao' && String(row[1]) === '9812345670' && row[2] === 'Maharashtra' && row[5] === 'Bone Health' && row[6] === 'BMD'));
  const post = (url, ids) => fetch(`${base}${url}`, { method: 'POST', headers: { authorization: `Bearer ${staff}`, 'content-type': 'application/json' }, body: JSON.stringify({ ids }) });
  const ticked = await post('/camp-ops/doctor-consents/export', [paper.id]);
  const only = XLSX.utils.sheet_to_json(XLSX.read(Buffer.from(await ticked.arrayBuffer())).Sheets['Doctor Consents'], { header: 1 });
  assert.deepEqual(only.slice(1).map((row) => row[0]), ['Mehta']);
  for (const url of ['/camp-ops/doctor-consents/export', '/camp-ops/feedback/export']) {
    assert.equal((await post(url, [])).status, 400);
    assert.equal((await post(url, [{ $ne: 1 }])).status, 400);
    await signIn('User');
    assert.equal((await post(url, [paper.id])).status, 403);
    await signIn('Admin');
  }
  await signIn('User');
  assert.equal((await call('POST', '/camp-ops/camps/any/feedback/evaluation', { rating: 'overall', result: 'valid' })).status, 403);
  await signIn('Admin');
  const answered = { punctuality: 3, behaviour: 5, knowledge: 5, equipment: 5, overall: 5 };
  await insertIfAbsent('camp_ops_feedback', { _id: String(camp._id), status: 'answered', campId: 'CMP-F', clientName: 'Demo Pharma', hcwName: 'Asha', campDate: '2027-01-15', ratings: answered });
  const evaluate = (body) => call('POST', `/camp-ops/camps/${camp._id}/feedback/evaluation`, body);
  assert.equal((await evaluate({ rating: 'punctuality', result: 'notValid' })).status, 400, 'needs a reason');
  assert.equal((await evaluate({ rating: 'overall', result: 'valid' })).status, 400, 'only below 4');
  const saved = await evaluate({ rating: 'punctuality', result: 'notValid', note: 'Reached early' });
  assert.deepEqual([saved.status, saved.body.data.ratings, saved.body.data.evaluations.punctuality.result], [200, answered, 'notValid'], JSON.stringify(saved.body));
  const listed = (await call('GET', '/camp-ops/feedback')).body.data.responses.find((row) => row.campId === 'CMP-F');
  assert.equal(listed.evaluations.punctuality.note, 'Reached early');
  await flushAuditQueue();
  const log = JSON.stringify(await AuditLog.find({}));
  assert.ok(log.includes('doctor_consents_view') && log.includes('doctor_consents_export') && log.includes('feedback_evaluate'));
  assert.ok(!log.includes('9812345670'));
});

test('paper needs a reason; the worker’s own number is refused; a removed patient leaves no health data', async () => {
  await setUp();
  assert.equal((await hcw('POST', '/consents', { role: 'doctor', name: 'A', mobile: '98765 43210' })).status, 400);
  assert.equal((await hcw('POST', '/consents', { role: 'doctor', name: 'A', paperReason: 'because' })).status, 400);
  assert.equal((await hcw('POST', '/consents', { role: 'doctor', name: 'A', paperReason: 'No network' })).status, 200);
  for (const age of ['', -1, 1.5, 200]) {
    assert.equal((await hcw('POST', '/patients', { age, gender: 'Male', paperReason: 'No phone' })).status, 400, `age ${age}`);
  }
  let res = await hcw('POST', '/patients', { age: 9, gender: 'Male', mobile: '9811111111' });
  const [child] = res.body.data.fieldConsent.patients;
  assert.equal(child.consent.familyPhone, true, 'under 18, a parent or guardian agrees');
  await hcw('POST', `/consents/${child.consent.id}/paper`, { reason: 'Message not received' });
  res = await hcw('PUT', `/patients/${child.id}/tests`, { values: { result: 'Normal' } });
  assert.equal(res.body.data.form.patientsScreened, 1);
  res = await hcw('DELETE', `/patients/${child.id}`);
  assert.equal(res.body.data.form.patientsScreened, 0);
  const row = await CampOpsCampPatient.findOne({ _id: child.id });
  assert.deepEqual([row.age, row.gender, row.tests], [null, '', []]);
  assert.equal((await CampOpsConsent.findOne({ _id: child.consent.id })).mobileSealed, '');
});

test('WhatsApp switched off: the worker is told, and paper still works', async () => {
  await setUp({ whatsappOn: false });
  let res = await hcw('POST', '/consents', { role: 'doctor', name: 'Dr Rao', mobile: '9812345670' });
  const { campConsent } = res.body.data.fieldConsent;
  assert.equal(campConsent.delivery, 'failed');
  res = await hcw('POST', `/consents/${campConsent.id}/paper`, { reason: 'Message not received' });
  assert.equal(res.body.data.fieldConsent.campConsent.status, 'paper');
  await updateSettings({ enabled: true }, null).catch(() => {});
});

test('one camp’s link cannot touch another camp’s consent; a finished camp takes no more answers', async () => {
  await setUp();
  const res = await hcw('POST', '/consents', { role: 'doctor', name: 'Dr Rao', mobile: '9812345670' });
  const { id } = res.body.data.fieldConsent.campConsent;
  const consentLink = await linkOf(id);
  const { _id, ...copy } = camp.toObject();
  const other = await CampOpsCamp.create({ ...copy, campId: 'CON-2' });
  const mine = link;
  link = (await createOrRefreshExecutionInvite(other, {})).token;
  assert.equal((await hcw('POST', `/consents/${id}/verify`, { code: '123456' })).status, 404);
  link = mine;
  const live = await CampOpsCamp.findOne({ _id: camp._id });
  live.executorFormStatus = 'submitted';
  await live.save();
  assert.equal((await call('POST', `/camp-consent/${consentLink}/answer`, { agree: true })).status, 410);
  assert.equal((await hcw('POST', '/patients', { age: 1, gender: 'Male' })).status, 409);
});

test('staff see counts; only Admin sees patient rows, and that view is logged', async () => {
  await setUp();
  await doctorConsented();
  await hcw('POST', '/patients', { age: 40, gender: 'Female', mobile: '9811111111' });
  await hcw('POST', '/patients', { age: 41, gender: 'Male', mobile: '9811111111' });
  await signIn('User');
  assert.equal((await call('GET', `/camp-ops/camps/${camp._id}/patients`)).status, 403);
  await signIn('Admin');
  let res = await call('GET', `/camp-ops/camps/${camp._id}/consent-summary`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data.patients, { total: 2, complete: 0, byCode: 0, byPaper: 0, declined: 0, mostOnOnePhone: 2 });
  res = await call('GET', `/camp-ops/camps/${camp._id}/patients`);
  assert.equal(res.body.data.length, 2);
  assert.ok(!JSON.stringify(res.body).includes('9811111111'));
  await flushAuditQueue();
  assert.ok(JSON.stringify(await AuditLog.find({})).includes('patients_view'));
});

test('the Client Master switch saves both ways and the HCW page follows it', async () => {
  await setUp();
  await signIn('Super Admin');
  const master = await CampOpsClientMaster.findOne({ clientId: camp.clientId });
  for (const digitalConsent of [false, true]) {
    const res = await call('PUT', `/camp-ops/client-masters/${master._id}`, {
      clientId: camp.clientId, clientName: 'Demo Pharma', programName: 'Bone Health', campName: 'BMD', campType: 'HCW Only',
      healthcareWorker: ['Technician'], campDuration: '4:00', digitalConsent, testReport: 'required',
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await CampOpsClientMaster.findOne({ _id: master._id })).digitalConsent, digitalConsent);
    assert.equal((await CampOpsClientMaster.findOne({ _id: master._id })).testReport, 'required');
    assert.equal((await hcw('GET', '')).body.data.fieldConsent.enabled, digitalConsent);
  }
});

test('only consumables mapped to the camp’s own programme are used', async () => {
  await setUp();
  const own = await CampOpsClientMaster.findOne({ campName: 'BMD' });
  await CampOpsClientMaster.create({
    clientId: own.clientId, clientName: own.clientName, programName: 'Heart Health', campName: 'ECG', isActive: true, isDeleted: false,
    mappedConsumables: [{ productId: 'ecg', itemName: 'ECG paper' }],
  });
  // Blank on this programme: nothing is borrowed from the other one, and nothing else is accepted.
  let data = (await hcw('PUT', '/draft', { consumablesUsed: [{ productId: 'ecg', itemName: 'ECG paper', quantityUsed: 1, wastage: 0 }] })).body.data;
  assert.deepEqual(data.consumableOptions, []);
  assert.deepEqual(data.form.consumablesUsed, []);

  own.mappedConsumables = [{ productId: 'gel', itemName: 'Gel', unit: 'ml' }];
  await own.save();
  const res = await hcw('POST', '/submit', { productCount: 0, consumablesUsed: [] });
  assert.equal(res.status, 400);
  assert.ok(res.body.error.details.blockers.some((text) => /Gel/.test(text)));
  data = (await hcw('PUT', '/draft', { consumablesUsed: [
    { productId: 'gel', itemName: 'Gel', quantityUsed: 2, wastage: 0 }, { productId: 'free:tape', itemName: 'Tape', quantityUsed: 1, wastage: 0 },
  ] })).body.data;
  assert.deepEqual(data.consumableOptions.map((item) => item.productId), ['gel']);
  assert.deepEqual(data.form.consumablesUsed.map((row) => row.productId), ['gel']);
});

test('a test report needs consent, stays private, and goes when it is replaced or the patient is removed', async () => {
  await setUp();
  fs.mkdirSync(uploadDir('patient-reports'), { recursive: true });
  await hcw('POST', '/consents', { role: 'doctor', paperReason: 'No phone' });
  let res = await hcw('POST', '/patients', { age: 40, gender: 'Female', mobile: '9811111111' });
  const [row] = res.body.data.fieldConsent.patients;
  const send = async (id, type = 'application/pdf', body = '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF') => {
    const form = new FormData();
    form.append('report', new Blob([body], { type }), `Asha Rao.${{ 'application/pdf': 'pdf', 'image/png': 'png' }[type] || 'txt'}`);
    const reply = await fetch(`${base}/camp-execute/${link}/patients/${id}/report`, { method: 'POST', body: form });
    return { status: reply.status, body: await reply.json() };
  };
  const files = () => fs.readdirSync(uploadDir('patient-reports'));
  const before = files().length;
  assert.equal((await send(row.id)).status, 409, 'no report before consent');
  assert.equal(files().length, before, 'and nothing is stored');
  await hcw('POST', `/consents/${row.consent.id}/paper`, { reason: 'No phone' });
  assert.equal((await send('someone-else')).status, 404);
  assert.ok((await send(row.id, 'text/plain', 'hello')).status >= 400);

  res = await send(row.id);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.data.fieldConsent.patients[0].report.url, /files\/signed\?token=/);
  assert.ok(!JSON.stringify(res.body).includes('Asha'));
  assert.equal(files().length, before + 1);
  await send(row.id, 'application/pdf', '%PDF-1.4\n2 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
  assert.equal(files().length, before + 1, 'the old file is replaced');

  // Deleted, then the same file again: it must open (identical files are not shared).
  assert.equal((await hcw('DELETE', `/patients/${row.id}/report`)).status, 200);
  assert.equal(files().length, before);
  res = await send(row.id);
  assert.equal(files().length, before + 1);
  // A photo is re-saved in colour as WebP; a broken one gives a clear message and leaves nothing behind.
  const photo = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#d22' } }).png().toBuffer();
  assert.equal((await send(row.id, 'image/png', photo)).status, 200);
  const [saved] = files().filter((name) => name.endsWith('.webp'));
  const [red, green] = (await sharp(fs.readFileSync(uploadDir('patient-reports', saved))).stats()).channels;
  assert.ok(red.mean > green.mean + 100, 'still in colour');
  assert.equal((await send(row.id, 'image/png', photo.subarray(0, 60))).status, 400);
  assert.equal(files().length, before + 1);

  // Admin gets a link; other staff see counts only, and the camp's own documents do not list it.
  await signIn('Admin');
  assert.ok((await call('GET', `/camp-ops/camps/${camp._id}/patients`)).body.data[0].report.url);
  assert.ok(!JSON.stringify((await call('GET', `/camp-ops/camps/${camp._id}/consent-summary`)).body).includes('report'));
  assert.ok(!JSON.stringify((await call('GET', `/camp-ops/camps/${camp._id}`)).body).includes('patient-reports'));

  assert.equal((await hcw('DELETE', `/patients/${row.id}`)).status, 200);
  assert.equal(files().length, before);
  assert.equal((await CampOpsCampPatient.findOne({ _id: row.id })).report, null);
});

/** A patient on paper consent with test values. */
async function testedPatient(values, details = { age: 40, gender: 'Female' }) {
  let res = await hcw('POST', '/patients', { ...details, paperReason: 'No phone' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { id } = res.body.data.fieldConsent.patients.at(-1);
  res = await hcw('PUT', `/patients/${id}/tests`, { values });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data.fieldConsent.patients.at(-1);
}
const paperDoctor = () => hcw('POST', '/consents', { role: 'doctor', paperReason: 'No phone' });

test('a camp keeps the form and report rule it started with; camps not started get the new ones', async () => {
  await setUp({ form: true });
  const master = await CampOpsClientMaster.findOne({ clientId: camp.clientId });
  const formRow = await FormMaster.findOne({ code: 'BMD_T' });
  const change = async (label, testReport) => {
    formRow.fields = [{ key: 'tscore', label, type: 'number', required: true, min: -3, max: 3 }];
    await formRow.save();
    master.testReport = testReport;
    await master.save();
  };
  const seen = async () => {
    const { testFields, testReport } = (await hcw('GET', '')).body.data.fieldConsent;
    return [testFields[0].label, testFields[0].max, testReport];
  };
  await change('T-score v2', 'required');
  assert.deepEqual(await seen(), ['T-score v2', 3, 'required'], 'not started: follows the settings');
  await paperDoctor();
  await change('T-score v3', 'off');
  assert.deepEqual(await seen(), ['T-score v2', 3, 'required'], 'started: unchanged');
  const outside = await testedPatient({ tscore: 2 });
  assert.equal((await hcw('PUT', `/patients/${outside.id}/tests`, { values: { tscore: 4 } })).status, 400, 'outside the range');

  // Moving or renaming the programme does not stop a running camp; switching consent off does.
  master.programName = 'Bone Health 2';
  await master.save();
  assert.deepEqual(await seen(), ['T-score v2', 3, 'required']);
  master.programName = 'Bone Health';
  master.digitalConsent = false;
  await master.save();
  assert.equal((await hcw('GET', '')).body.data.fieldConsent.enabled, false);
});

test('report rule: required holds the patient open until the report is added; off refuses it', async () => {
  const setRule = async (testReport) => {
    const master = await CampOpsClientMaster.findOne({ clientId: camp.clientId });
    master.testReport = testReport;
    await master.save();
    await paperDoctor();
  };
  const upload = (id) => {
    const body = new FormData();
    body.append('report', new Blob(['%PDF-1.4\n%%EOF'], { type: 'application/pdf' }), 'a.pdf');
    return fetch(`${base}/camp-execute/${link}/patients/${id}/report`, { method: 'POST', body });
  };
  fs.mkdirSync(uploadDir('patient-reports'), { recursive: true });
  await setUp();
  await setRule('required');
  let patient = await testedPatient({ result: 'Normal' });
  assert.deepEqual([patient.tested, patient.complete], [true, false]);
  assert.match((await hcw('POST', '/submit', { productCount: 0 })).body.error.message, /Finish or remove patient 1/);
  const added = await (await upload(patient.id)).json();
  assert.equal(added.data.fieldConsent.patients[0].complete, true);
  await hcw('DELETE', `/patients/${patient.id}`);

  await setUp();
  await setRule('off');
  patient = await testedPatient({ result: 'Normal' });
  assert.equal(patient.complete, true);
  assert.equal((await upload(patient.id)).status, 409);
});

test('Admin and Super Admin can download the patient list with the programme’s own columns', async () => {
  await setUp({ form: true });
  await paperDoctor();
  await testedPatient({ tscore: -2.5 });
  await testedPatient({ tscore: 0 }, { age: 61, gender: 'Male' });
  await hcw('POST', '/patients', { age: 30, gender: 'Male', mobile: '9811111111' });
  const master = await CampOpsClientMaster.findOne({ clientId: camp.clientId });
  const day = camp.campDate;
  const urls = [`/camp-ops/camps/${camp._id}/patients/export`, `/camp-ops/client-masters/${master._id}/patients/export?dateFrom=${day}&dateTo=${day}`];
  await signIn('User');
  for (const url of urls) assert.equal((await call('GET', url)).status, 403);
  for (const role of ['Admin', 'Super Admin']) {
    await signIn(role);
    for (const url of urls) {
      const res = await fetch(`${base}${url}`, { headers: { authorization: `Bearer ${staff}` } });
      assert.equal(res.status, 200, role);
      const book = XLSX.read(Buffer.from(await res.arrayBuffer()));
      const [head, ...rows] = XLSX.utils.sheet_to_json(book.Sheets.Patients, { header: 1 });
      assert.deepEqual(head, ['Camp ID', 'Camp Date', 'Doctor', 'City', 'Patient No.', 'Age', 'Gender', 'Consent', 'T-score', 'Test Report']);
      assert.deepEqual(rows.map((row) => row.slice(4)), [[1, 40, 'Female', 'Signed paper form', -2.5, 'No'], [2, 61, 'Male', 'Signed paper form', 0, 'No']]);
    }
  }
  assert.equal((await call('GET', `/camp-ops/client-masters/${master._id}/patients/export`)).status, 400, 'dates are needed');
  assert.equal((await call('GET', `/camp-ops/client-masters/${master._id}/patients/export?dateFrom=2020-01-01&dateTo=2020-01-02`)).status, 404);
  await flushAuditQueue();
  assert.equal((await AuditLog.find({})).filter((row) => /patients_export/.test(row.action)).length, 4);
});

test('a form already begun stays the older form, with its own consumables, even after the switch is turned on', async () => {
  await setUp({ digitalConsent: false });
  const typed = [{ productId: 'free:cotton', itemName: 'Cotton', quantityUsed: 2, wastage: 0 }];
  await hcw('PUT', '/draft', { patientsScreened: 12, consumablesUsed: typed });
  const master = await CampOpsClientMaster.findOne({ clientId: camp.clientId });
  master.digitalConsent = true;
  await master.save();
  for (const res of [await hcw('GET', ''), await hcw('PUT', '/draft', { patientsScreened: 13 })]) {
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.fieldConsent, { enabled: false });
    assert.equal(res.body.data.form.consumablesUsed[0].itemName, 'Cotton');
  }
  assert.equal((await hcw('GET', '')).body.data.form.patientsScreened, 13);
  assert.equal((await hcw('POST', '/consents', { role: 'doctor', paperReason: 'No phone' })).status, 409);
});
