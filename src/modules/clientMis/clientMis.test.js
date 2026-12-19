import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import XLSX from 'xlsx';
import { configurePersistence } from '../../store/persistence.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { setEmailTransportFactoryForTests } from '../emailCenter/emailCenter.service.js';
import { ClientMisSchedule } from './clientMis.model.js';
import { MIS_COLUMNS } from './clientMis.report.js';
import { misRange, timingLabel } from './clientMis.schedule.js';
import {
  createSchedule,
  deleteSchedule,
  getOptions,
  listSchedules,
  previewMis,
  schedulesForProgramme,
  sendTest,
  updateSchedule,
} from './clientMis.service.js';

/** Saturday, 19 December 2026, 10:00 in India. */
const now = new Date('2026-12-19T04:30:00Z');
const req = (body, params = {}) => ({
  body, params, headers: {}, ip: '127.0.0.1', user: { _id: 'u1', email: 'admin@tylo.example' },
});

const camp = (n, extra = {}) => CampOpsCamp.create({
  campId: `26-12-000${n}`, clientId: 'c1', clientName: 'Acme', campaignType: 'Bone', campaignName: 'BMD',
  campDate: '2026-12-18', startTime: '10:00', doctorName: `Dr ${n}`, status: 'approved', isDeleted: false, ...extra,
});

async function setup() {
  configurePersistence({ backend: 'file', dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-mis-')) });
  await CampOpsClient.create({ _id: 'c1', name: 'Acme & Sons', isDeleted: false });
  await CampOpsClient.create({ _id: 'c2', name: 'Other Pharma', isDeleted: false });
  const master = (row) => CampOpsClientMaster.create({ isDeleted: false, campName: 'BMD', ...row });
  await master({ _id: 'p1', clientId: 'c1', programName: 'Bone', spocEmail: 'Spoc@acme.example, two@acme.example' });
  await master({ _id: 'p2', clientId: 'c1', programName: 'Heart', spocEmail: '' });
  await master({ _id: 'p3', clientId: 'c2', programName: 'Bone', spocEmail: 'spoc@other.example' });
  await camp(1, { status: 'executed', executionStatus: 'Camp Completed', actualPatients: 25, cancellationReason: 'Staff-only remark', totalPayout: 987654, hcwContact: '9876500000' });
  await camp(2, { status: 'cancelled', cancelledBy: 'brand', cancellationReason: 'Doctor unavailable' });
  await camp(3, { campaignType: 'Heart' });
  await camp(4, { campDate: '2026-12-02', status: 'executed', executionStatus: 'Camp Completed', actualPatients: 10 });
  await camp(5, { isDeleted: true, doctorName: 'Dr Deleted' });
  await camp(6, { clientId: 'c2', clientName: 'Acme', doctorName: 'Dr Elsewhere' });
  return { ...(await getOptions()).defaults, clientId: 'c1', frequency: 'daily', weekdays: [], includeSummary: true };
}

function fakeMailServer(t) {
  const sent = [];
  const saved = { ...process.env };
  Object.assign(process.env, { EMAIL_SMTP_HOST: 'smtp.example', SMTP_PASS: 'test-only', EMAIL_SMTP_FROM: 'updates@tylo.example' });
  setEmailTransportFactoryForTests(() => ({ sendMail: async (mail) => { sent.push(mail); return { messageId: '1' }; } }));
  t.after(() => { setEmailTransportFactoryForTests(null); process.env = saved; });
  return sent;
}

const sheet = (file, name) =>
  XLSX.utils.sheet_to_json(XLSX.read(file.content, { type: 'buffer' }).Sheets[name], { header: 1 });

test('an MIS covers the 1st of the month to the day it is sent, plus the upcoming camps of that month', async () => {
  assert.deepEqual(misRange('2026-12-19'), { from: '2026-12-01', to: '2026-12-19', monthEnd: '2026-12-31' });
  assert.deepEqual(misRange('2027-01-01'), { from: '2027-01-01', to: '2027-01-01', monthEnd: '2027-01-31' });
  const input = await setup();
  await camp(6, { campDate: '2026-11-30' });
  await camp(7, { campDate: '2026-12-31', status: 'pending_review' });
  await camp(8, { campDate: '2026-12-19' });
  await camp(9, { campDate: '2027-01-01' });
  const { emails: [mis], periodLabel } = await previewMis({ ...input, programIds: ['p1'], columns: ['campDate', 'executionStatus'] }, { now });
  assert.equal(periodLabel, '01-12-2026 to 19-12-2026');
  assert.deepEqual(mis.file.sampleRows, [
    ['02-12-2026', 'Camp Executed'],
    ['18-12-2026', 'Camp Executed'],
    ['18-12-2026', 'Cancelled by Client'],
    ['19-12-2026', 'Camp Scheduled'],
    ['31-12-2026', 'Approval Pending'],
  ]);
  assert.match(mis.html, /As of 19-12-2026/);
  assert.match(mis.html, /Approval Pending<\/td><td[^>]*>1<\/td>/);
});

test('each SPOC gets only their own division and method; added To and CC get everything', async () => {
  const input = await setup();
  const heart = await CampOpsClientMaster.findOne({ _id: 'p2' });
  heart.spocEmail = 'heart@acme.example, two@acme.example';
  await heart.save();
  await camp(7, { campaignType: 'Bone', campaignName: 'Dietician', doctorName: 'Dr Same Division' });
  const mis = await previewMis({ ...input, extraTo: ['head@acme.example'], cc: ['boss@acme.example'] }, { now });

  const doctors = mis.emails.map(({ to, cc, programmes, campCount, isFull, file }) => ({
    to, cc, programmes, campCount, isFull, ids: file.sampleRows.map((row) => row[0]).sort(),
  }));
  assert.deepEqual(doctors, [
    { to: ['spoc@acme.example', 'two@acme.example'], cc: [], programmes: 'Bone – BMD', campCount: 3, isFull: false, ids: ['26-12-0001', '26-12-0002', '26-12-0004'] },
    { to: ['heart@acme.example', 'two@acme.example'], cc: [], programmes: 'Heart – BMD', campCount: 1, isFull: false, ids: ['26-12-0003'] },
    { to: ['head@acme.example'], cc: ['boss@acme.example'], programmes: 'All programmes', campCount: 5, isFull: true, ids: ['26-12-0001', '26-12-0002', '26-12-0003', '26-12-0004', '26-12-0007'] },
  ]);
  const [bone, heartMis, all] = mis.emails;
  assert.equal(bone.subject, 'Acme & Sons | Bone – BMD | Camp MIS | 01-12-2026 to 19-12-2026');
  assert.ok(!bone.file.headers.includes('Method'), 'one programme: division and method are in the heading');
  assert.deepEqual(all.file.headers.slice(0, 4), ['Camp ID', 'Division / Therapy', 'Method', 'Request Date'], 'mixed file says which is which');
  assert.equal(heartMis.file.name, 'Acme Sons Heart BMD Camp MIS 01-12-2026 to 19-12-2026.xlsx');
  assert.doesNotMatch(JSON.stringify(heartMis), /Bone|spoc@|head@|boss@/);
  assert.doesNotMatch(JSON.stringify(mis), /Elsewhere|Dr Deleted|987654|9876500000/);
  assert.deepEqual([mis.campCount, mis.unsentCamps], [5, 0]);

  const spocOnly = await previewMis(input, { now });
  assert.equal(spocOnly.unsentCamps, 1, 'a camp whose method has no programme reaches nobody, and is counted');
});

test('SPOCs of one programme share its email, and someone who gets everything is not sent a part too', async () => {
  const input = await setup();
  const people = async (change) => (await previewMis({ ...input, ...change }, { now })).emails.map(({ to, cc }) => [to.join(), cc.join()]);
  assert.deepEqual(await people({}), [['spoc@acme.example,two@acme.example', '']]);
  assert.deepEqual(await people({ cc: ['two@acme.example'] }), [['spoc@acme.example', ''], ['two@acme.example', '']]);
  assert.deepEqual(await people({ useSpocEmails: false, extraTo: ['a@acme.example'], cc: ['b@acme.example'] }), [['a@acme.example', 'b@acme.example']]);
});

test('totals and missing SPOCs', async () => {
  const input = await setup();
  const mis = await previewMis({ ...input, extraTo: ['head@acme.example'] }, { now });
  assert.deepEqual(mis.withoutSpoc, ['Heart – BMD']);
  const [bone, all] = mis.emails;
  assert.equal(all.subject, 'Acme & Sons | All programmes | Camp MIS | 01-12-2026 to 19-12-2026');
  assert.match(all.html, /Acme &amp; Sons/);
  assert.match(all.html, /Total camps<\/td><td[^>]*>4<\/td>/);
  assert.match(all.html, /Patients screened<\/td><td[^>]*>35<\/td>/);
  assert.match(all.html, /Cancelled by Client<\/td><td[^>]*>1<\/td>/);
  assert.match(bone.html, /Total camps<\/td><td[^>]*>3<\/td>/);
});

test('payouts, HCW phone numbers and general remarks can never be added', async () => {
  const input = await setup();
  for (const key of ['totalPayout', 'netContribution', 'campRevenue', 'hcwContact', 'remarks', 'paymentRemark', 'chargeableStatus']) {
    await assert.rejects(createSchedule(req({ ...input, columns: ['campId', key] })), /cannot be shared with a client/);
  }
  const labels = MIS_COLUMNS.map((column) => column.label).join('|');
  assert.doesNotMatch(labels, /payout|chargeable|revenue|amount|contribution|hcw contact|payment|\|remarks/i);
});

test('wrong settings are refused with a clear message', async () => {
  const input = await setup();
  const refused = (change, message) => assert.rejects(createSchedule(req({ ...input, ...change })), message);
  await refused({ clientId: 'nope' }, /no longer exists/);
  await refused({ programIds: ['p3'] }, /does not belong to this client/);
  await refused({ cc: ['not-an-email'] }, /CC: "not-an-email"/);
  await refused({ frequency: 'weekdays', weekdays: [] }, /at least one day/);
  await refused({ frequency: 'monthly', dayOfMonth: 31 }, /from 1 to 28/);
  await refused({ includeSummary: false, attachExcel: false }, /summary, the Excel file or both/);
  await refused({ subject: ' ' }, /Enter a subject/);
});

test('a schedule is always paused, can be emptied on edit, and loses its test when changed', async () => {
  const input = await setup();
  const made = await createSchedule(req({ ...input, status: 'active', programIds: ['p1'], cc: ['boss@acme.example'] }));
  assert.equal(made.status, 'paused');
  assert.equal(made.timing, 'Daily, 09:00 AM');
  const row = await ClientMisSchedule.findOne({ _id: made._id });
  row.lastTestAt = now.toISOString();
  await row.save();

  const same = await updateSchedule(req({ ...input, programIds: ['p1'], cc: ['boss@acme.example'] }, { id: made._id }));
  assert.equal(same.lastTestAt, now.toISOString(), 'saving without a change keeps the test');
  await updateSchedule(req({ ...input, status: 'active' }, { id: made._id }));
  const [saved] = await listSchedules();
  assert.deepEqual([saved.programIds, saved.cc, saved.status, saved.lastTestAt], [[], [], 'paused', null]);
  assert.match(saved.warnings.join(), /No SPOC email: Heart – BMD/);

  const p1 = await CampOpsClientMaster.findOne({ _id: 'p1' });
  assert.deepEqual(await schedulesForProgramme(p1), [{ _id: made._id, timing: 'Daily, 09:00 AM', status: 'paused' }]);
  assert.deepEqual(await schedulesForProgramme({ _id: 'p3', clientId: 'c2' }), []);

  await deleteSchedule(req({ deletionReason: 'No longer needed' }, { id: made._id }));
  assert.deepEqual(await listSchedules(), []);
});

test('a test goes only to the signed-in person, with the Excel file', async (t) => {
  const input = await setup();
  const sent = fakeMailServer(t);
  const made = await createSchedule(req({
    ...input, fromName: 'Tylo Reports', replyTo: 'ops@tylo.example', extraTo: ['head@acme.example'], cc: ['boss@acme.example'],
  }));
  const result = await sendTest(req({}, { id: made._id }), { now });
  assert.equal(result.to, 'admin@tylo.example');
  assert.deepEqual([sent.length, result.sent, result.total], [2, 2, 2]);
  assert.ok(sent.every((one) => one.to === 'admin@tylo.example' && !one.cc && !one.bcc));
  assert.match(sent[0].html, /sent only to you.*spoc@acme\.example/);
  assert.equal(sheet(sent[0].attachments[0], 'Camps').length, 4, 'the SPOC copy has only their three camps');
  const mail = sent[1];
  assert.deepEqual(mail.from, { name: 'Tylo Reports', address: 'updates@tylo.example' });
  assert.equal(mail.replyTo, 'ops@tylo.example');
  assert.match(mail.subject, /^\[Test\] /);
  assert.match(mail.html, /go to: head@acme\.example\. CC: boss@acme\.example/);

  const [file] = mail.attachments;
  assert.equal(file.filename, 'Acme Sons Camp MIS 01-12-2026 to 19-12-2026.xlsx');
  const camps = sheet(file, 'Camps');
  assert.equal(camps.length, 5);
  assert.equal(camps[0][0], 'Camp ID');
  assert.deepEqual(camps.slice(1).map((row) => row[0]), ['26-12-0004', '26-12-0001', '26-12-0002', '26-12-0003']);
  assert.deepEqual(sheet(file, 'Summary')[1], ['Total camps', 4]);
  assert.ok((await listSchedules())[0].lastTestAt);
});

test('the standard email is the message and the file, without a totals table', async () => {
  await setup();
  const { defaults } = await getOptions();
  assert.deepEqual([defaults.frequency, defaults.weekdays], ['weekdays', [1, 2, 3, 4, 5, 6]]);
  const { emails: [mis], bcc } = await previewMis({ ...defaults, clientId: 'c1' }, { now });
  assert.equal(bcc, 'updates@tylocare.com');
  assert.match(mis.html, /Please find attached the Camp MIS report for 01-12-2026 to 19-12-2026/);
  assert.match(mis.html, /no-reply email powered by TYLO ONE/);
  assert.doesNotMatch(mis.html, /Total camps/);
  assert.equal(mis.file.sampleRows.length, 3);
  assert.doesNotMatch(JSON.stringify(mis.file.sampleRows), /Staff-only remark|Doctor unavailable/);
  assert.equal(mis.file.headers.join('|'), [
    'Camp ID', 'Request Date', 'Doctor Name', 'Doctor Code',
    'Camp Date', 'Camp Start Time', 'Camp End Time', 'Camp / Clinic Address', 'PIN Code', 'State', 'City', 'HQ',
    'Contact Person Name', 'Contact Person Number', 'Expected Patients', 'HCW Name', 'In Time', 'Out Time',
    'Total Hours (HH:MM)', 'Extra Hours (HH:MM)', 'Execution Status',
    'Cancellation / Refusal Remark', 'Patients Count', 'Rx Count',
  ].join('|'));
});

test('a client sees the picked reason and source, and "Others" instead of typed text', async () => {
  const input = await setup();
  const cancelled = { campDate: '2026-12-15', status: 'cancelled', cancelledBy: 'khw', cancelledAt: '2026-12-14T09:27:00.000Z' };
  await camp(7, {
    ...cancelled, closureReasonCategory: 'Resource Issue', closureSubReason: 'hcw_backout', cancellationSource: 'Whatsapp',
    cancellationReason: 'Cancelled by Tylo · Resource Issue · HCW Backout — typed extra',
  });
  await camp(8, {
    ...cancelled, closureReasonCategory: 'Other', closureSubReason: 'other_mandatory_remarks',
    cancellationSource: 'Others', cancellationSourceOther: 'typed source', cancellationReason: 'Cancelled by Tylo · Other · typed reason',
  });
  await camp(9, {
    campDate: '2026-12-15', status: 'rejected', closureReasonCategory: 'Request Issue', closureSubReason: 'other_request_issues',
    cancellationReason: 'Refused · typed refusal',
  });
  // A preview shows five rows, so leave one camp out.
  const other = await CampOpsCamp.findOne({ campId: '26-12-0004' });
  other.isDeleted = true;
  await other.save();
  const { emails: [mis] } = await previewMis({ ...input, columns: ['campId', 'cancellationReason'] }, { now });
  assert.deepEqual(Object.fromEntries(mis.file.sampleRows), {
    '26-12-0007': 'Cancelled by Tylo · Resource Issue · HCW Backout · 14-12-2026 · 02:57 PM · Whatsapp',
    '26-12-0008': 'Cancelled by Tylo · Others · 14-12-2026 · 02:57 PM · Others',
    '26-12-0009': 'Refused · Request Issue · Others',
    '26-12-0001': '',
    '26-12-0002': 'Cancelled by Client · Others',
  });
});

test('a period with no camps says so and has no file', async () => {
  const input = await setup();
  const { emails: [empty] } = await previewMis({ ...input, whenEmpty: 'skip' }, { now: new Date('2027-01-02T04:30:00Z') });
  assert.equal(empty.campCount, 0);
  assert.equal(empty.file, null);
  assert.equal(empty.skipped, true);
  assert.match(empty.html, /There were no camps for 01-01-2027 to 02-01-2027\. We will share the next/);
  assert.doesNotMatch(empty.html, /Please find attached/);
});
