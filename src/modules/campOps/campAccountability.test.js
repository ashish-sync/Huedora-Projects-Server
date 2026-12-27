import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import { env } from '../../config/env.js';
import { ensureUploadDirs, uploadDir } from '../../config/paths.js';
import { errorHandler } from '../../middleware/error.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { User } from '../users/user.model.js';
import { CampOpsCamp, CampOpsClient } from './campOps.model.js';
import { projectCampList } from './campOps.listDto.js';
import { createOrRefreshExecutionInvite } from './campExecute.service.js';
import { recordHcwAssignment } from './campAccountability.js';
import campOpsRoutes from './campOps.routes.js';
import campExecuteRoutes from './campExecute.routes.js';

let tempDir = '';
let server = null;
let base = '';
let token = '';
let user = null;
let client = null;
let seq = 0;

async function call(method, route, body) {
  const form = body instanceof FormData;
  const res = await fetch(`${base}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(form ? {} : { 'content-type': 'application/json' }) },
    body: form ? body : body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-account-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  ensureUploadDirs(); // the server does this at start-up; a fresh checkout has no folders
  user = await User.create({
    email: 'admin@tylo.local', username: 'admin@tylo.local', fullName: 'Admin', passwordHash: 'x',
    isActive: true, tokenVersion: 0, roleIds: [], systemRole: 'Super Admin', grantedPermissions: ['*'],
  });
  client = await CampOpsClient.create({ name: 'Demo Pharma', code: 'DEMO' });
  token = jwt.sign({ sub: String(user._id), email: user.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  const app = express();
  app.use(express.json());
  app.use('/camp-ops', campOpsRoutes);
  app.use('/camp-execute', campExecuteRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server?.close();
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const RAVI = { hcwContactId: 'c-ravi', hcwName: 'Ravi Kumar', hcwContact: '9876543210', hcwCategory: 'Technician' };
const MEENA = { hcwContactId: 'c-meena', hcwName: 'Meena Shah', hcwContact: '9876543211', hcwCategory: 'Technician' };

async function makeCamp(extra = {}) {
  seq += 1;
  return CampOpsCamp.create({
    campId: `ACC-${seq}`, clientId: client._id, clientName: client.name, doctorName: `Rao ${seq}`,
    campDate: day(2), startTime: '10:00', endTime: '14:00', status: 'approved', lifecycleStage: 'assignment',
    assignmentStatus: 'Unassigned', isDeleted: false, ...extra,
  });
}
const assign = (camp, hcw) => call('PUT', `/camp-ops/camps/${camp._id}`, {
  lifecycleOnly: true, editingStage: 'assignment', assignmentDecision: 'assign', ...hcw,
});
const stored = (camp) => CampOpsCamp.findOne({ _id: camp._id });

test('assigning, changing and cancelling keeps every worker, who did it and when', async () => {
  const camp = await makeCamp();
  let res = await assign(camp, RAVI);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  let [first, ...rest] = (await stored(camp)).hcwAssignmentHistory;
  assert.equal(rest.length, 0);
  assert.equal(first.hcwName, 'Ravi Kumar');
  assert.equal(first.assignedByEmail, 'admin@tylo.local');
  assert.equal(first.assignedById, String(user._id));
  assert.ok(Math.abs(Date.now() - Date.parse(first.assignedAt)) < 60_000);

  // Saving again with the same worker adds nothing.
  res = await assign(camp, RAVI);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await stored(camp)).hcwAssignmentHistory.length, 1);

  res = await assign(camp, MEENA);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  res = await call('POST', `/camp-ops/camps/${camp._id}/close`, {
    closureType: 'Cancelled by Tylo', reasonCategory: 'Resource Issue', subReason: 'hcw_backout',
    chargeableStatus: 'Non-Chargeable', cancellationSource: 'Call',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));

  const saved = await stored(camp);
  assert.equal(saved.hcwName, '', 'the worker is still freed for other camps');
  assert.equal(saved.hcwContactId, null);
  const [ravi, meena] = saved.hcwAssignmentHistory;
  assert.equal(ravi.endReason, 'changed');
  assert.equal(meena.hcwContactId, 'c-meena');
  assert.equal(meena.endReason, 'cancelled_by_tylo');
  assert.equal(meena.endSubReason, 'hcw_backout');
  assert.equal(meena.endedByEmail, 'admin@tylo.local');
});

test('a worker assigned before this history existed is kept on cancel, with no invented time', async () => {
  const camp = await makeCamp({ ...RAVI, lifecycleStage: 'execution', assignmentDecision: 'assign', assignmentStatus: 'Assigned' });
  const res = await call('POST', `/camp-ops/camps/${camp._id}/close`, {
    closureType: 'Cancelled by Client', reasonCategory: 'Client Decision', subReason: 'client_cancelled',
    chargeableStatus: 'Chargeable', cancellationSource: 'Email',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [entry, ...rest] = (await stored(camp)).hcwAssignmentHistory;
  assert.equal(rest.length, 0);
  assert.equal(entry.hcwName, 'Ravi Kumar');
  assert.equal(entry.assignedAt, null);
  assert.equal(entry.endReason, 'cancelled_by_client');
});

test('refusing from Assignment, one by one or in bulk, keeps the worker', async () => {
  const setup = { ...RAVI, assignmentDecision: 'assign', assignmentStatus: 'Assigned' };
  const [one, many] = [await makeCamp(setup), await makeCamp(setup)];
  let res = await call('POST', `/camp-ops/camps/${one._id}/reject`, { rejectionReason: 'Short notice' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  res = await call('POST', '/camp-ops/camps/bulk-action', { action: 'reject', ids: [many._id], rejectionReason: 'Short notice' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  for (const camp of [one, many]) {
    const saved = await stored(camp);
    assert.equal(saved.status, 'rejected');
    assert.equal(saved.hcwName, '');
    assert.equal(saved.hcwAssignmentHistory.length, 1);
    assert.equal(saved.hcwAssignmentHistory[0].endReason, 'refused');
  }
});

test('refusing a gap override really removes the worker and records why', async () => {
  const camp = await makeCamp({
    ...RAVI, lifecycleStage: 'execution', assignmentDecision: 'assign', assignmentStatus: 'Assigned', hcwGapOverridePendingApproval: true,
  });
  const res = await call('POST', `/camp-ops/camps/${camp._id}/hcw-gap/reject`, { reason: 'Too close' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const saved = await stored(camp);
  assert.equal(saved.hcwName, '');
  assert.equal(saved.hcwContactId, null);
  assert.equal(saved.hcwAssignmentHistory[0].endReason, 'gap_rejected');
});

test('a contact name correction is not a change of worker; a typed name is not an assignment', () => {
  const camp = { ...RAVI, assignmentDecision: 'assign', assignmentStatus: 'Assigned' };
  recordHcwAssignment(camp, { actor: { id: 'u1', email: 'a@b.c' } });
  camp.hcwName = 'Ravi Kumaar';
  recordHcwAssignment(camp, {});
  assert.equal(camp.hcwAssignmentHistory.length, 1);
  const typed = { ...RAVI, assignmentDecision: '', assignmentStatus: 'Unassigned' };
  recordHcwAssignment(typed, {});
  assert.equal(typed.hcwAssignmentHistory, undefined);
});

test('selfie arrival uses the server clock, keeps every retake, and an In Time edit leaves it alone', async () => {
  const camp = await makeCamp({
    ...RAVI, campDate: day(0), startTime: '09:00', lifecycleStage: 'execution', assignmentDecision: 'assign',
    assignmentStatus: 'Assigned', latitude: 19.1197, longitude: 72.8468,
  });
  const invite = await createOrRefreshExecutionInvite(camp, { email: 'a@test' });
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#888' } }).png().toBuffer();
  const send = (inTime, latitude) => {
    const form = new FormData();
    form.set('docType', 'gps_selfie');
    form.set('inTime', inTime);
    form.set('latitude', String(latitude));
    form.set('longitude', '72.8468');
    form.set('documents', new Blob([png], { type: 'image/png' }), 'selfie.png');
    return call('POST', `/camp-execute/${invite.token}/documents`, form);
  };
  try {
    for (const [time, lat] of [['09:01', 19.2], ['09:02', 19.1198]]) {
      const res = await send(time, lat);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(JSON.stringify(res.body).includes('selfieReceipts'), false);
    }
    const receipts = (await stored(camp)).selfieReceipts;
    assert.deepEqual(receipts.map((r) => [r.type, r.source, r.phoneTime, r.withinRadius]), [
      ['in', 'executor', '09:01', false], ['in', 'executor', '09:02', true],
    ]);
    assert.ok(Math.abs(Date.now() - Date.parse(receipts[1].receivedAt)) < 60_000);

    const res = await call('PUT', `/camp-ops/camps/${camp._id}`, {
      lifecycleOnly: true, editingStage: 'execution', inTime: '09:10',
      selfieReceipts: [{ type: 'in', receivedAt: '2020-01-01T00:00:00.000Z' }], hcwAssignmentHistory: [{ hcwName: 'Fake' }],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const after = await stored(camp);
    assert.equal(after.inTime, '09:10');
    assert.deepEqual(after.selfieReceipts, receipts, 'cannot be changed through the camp form');
    assert.ok(after.hcwAssignmentHistory.every((e) => e.hcwName !== 'Fake'));
  } finally {
    for (const doc of (await stored(camp)).executionDocuments || []) {
      if (doc.storedName) fs.rmSync(path.join(uploadDir('camp-ops'), doc.storedName), { force: true });
    }
  }
});


const reschedule = (camp, patch, stage = 'execution') => call('PUT', `/camp-ops/camps/${camp._id}`, {
  lifecycleOnly: true, editingStage: stage, ...patch,
});
const ASSIGNED = { ...RAVI, lifecycleStage: 'execution', assignmentDecision: 'assign', assignmentStatus: 'Assigned', executionStatus: 'Camp Scheduled' };

test('rescheduling releases the worker, keeps their details, and frees them for any other camp', async () => {
  const camp = await makeCamp(ASSIGNED);
  const old = await createOrRefreshExecutionInvite(camp, { email: 'a@test' });
  // The form always sends the current worker back with the new date.
  let res = await reschedule(camp, { ...RAVI, assignmentDecision: 'assign', campDate: day(5) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const saved = await stored(camp);
  assert.equal(saved.campDate, day(5));
  assert.equal(saved.lifecycleStage, 'assignment');
  assert.equal(saved.assignmentStatus, 'Unassigned');
  assert.equal(saved.hcwName, '');
  assert.equal(saved.hcwContactId, null);
  assert.equal(saved.hcwAssignmentHistory.length, 1);
  assert.equal(saved.hcwAssignmentHistory[0].hcwName, 'Ravi Kumar');
  assert.equal(saved.hcwAssignmentHistory[0].endReason, 'rescheduled');
  assert.equal((await call('GET', `/camp-execute/${old.token}`)).status, 410, 'the old worker link stops');

  // Same worker, same new day and time, another camp: nothing blocks it.
  const other = await makeCamp({ campDate: day(5) });
  res = await assign(other, RAVI);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await stored(other)).hcwName, 'Ravi Kumar');
  // And the rescheduled camp takes a new worker.
  res = await assign(camp, MEENA);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual((await stored(camp)).hcwAssignmentHistory.map((e) => e.hcwName), ['Ravi Kumar', 'Meena Shah']);
});

test('a cancelled camp does not block its worker on the same day and time', async () => {
  const camp = await makeCamp({ ...ASSIGNED, campDate: day(7) });
  let res = await call('POST', `/camp-ops/camps/${camp._id}/close`, {
    closureType: 'Cancelled by Client', reasonCategory: 'Client Decision', subReason: 'client_rescheduled',
    chargeableStatus: 'Non-Chargeable', cancellationSource: 'Call',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const other = await makeCamp({ campDate: day(7) });
  res = await assign(other, RAVI);
  assert.equal(res.status, 200, JSON.stringify(res.body));
});

test('a new start time releases; an end time change, another worker, or a started camp does not', async () => {
  const moved = await makeCamp({ ...ASSIGNED, campDate: day(9) });
  assert.equal((await reschedule(moved, { startTime: '11:00' })).status, 200);
  assert.equal((await stored(moved)).hcwName, '');

  const longer = await makeCamp({ ...ASSIGNED, campDate: day(10) });
  assert.equal((await reschedule(longer, { startTime: '10:00', endTime: '15:00' })).status, 200);
  assert.equal((await stored(longer)).hcwName, 'Ravi Kumar');

  const swapped = await makeCamp({ ...ASSIGNED, campDate: day(11) });
  const res = await reschedule(swapped, { ...MEENA, assignmentDecision: 'assign', campDate: day(12) }, 'assignment');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = await stored(swapped);
  assert.equal(after.hcwName, 'Meena Shah');
  assert.equal(after.hcwAssignmentHistory[0].endReason, 'changed');

  const started = await makeCamp({ ...ASSIGNED, inTime: '10:02', campDate: day(0) });
  assert.equal((await reschedule(started, { campDate: day(1) })).status, 200);
  assert.equal((await stored(started)).hcwName, 'Ravi Kumar');
});
test('list rows leave the histories out', () => {
  const row = projectCampList({ campId: 'X', hcwAssignmentHistory: [{}], selfieReceipts: [{}] });
  assert.equal('hcwAssignmentHistory' in row, false);
  assert.equal('selfieReceipts' in row, false);
});

test('an Admin finishing a camp completes it like anyone else, and a status they choose stays', async () => {
  const done = {
    chargeableStatus: 'Chargeable', attire: 'No Issues', anyEscalation: 'No Escalation', inTime: '10:00', outTime: '14:00', kmRoundTrip: 12, actualPatients: 20, rxCount: 5,
  };
  const forms = ['doctor_form', 'patient_form'].map((docType) => ({ docType, storedName: `${docType}.pdf`, url: `/x/${docType}.pdf` }));
  const camp = await makeCamp({ ...ASSIGNED, campDate: day(-1), executionDocuments: forms });
  let res = await reschedule(camp, done);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const saved = await stored(camp);
  assert.equal(saved.lifecycleStage, 'financial');
  assert.ok(saved.markedCompleteAt, 'so the feedback message can go');

  const chosen = await makeCamp({ ...ASSIGNED, campDate: day(-3), executionStatus: 'Marked Executed' });
  res = await reschedule(chosen, { ...done, outTime: '', executionStatus: 'Camp Scheduled' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await stored(chosen)).executionStatus, 'Camp Scheduled');
});
