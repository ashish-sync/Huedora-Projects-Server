import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configurePersistence } from '../../store/persistence.js';
import { CampOpsClientMaster } from '../campOps/campOps.model.js';
import { resolveCampClientScope } from '../campOps/campOps.clientAccess.js';
import { Notification } from '../notifications/notification.model.js';
import { findAccessGaps } from './accessGaps.js';
import { moveReportsUp } from './user.hierarchy.js';
import { User } from './user.model.js';

const fresh = () => configurePersistence({ backend: 'file', dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'access-gaps-')) });
const person = (name, manager = null, more = {}) => User.create({
  fullName: name, email: `${name}@tylo.test`, systemRole: 'User', isActive: true, isDeleted: false, roleIds: [], reportingManagerId: manager ? String(manager._id) : null, ...more,
});
const program = (programName, emails, more = {}) => CampOpsClientMaster.create({ clientId: programName, clientName: 'Demo', programName, campName: 'BMD', isDeleted: false, assignedUserEmails: emails, ...more });
const managerOf = async (user) => (await User.findOne({ _id: user._id })).reportingManagerId;
const leave = async (user, how = { isActive: false }) => {
  Object.assign(user, how);
  await user.save();
  return moveReportsUp(user);
};

test('when a manager leaves, the team moves up and those above still see its programs', async () => {
  fresh();
  const boss = await person('boss', null, { systemRole: 'Super Admin' });
  await person('oldboss', null, { systemRole: 'Super Admin', isActive: false });
  const head = await person('head', boss);
  const anita = await person('anita', head);
  const ramesh = await person('ramesh', anita);
  const sunil = await person('sunil', anita);
  await program('Cardio', [ramesh.email]);

  await leave(anita);
  assert.equal(await managerOf(ramesh), String(head._id));
  assert.equal(await managerOf(sunil), String(head._id));
  assert.equal((await resolveCampClientScope(head)).length, 1);
  let [note, ...rest] = await Notification.find({});
  assert.equal(rest.length, 0, 'active Super Admins only');
  assert.equal(String(note.userId), String(boss._id));
  assert.equal(note.title, 'anita is no longer active: 2 people moved to head');
  assert.equal(note.entityType, 'access_check');

  // Deleted, and with nobody above
  await Notification.deleteMany({});
  head.reportingManagerId = null;
  await head.save({ clearKeys: ['reportingManagerId'] });
  await leave(head, { isDeleted: true });
  assert.equal(await managerOf(ramesh), null);
  [note, ...rest] = await Notification.find({});
  assert.match(note.title, /2 people have no reporting manager/);
});

test('managers who left earlier are skipped, and nobody is told when no one reported to them', async () => {
  fresh();
  const boss = await person('boss', null, { systemRole: 'Super Admin' });
  const gone = await person('gone', boss, { isActive: false });
  const anita = await person('anita', gone);
  const ramesh = await person('ramesh', anita);
  await leave(anita);
  assert.equal(await managerOf(ramesh), String(boss._id));
  await Notification.deleteMany({});
  await leave(ramesh);
  assert.equal((await Notification.find({})).length, 0);
});

test('the check lists exactly what is missing', async () => {
  fresh();
  const boss = await person('boss', null, { systemRole: 'Super Admin' });
  const gone = await person('gone', boss, { isActive: false });
  const anita = await person('anita', boss, { systemRole: 'Admin' });
  const middle = await person('middle', anita);
  await person('ramesh', middle);
  await person('stale', gone);
  await person('alone');
  await person('nakul', boss, { systemRole: 'Admin' });
  const lead = await person('lead', boss, { systemRole: 'Admin' });
  await person('newbie', lead);
  assert.deepEqual((await findAccessGaps()).adminsSeeingNothing, [], 'nothing is limited before any program has an assigned user');

  await program('Cardio', ['ramesh@tylo.test']);
  await program('Neuro', []);
  await program('Ortho', ['gone@tylo.test']);
  await program('Closed', [], { isActive: false });
  const gaps = await findAccessGaps();
  const short = (rows) => rows.map((row) => `${row.name}: ${row.reason}`);
  assert.deepEqual(short(gaps.noManager), ['alone: No reporting manager', 'stale: Reports to gone, who is no longer active']);
  assert.deepEqual(short(gaps.adminsSeeingNothing), ['lead: No programs assigned to them or their team', 'nakul: No team and no assigned programs']);
  assert.deepEqual(short(gaps.programs), ['Demo, Neuro, BMD: Nobody assigned', 'Demo, Ortho, BMD: Assigned only to gone@tylo.test, not an active user']);
  assert.equal(gaps.total, 6);
  // The check agrees with what each Admin is really shown.
  for (const admin of await User.find({ systemRole: 'Admin' })) {
    assert.equal((await resolveCampClientScope(admin)).length === 0, gaps.adminsSeeingNothing.some((row) => row.id === String(admin._id)), admin.fullName);
  }
});
