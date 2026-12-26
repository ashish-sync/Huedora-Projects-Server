import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';
import { configurePersistence } from '../../store/persistence.js';
import { EmailDelivery } from '../emailCenter/emailCenter.model.js';
import { User } from '../users/user.model.js';
import { CampOpsCamp, CampOpsClientMaster } from './campOps.model.js';
import { runCampMonitoringDigest } from './campOps.monitoringDigest.js';
import { istTodayIso } from './istTime.js';

const now = new Date('2026-12-26T14:00:00.000Z');
let folder;

before(async () => {
  process.env.MONITORING_DIGEST_ALLOW_UNCONFIGURED = 'true';
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-audience-'));
  configurePersistence({ persistenceMode: 'file', directory: folder });

  const person = (name, reportingManagerId = null, isActive = true) => User.create({
    fullName: name, email: `${name}@example.test`, isActive, reportingManagerId,
  });
  const head = await person('head');
  const lead = await person('lead', head._id);
  await person('asha', lead._id);
  await person('ravi', head._id);
  await person('idle', head._id);
  await person('left', lead._id, false);
  await person('outsider');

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
  for (const row of await EmailDelivery.find({ isDeleted: false })) {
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
