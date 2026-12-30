import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { writeAudit } from '../../utils/audit.js';
import { maybeCorrectStuckOvertimeOnBoot } from '../../utils/applyRulesToExistingDataOnBoot.js';
import { User } from '../users/user.model.js';
import { applyCampBusinessLogic } from './campOps.lifecycle.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from './campOps.model.js';
import { listCampRepairs } from './campRepairs.js';
import campOpsRoutes from './campOps.routes.js';

let dir = '';
let server = null;
let put = null;
let client = null;
let seq = 0;
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-overtime-'));
  configurePersistence({ backend: 'file', dataDirectory: dir });
  await hydratePersistence();
  const user = await User.create({
    email: 'admin@tylo.local', username: 'admin@tylo.local', fullName: 'Admin', passwordHash: 'x',
    isActive: true, tokenVersion: 0, roleIds: [], systemRole: 'Super Admin', grantedPermissions: ['*'],
  });
  client = await CampOpsClient.create({ name: 'Acme', code: 'ACM', isDeleted: false });
  await CampOpsClientMaster.create({
    clientId: client._id, clientName: 'Acme', programName: 'Screening', campName: 'BMD', campDuration: '4:00', otUnit: 400, executedCampUnit: 5000, isActive: true, isDeleted: false,
  });
  const app = express();
  app.use(express.json());
  app.use('/camp-ops', campOpsRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const token = jwt.sign({ sub: String(user._id), email: user.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  put = async (camp, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/camp-ops/camps/${camp._id}`, {
      method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return CampOpsCamp.findById(camp._id);
  };
});
test.after(() => {
  server?.close();
  clearPersistenceCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 09:00 to 15:13 is 2 h 13 min over the programme's 4 hours: 886.67 at 400 an hour. */
const makeCamp = (extra = {}) => {
  seq += 1;
  return CampOpsCamp.create({
    campId: `OT-${seq}`, clientId: client._id, clientName: 'Acme', campaignType: 'Screening', campaignName: 'BMD', doctorName: `Rao ${seq}`, doctorCode: `D${seq}`, speciality: 'Cardiology', campAddress: '1 Main Road', state: 'Karnataka', district: 'Bengaluru', city: 'Bengaluru', zone: 'South Zone', pincode: '560001', hq: 'Bengaluru', expectedPatients: 20,
    contactPersons: [{ level: 'TM', name: 'Asha', phone: '9876543210' }], requestDate: '2026-12-01', source: 'excel',
    campDate: `2026-12-${10 + seq}`, startTime: '09:00', endTime: '13:00', durationHours: 4, inTime: '09:00', outTime: '15:13',
    totalHours: 6.22, extraHours: 2.22, overtimeRevenue: 886.67, campRevenue: 5000, travelRevenue: 0, otherRevenue: 0, totalRevenue: 5886.67,
    status: 'executed', lifecycleStage: 'financial', executionStatus: 'Camp Completed', chargeableStatus: 'Chargeable', isDeleted: false, ...extra,
  });
};
const amounts = (camp) => [camp.overtimeRevenue, camp.totalRevenue];

test('saving a new Out Time saves the overtime for it', async () => {
  const camp = await makeCamp();
  // The Execution stage sends the old amounts along; the server works the overtime out itself.
  let saved = await put(camp, { editingStage: 'execution', inTime: '09:00', outTime: '16:00', overtimeRevenue: 886.67 });
  assert.deepEqual([saved.totalHours, ...amounts(saved)], [7, 1200, 6200]);
  saved = await put(camp, { editingStage: 'execution', inTime: '09:00', outTime: '14:30' });
  assert.deepEqual(amounts(saved), [600, 5600]);
  saved = await put(camp, { editingStage: 'execution', inTime: '09:00', outTime: '12:45' });
  assert.deepEqual(amounts(saved), [0, 5000], 'no overtime left');

  // Typed for these times: stays until the times change again.
  saved = await put(camp, { editingStage: 'financial', outTime: '16:00', overtimeRevenue: 900, totalRevenue: 5900 });
  assert.equal(saved.overtimeRevenue, 900);
  saved = await put(camp, { editingStage: 'execution', inTime: '09:00', outTime: '16:00', patientsCount: 5 });
  assert.equal(saved.overtimeRevenue, 900);
  saved = await put(camp, { editingStage: 'execution', inTime: '09:00', outTime: '15:00' });
  assert.equal(saved.overtimeRevenue, 800);
});

test('times changed on the HCW form are found later; a settled camp changes only by an edit', () => {
  const pricing = { otUnit: 400, campDuration: '4:00', executedCampUnit: 5000 };
  const camp = (extra) => ({ inTime: '09:00', outTime: '16:00', totalHours: 6.22, overtimeRevenue: 886.67, campRevenue: 5000, chargeableStatus: 'Chargeable', status: 'executed', ...extra });
  assert.equal(applyCampBusinessLogic(camp(), { pricing }).camp.overtimeRevenue, 1200);
  const settled = { paymentSubmitStatus: 'payment_confirmed' };
  assert.equal(applyCampBusinessLogic(camp(settled), { pricing }).camp.overtimeRevenue, 886.67);
  assert.equal(applyCampBusinessLogic(camp(settled), { pricing, previous: camp({ ...settled, outTime: '15:13' }) }).camp.overtimeRevenue, 1200);
  assert.equal(applyCampBusinessLogic(camp(), { pricing: { ...pricing, otUnit: 0 } }).camp.overtimeRevenue, 886.67, 'no rate: a typed amount stays');
});

test('camps already stuck on their earlier times are corrected once, typed amounts are not', async () => {
  const now = { outTime: '16:00', totalHours: 7, extraHours: 3 };
  const stuck = await makeCamp(now);
  const rounded = await makeCamp({ ...now, overtimeRevenue: 888 });
  const paid = await makeCamp({ ...now, financePaymentStatus: 'paid' });
  const typed = await makeCamp({ ...now, overtimeRevenue: 1000 });
  for (const camp of [stuck, rounded, paid, typed]) {
    await writeAudit({ action: 'camp_ops.update', entityType: 'camp_ops_camp', entityId: camp._id, before: { inTime: '09:00', outTime: '15:13', totalHours: 6.22 }, after: { inTime: '09:00', outTime: '16:00', totalHours: 7 } });
  }
  const result = await maybeCorrectStuckOvertimeOnBoot();
  assert.deepEqual(result.corrected.map((row) => [row.campId, row.after]), [[stuck.campId, 1200], [rounded.campId, 1200]]);
  assert.deepEqual(result.left.map((row) => row.campId), [paid.campId]);
  assert.deepEqual(amounts(await CampOpsCamp.findById(stuck._id)), [1200, 6200]);
  assert.equal((await CampOpsCamp.findById(typed._id)).overtimeRevenue, 1000);
  assert.equal(await maybeCorrectStuckOvertimeOnBoot(), null);
  const { rows } = await listCampRepairs({ systemRole: 'Super Admin' });
  assert.deepEqual(rows.filter((row) => row.repair === 'times').map((row) => row.result), ['left', 'repaired', 'repaired']);
});
