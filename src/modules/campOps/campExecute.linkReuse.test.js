import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  configurePersistence,
  clearPersistenceCache,
  hydratePersistence,
} from '../../store/persistence.js';
import { CampOpsCamp, CampOpsExecutionInvite } from './campOps.model.js';
import {
  createOrRefreshExecutionInvite,
  LINK_REPLACED_MESSAGE,
  resolveExecutionInvite,
  sealExecutionToken,
  unsealExecutionToken,
} from './campExecute.service.js';

let tempDir = '';

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-link-reuse-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
});

test.after(async () => {
  clearPersistenceCache();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function isoDaysFromNow(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function makeCamp(campId, days = 2) {
  return CampOpsCamp.create({
    campId,
    campDate: isoDaysFromNow(days),
    startTime: '18:00',
    status: 'approved',
    assignmentStatus: 'Assigned',
    hcwName: 'Ravi Technician',
    isDeleted: false,
  });
}

test('sealed token round-trips; tampered value is rejected', () => {
  const sealed = sealExecutionToken('AbCdEf2345');
  assert.notEqual(sealed, 'AbCdEf2345');
  assert.equal(unsealExecutionToken(sealed), 'AbCdEf2345');
  assert.equal(unsealExecutionToken(`${sealed}x`), '');
  assert.equal(unsealExecutionToken(''), '');
});

test('copying again returns the same live link (earlier shared link keeps working)', async () => {
  const camp = await makeCamp('LINK-REUSE-1');
  const first = await createOrRefreshExecutionInvite(camp, { email: 'a@test' });
  const second = await createOrRefreshExecutionInvite(camp, { email: 'b@test' });
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(second.token, first.token);
  const { invite } = await resolveExecutionInvite(first.token);
  assert.equal(invite.status, 'PENDING');
});

test('link follows the camp date when the camp is rescheduled later', async () => {
  const camp = await makeCamp('LINK-RESCHEDULE-1', 2);
  const { token } = await createOrRefreshExecutionInvite(camp, {});
  // Simulate a link minted long ago whose saved expiry has already passed.
  const invite = await CampOpsExecutionInvite.findOne({ campRefId: camp._id, status: 'PENDING' });
  invite.expiresAt = new Date(Date.now() - 60 * 1000).toISOString();
  await invite.save();
  // Camp date is still in the future → link must stay valid.
  const resolved = await resolveExecutionInvite(token);
  assert.equal(resolved.invite.status, 'PENDING');
});

test('legacy link without a stored token is replaced and says so', async () => {
  const camp = await makeCamp('LINK-LEGACY-1');
  const first = await createOrRefreshExecutionInvite(camp, {});
  const legacy = await CampOpsExecutionInvite.findOne({ campRefId: camp._id, status: 'PENDING' });
  legacy.tokenSealed = 'unreadable-legacy-value';
  await legacy.save();
  const second = await createOrRefreshExecutionInvite(camp, {});
  assert.equal(second.reused, false);
  assert.notEqual(second.token, first.token);
  await assert.rejects(() => resolveExecutionInvite(first.token), (err) => {
    assert.equal(err.code, 'LINK_REPLACED');
    assert.equal(err.message, LINK_REPLACED_MESSAGE);
    return true;
  });
});
