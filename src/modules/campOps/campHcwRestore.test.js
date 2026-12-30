import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  clearPersistenceCache, configurePersistence, hydratePersistence, loadCollection, saveCollection,
} from '../../store/persistence.js';
import { maybeRestoreLostHcwsOnBoot } from '../../utils/applyRulesToExistingDataOnBoot.js';
import { writeAudit } from '../../utils/audit.js';
import { restoreLostHcws } from './campHcwRestore.js';
import { listCampRepairs } from './campRepairs.js';
import { dueCampOneMessages } from './campOneMessages.js';
import { addDays } from './campMessageLayout.js';
import { istTodayIso } from './istTime.js';

let dir = '';
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hcw-restore-'));
  configurePersistence({ backend: 'file', dataDirectory: dir });
  await hydratePersistence();
});
test.after(() => {
  clearPersistenceCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

const id = (n) => String(n).padStart(24, '0');
const DAY = addDays(istTodayIso(), 5);
const RAVI = { hcwContactId: id(901), hcwName: 'Ravi Kumar', hcwContact: '9876543210', hcwCategory: 'Technician' };
const entry = (endReason, extra = {}) => ({ ...RAVI, assignedAt: '2026-12-24T05:00:00.000Z', endedAt: '2026-12-26T05:00:00.000Z', endReason, ...extra });
const camp = (n, extra) => ({
  _id: id(n), campId: `C-${n}`, isDeleted: false, clientName: 'Acme', campDate: DAY, startTime: '10:30', endTime: '12:30',
  hcwContactId: null, hcwName: '', hcwContact: '', hcwCategory: '', assignmentStatus: 'Unassigned', ...extra,
});
const moved = (n, extra = {}) => camp(n, {
  status: 'approved', lifecycleStage: 'assignment', assignmentDecision: '', executionStatus: 'Camp Scheduled', hcwAssignmentHistory: [entry('rescheduled')], ...extra,
});
const cancelled = (n, extra = {}) => camp(n, {
  status: 'cancelled', cancelledBy: 'brand', lifecycleStage: 'financial', assignmentDecision: 'refuse', executionStatus: 'Cancelled by Client', ...extra,
});

test('existing camps get back the HCW they lost, once, and only when it is safe', async () => {
  await saveCollection('contacts', [{ _id: RAVI.hcwContactId, name: 'Ravi Kumar', contact: '9876543210', isDeleted: false }], { allowDestructiveSync: true });
  await saveCollection('camp_ops_camps', [
    moved(1),
    moved(2, { startTime: '11:00', endTime: '13:00' }), // now overlaps camp 1
    moved(3, { campDate: addDays(DAY, 1), hcwAssignmentHistory: [entry('removed')] }), // staff took them off
    moved(4, { campDate: addDays(DAY, 2), hcwName: 'Meena Shah', hcwContactId: id(902), assignmentStatus: 'Assigned', assignmentDecision: 'assign' }),
    moved(5, { campDate: addDays(DAY, 3), hcwBackout: { at: '2026-12-25T05:00:00.000Z', phone: '919876543210' } }),
    moved(6, { campDate: addDays(DAY, 4), hcwAssignmentHistory: [entry('rescheduled', { hcwContactId: id(999) })] }),
    cancelled(7, { hcwAssignmentHistory: [entry('cancelled_by_client')] }),
    cancelled(8), // cancelled before the history was kept
    cancelled(9), // never had an HCW
  ], { allowDestructiveSync: true });
  await writeAudit({
    action: 'camp_ops.close', entityType: 'camp_ops_camp', entityId: id(8), reason: 'x',
    before: { ...RAVI, status: 'approved' }, after: { status: 'cancelled' },
  });

  const preview = await restoreLostHcws({ dryRun: true });
  assert.equal(preview.updated, 0);
  assert.equal((await loadCollection('camp_ops_camps')).find((c) => c._id === id(1)).hcwName, '');

  const result = await maybeRestoreLostHcwsOnBoot();
  assert.deepEqual(result.movedRestored, ['C-1']);
  assert.deepEqual(result.movedLeft, [
    { campId: 'C-2', reason: 'clashes with camp C-1' },
    { campId: 'C-5', reason: 'HCW said they cannot attend' },
    { campId: 'C-6', reason: 'HCW is not in the Contact Directory' },
  ]);
  assert.deepEqual(result.cancelledRestored, ['C-7', 'C-8']);

  const rows = Object.fromEntries((await loadCollection('camp_ops_camps')).map((c) => [c.campId, c]));
  const back = rows['C-1'];
  assert.deepEqual([back.hcwName, back.hcwContactId, back.hcwContact, back.assignmentStatus, back.assignmentDecision, back.lifecycleStage],
    ['Ravi Kumar', RAVI.hcwContactId, '9876543210', 'Assigned', 'assign', 'execution']);
  assert.deepEqual(back.hcwAssignmentHistory.map((e) => e.endReason || 'open'), ['rescheduled', 'open']);
  assert.equal(rows['C-3'].hcwName, '');
  assert.equal(rows['C-4'].hcwName, 'Meena Shah');
  for (const key of ['C-7', 'C-8']) {
    assert.deepEqual([rows[key].hcwName, rows[key].hcwContact, rows[key].status, rows[key].assignmentDecision], ['Ravi Kumar', '9876543210', 'cancelled', 'refuse']);
  }
  assert.equal(rows['C-9'].hcwName, '');

  // The HCW is told again, with the camp's time as it is now; a cancelled camp sends nothing.
  const at = new Date(`${addDays(DAY, -3)}T11:00:00+05:30`);
  const fresh = { ...back, hcwAssignmentHistory: [{ ...back.hcwAssignmentHistory[1], assignedAt: new Date(at.getTime() - 600_000).toISOString() }] };
  assert.ok(dueCampOneMessages(fresh, at).includes('campAssigned'));
  assert.deepEqual(dueCampOneMessages(rows['C-7'], at), []);

  assert.equal(await maybeRestoreLostHcwsOnBoot(), null, 'never runs twice');

  // The admin list: what was done, what was left and why, with the camp as it is now.
  const { jobs, rows: listed } = await listCampRepairs({ systemRole: 'Super Admin' });
  assert.equal(jobs.hcw.status, 'completed');
  assert.equal(jobs.overtime.status, 'not_run');
  const line = (campId) => listed.find((row) => row.campId === campId);
  assert.equal(listed.length, 6);
  assert.deepEqual([line('C-1').result, line('C-1').cause, line('C-1').hcwName], ['repaired', 'moved', 'Ravi Kumar']);
  assert.deepEqual([line('C-2').result, line('C-2').reason, line('C-2').hcwName], ['left', 'clashes with camp C-1', '']);
  assert.equal(line('C-7').cause, 'cancelled');
  // An Admin sees only the camps of their own team's programmes.
  await saveCollection('camp_ops_client_masters', [{ _id: id(70), clientId: id(71), programName: 'Cardio', campName: 'ECG', assignedUserEmails: ['asha@tylo.local'], isDeleted: false }], { allowDestructiveSync: true });
  assert.deepEqual((await listCampRepairs({ _id: id(5), systemRole: 'Admin', email: 'other@tylo.local' })).rows, []);
});
