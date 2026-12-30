import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configurePersistence, clearPersistenceCache, hydratePersistence } from '../../store/persistence.js';
import { CampOpsCamp, CampOpsExecutionInvite } from './campOps.model.js';
import {
  applyExecutorDraft, applyGpsCaptureInTime, applyGpsCaptureOutTime, assertInviteEditable, createOrRefreshExecutionInvite, executorSubmitBlockers, publicExecutionContext, resolveExecutionInvite,
} from './campExecute.service.js';
import { recordSelfieReceipt } from './campAccountability.js';
import { reopenActivityForm } from './campFormReopen.js';

let tempDir = '';
test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-form-reopen-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
});
test.after(() => {
  clearPersistenceCache();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const day = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const actor = { id: 'u1', email: 'ramesh@demo.test' };
const reason = 'GPS selfie is missing';
let n = 0;

/** A camp whose HCW has submitted the form, with their link. */
async function submitted(fields = {}, start = {}) {
  n += 1;
  const camp = await CampOpsCamp.create({
    campId: `REOPEN-${n}`, campDate: day(1), startTime: '18:00', status: 'approved', lifecycleStage: 'execution',
    assignmentDecision: 'assign', assignmentStatus: 'Assigned', hcwName: 'Ravi', actualPatients: 20, isDeleted: false, ...start,
  });
  const { token } = await createOrRefreshExecutionInvite(camp, actor);
  const at = new Date().toISOString();
  const { invite } = await resolveExecutionInvite(token);
  Object.assign(invite, { status: 'SUBMITTED', submittedAt: at });
  await invite.save();
  Object.assign(camp, { executorFormStatus: 'submitted', executorSubmittedAt: at, ...fields });
  await camp.save();
  return { camp, token };
}
const pause = () => new Promise((resolve) => { setTimeout(resolve, 5); });
/** Another HCW takes over, clearly after what came before and before what follows. */
async function replaceHcw(camp) {
  await pause();
  Object.assign(camp, { hcwName: 'Meena', hcwAssignmentHistory: [{ hcwName: 'Meena', assignedAt: new Date().toISOString(), endedAt: null }] });
  await camp.save();
  await pause();
}
const isLocked = async (token) => {
  const { invite, camp } = await resolveExecutionInvite(token);
  return publicExecutionContext(invite, camp).invite.locked;
};

test('the same link opens again, what was filled in stays, and the reason is kept', async () => {
  const { camp, token } = await submitted();
  const sentAt = camp.executorSubmittedAt;
  assert.equal(await isLocked(token), true);

  assert.deepEqual(await reopenActivityForm(camp, { reason: `  ${reason} `, actor }), { sameLink: true });

  assert.equal(await isLocked(token), false);
  const open = await resolveExecutionInvite(token);
  await assertInviteEditable(open.invite, open.camp);
  assert.equal(open.camp.executorFormStatus, 'draft');
  assert.equal(open.camp.executorSubmittedAt, null);
  assert.equal(open.invite.submittedAt, null);
  assert.equal(open.camp.actualPatients, 20);
  assert.equal(publicExecutionContext(open.invite, open.camp).invite.reopenReason, reason);
  const [{ at, ...entry }] = open.camp.executorFormReopens;
  assert.ok(at);
  assert.deepEqual(entry, { byId: 'u1', byEmail: actor.email, reason, submittedAt: sentAt });
  // Copying the link hands back the one the HCW already has.
  assert.equal((await createOrRefreshExecutionInvite(open.camp, actor)).token, token);
});

test('after the HCW was changed, the earlier worker’s link stays closed and a new one works', async () => {
  const { camp, token } = await submitted();
  await replaceHcw(camp);
  assert.deepEqual(await reopenActivityForm(camp, { reason, actor }), { sameLink: false });
  await assert.rejects(resolveExecutionInvite(token), { code: 'LINK_REPLACED' });
  const fresh = await createOrRefreshExecutionInvite(camp, actor);
  assert.notEqual(fresh.token, token);
  assert.equal(await isLocked(fresh.token), false);
});

test('refused for a camp with no HCW', async () => {
  const { camp } = await submitted({}, { hcwName: '' });
  await assert.rejects(reopenActivityForm(camp, { reason, actor }), { code: 'VALIDATION_ERROR' });
});

test('refused without a reason, when not submitted, complete, cancelled or past 72 hours', async () => {
  const refuse = async (fields, code, given = reason) => {
    const { camp } = await submitted(fields);
    await assert.rejects(reopenActivityForm(camp, { reason: given, actor }), { code });
    const [invite] = await CampOpsExecutionInvite.find({ campRefId: camp._id });
    assert.equal(invite.status, 'SUBMITTED');
  };
  await refuse({}, 'VALIDATION_ERROR', ' ok ');
  await refuse({}, 'VALIDATION_ERROR', { a: 1 });
  await refuse({}, 'VALIDATION_ERROR', 'x'.repeat(301));
  await refuse({ executorFormStatus: 'draft' }, 'FORM_NOT_SUBMITTED');
  await refuse({ lifecycleStage: 'financial', status: 'executed' }, 'VALIDATION_ERROR');
  await refuse({ status: 'cancelled' }, 'VALIDATION_ERROR');
  await refuse({ campDate: day(-5) }, 'LINK_EXPIRED');
});

test('an HCW replaced after the reopening loses the link; the new HCW gets their own', async () => {
  const { camp, token } = await submitted();
  await reopenActivityForm(camp, { reason, actor });
  await replaceHcw(camp);
  const fresh = await createOrRefreshExecutionInvite(camp, actor);
  assert.notEqual(fresh.token, token);
  await assert.rejects(resolveExecutionInvite(token), { code: 'LINK_REPLACED' });
});

test('a camp completed or cancelled while the form is reopened locks it again', async () => {
  for (const fields of [{ lifecycleStage: 'financial', status: 'executed' }, { status: 'cancelled' }]) {
    const { camp, token } = await submitted();
    await reopenActivityForm(camp, { reason, actor });
    Object.assign(camp, fields);
    await camp.save();
    const open = await resolveExecutionInvite(token);
    const { invite } = publicExecutionContext(open.invite, open.camp);
    assert.deepEqual([invite.locked, invite.closed, invite.reopenReason], [true, true, '']);
    await assert.rejects(assertInviteEditable(open.invite, open.camp), { code: 'CAMP_CLOSED' });
  }
});

const onCampDay = (type, source = 'executor', receivedAt = new Date().toISOString()) => ({ type, source, receivedAt });
const today = { campDate: day(0), startTime: '09:00' };

test('a selfie taken again keeps the first In Time and Out Time', async () => {
  const { camp } = await submitted({ inTime: '09:05', outTime: '13:00', selfieReceipts: [onCampDay('in'), onCampDay('out')] }, today);
  await reopenActivityForm(camp, { reason, actor });
  applyExecutorDraft(camp, { inTime: '15:00', outTime: '18:00' });
  applyGpsCaptureInTime(camp, '15:00');
  applyGpsCaptureOutTime(camp, '18:00');
  assert.deepEqual([camp.inTime, camp.outTime], ['09:05', '13:00']);
});

test('the time does follow the new selfie when the first came before the camp day, or there was none', async () => {
  const early = [onCampDay('in', 'executor', new Date(Date.now() - 3 * 86_400_000).toISOString())];
  for (const selfieReceipts of [early, []]) {
    const { camp } = await submitted({ inTime: '09:05', selfieReceipts }, today);
    await reopenActivityForm(camp, { reason, actor });
    applyGpsCaptureInTime(camp, '10:30');
    assert.equal(camp.inTime, '10:30');
  }
});

test('an HCW who has left the clinic can submit once staff add the photo, but not with their own far-away one', async () => {
  const far = { latitude: 19.5, longitude: 72.9, withinRadius: false };
  const { camp } = await submitted({
    inTime: '09:05', rxCount: 1, executorGps: far, latitude: 19.07, longitude: 72.87, selfieReceipts: [onCampDay('in')],
    executionDocuments: ['doctor_form', 'patient_form', 'gps_selfie'].map((docType) => ({ docType, storedName: docType })),
  }, today);
  await reopenActivityForm(camp, { reason, actor });
  assert.match(executorSubmitBlockers(camp).join(), /within 250 m/);
  recordSelfieReceipt(camp, { docType: 'gps_selfie', source: 'staff' });
  assert.deepEqual(executorSubmitBlockers(camp), []);
  camp.executionDocuments = [];
  assert.match(executorSubmitBlockers(camp).join(), /Capture GPS Selfie/);
});
