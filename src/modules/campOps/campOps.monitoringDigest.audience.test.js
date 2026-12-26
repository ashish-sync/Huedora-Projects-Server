import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';
import { configurePersistence } from '../../store/persistence.js';
import { EmailDelivery } from '../emailCenter/emailCenter.model.js';
import { updateEmailTrigger } from '../emailCenter/emailCenter.service.js';
import { User } from '../users/user.model.js';
import { CampOpsCamp, CampOpsClientMaster } from './campOps.model.js';
import { MONITORING_DIGEST_TRIGGER, UNASSIGNED_CAMPS_TRIGGER, runCampMonitoringDigest } from './campOps.monitoringDigest.js';
import { istTodayIso } from './istTime.js';

const now = new Date('2026-12-26T14:00:00.000Z');
let folder;

before(async () => {
  process.env.MONITORING_DIGEST_ALLOW_UNCONFIGURED = 'true';
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-audience-'));
  configurePersistence({ persistenceMode: 'file', directory: folder });

  const person = (name, reportingManagerId = null, isActive = true, more = {}) => User.create({
    fullName: name, email: `${name}@example.test`, isActive, reportingManagerId, ...more,
  });
  const head = await person('head');
  const lead = await person('lead', head._id);
  await person('asha', lead._id);
  await person('ravi', head._id);
  await person('idle', head._id);
  await person('left', lead._id, false);
  await person('outsider');
  await person('admin', null, true, { systemRole: 'Admin' });
  await person('super', null, true, { systemRole: 'Super Admin' });
  await person('exadmin', null, false, { systemRole: 'Admin' });
  // Admin by role, but the app shows Team Leaders only their team's camps.
  await person('teamlead', null, true, { systemRole: 'Admin', designation: 'Team Leader' });

  const master = (clientId, programName, emails) => CampOpsClientMaster.create({
    clientId, clientName: clientId, programName, campName: 'Bone Density', isActive: true, assignedUserEmails: emails,
  });
  await master('sun', 'Ortho', ['asha@example.test']);
  // Same client, another programme: Asha must not see it.
  await master('sun', 'Cardio', ['ravi@example.test', 'left@example.test']);
  await master('med', 'Ortho', ['ravi@example.test']);
  await master('none', 'Ortho', ['idle@example.test']);

  const camp = (campId, clientId, campaignType) => CampOpsCamp.create({
    campId, clientId, clientName: clientId, campaignType, campaignName: 'Bone Density', campDate: istTodayIso(now),
    startTime: '09:00', status: 'Assigned', assignmentStatus: 'Assigned', assignmentDecision: 'accepted',
    hcwContactId: 'h1', hcwName: 'Worker', city: 'Pune',
  });
  await camp('CAMP-A', 'sun', 'Ortho');
  await camp('CAMP-B', 'sun', 'Cardio');
  await camp('CAMP-C', 'med', 'Ortho');
  await camp('CAMP-D', 'loose', 'Ortho');
});

after(() => {
  delete process.env.MONITORING_DIGEST_ALLOW_UNCONFIGURED;
  fs.rmSync(folder, { recursive: true, force: true });
});

it('sends each person only their own camps, and managers their team’s', async () => {
  const result = await runCampMonitoringDigest({ now });
  const sent = {};
  for (const row of await EmailDelivery.find({ isDeleted: false, triggerCode: MONITORING_DIGEST_TRIGGER })) {
    const camps = (text) => [...new Set(String(text).match(/CAMP-[A-D]/g))].sort().join(' ');
    assert.equal(camps(row.html), camps(row.text));
    sent[row.to[0].split('@')[0]] = [camps(row.html), row.meta.total];
  }
  assert.deepEqual(sent, {
    asha: ['CAMP-A', 1],
    ravi: ['CAMP-B CAMP-C', 2],
    lead: ['CAMP-A', 1],
    head: ['CAMP-A CAMP-B CAMP-C', 3],
  });
  assert.equal(result.total, 4);
  assert.equal(result.unassigned, 1);
  assert.equal(result.queued, 4);
});

it('tells Admins, once a day, about the camps nobody received', async () => {
  await runCampMonitoringDigest({ now });
  const rows = await EmailDelivery.find({ isDeleted: false, triggerCode: UNASSIGNED_CAMPS_TRIGGER });
  assert.deepEqual(rows.map((row) => row.to[0]).sort(), ['admin@example.test', 'super@example.test']);
  for (const row of rows) {
    assert.match(row.subject, /^1 camp with no assigned user/);
    for (const body of [row.html, row.text]) {
      assert.deepEqual([...new Set(body.match(/CAMP-[A-D]/g))], ['CAMP-D']);
      assert.match(body, /Ortho · Bone Density/);
    }
    assert.doesNotMatch(row.html, /\{\{/);
  }
});

it('sends Admins nothing while their rule is off', async () => {
  await updateEmailTrigger(UNASSIGNED_CAMPS_TRIGGER, { emailEnabled: false });
  const nextDay = new Date(now.getTime() + 86_400_000);
  await CampOpsCamp.create({
    campId: 'CAMP-E', clientId: 'loose', clientName: 'loose', campaignType: 'Ortho', campaignName: 'Bone Density',
    campDate: istTodayIso(nextDay), startTime: '09:00', status: 'Assigned', assignmentStatus: 'Assigned',
    assignmentDecision: 'accepted', hcwContactId: 'h1', hcwName: 'Worker', city: 'Pune',
  });
  const result = await runCampMonitoringDigest({ now: nextDay });
  assert.equal(result.reason, 'no_recipients');
  assert.equal(result.unassigned, 1);
  assert.equal(result.adminsQueued, 0);
});

it('still tells Admins when nobody at all gets the daily email', async () => {
  await updateEmailTrigger(UNASSIGNED_CAMPS_TRIGGER, { emailEnabled: true });
  const result = await runCampMonitoringDigest({ now: new Date(now.getTime() + 86_400_000) });
  assert.equal(result.reason, 'no_recipients');
  assert.equal(result.adminsQueued, 2);
});
