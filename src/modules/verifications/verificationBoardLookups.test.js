import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configurePersistence } from '../../store/persistence.js';
import { VerificationRecord, VerificationInvite } from './verification.model.js';
import { Contact } from '../contacts/contact.model.js';
import {
  boardLookupKey,
  pickPendingInvite,
  prefetchBoardLookups,
  prefetchPendingInvites,
} from './verificationBoardLookups.js';

// Isolated file store: never touch the developer's data/ folder.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-board-'));
configurePersistence({ backend: 'file', dataDirectory: dir });
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('prefetch matches the old per-device queries', async () => {
  const campaign = { _id: 'camp-2026-12', periodKey: '2026-12' };
  const other = { _id: 'camp-2026-11', periodKey: '2026-11' };
  const assets = [
    { _id: 'a1', contactId: 'c1' },
    { _id: 'a2', contactId: 'c-deleted' },
    { _id: 'a3', contactId: null },
  ];
  await Contact.create({ _id: 'c1', name: 'Priya', isDeleted: false });
  await Contact.create({ _id: 'c-deleted', name: 'Gone', isDeleted: true });
  const r1 = await VerificationRecord.create({ campaignId: campaign._id, assetId: 'a1', isDeleted: false, status: 'IN_PROGRESS' });
  await VerificationRecord.create({ campaignId: campaign._id, assetId: 'a1', isDeleted: false, status: 'DUPLICATE' });
  await VerificationRecord.create({ campaignId: other._id, assetId: 'a2', isDeleted: false });
  await VerificationRecord.create({ campaignId: campaign._id, assetId: 'a3', isDeleted: true });

  const { recordByAsset, contactById } = await prefetchBoardLookups(campaign, assets);

  // First match wins, like findOne(); other campaigns and deleted rows excluded.
  assert.equal(String(recordByAsset.get('a1')._id), String(r1._id));
  assert.equal(recordByAsset.get('a1').status, 'IN_PROGRESS');
  assert.equal(recordByAsset.has('a2'), false);
  assert.equal(recordByAsset.has('a3'), false);
  for (const a of assets) {
    const old = await VerificationRecord.findOne({ campaignId: campaign._id, assetId: a._id, isDeleted: false });
    assert.equal(recordByAsset.get(boardLookupKey(a._id))?._id ?? null, old?._id ?? null);
  }
  assert.equal(contactById.get('c1').name, 'Priya');
  assert.equal(contactById.has('c-deleted'), false);
});

test('pending invite pick matches the old find(...)[0] per round', async () => {
  const rec = { _id: 'rec-1' };
  const rec2 = { _id: 'rec-2' };
  await VerificationInvite.create({ _id: 'i1', recordId: 'rec-1', round: 1, status: 'SENT', isDeleted: false });
  await VerificationInvite.create({ _id: 'i2', recordId: 'rec-1', round: 1, status: 'PENDING', isDeleted: false });
  await VerificationInvite.create({ _id: 'i3', recordId: 'rec-1', round: 2, status: 'PENDING', isDeleted: false });
  await VerificationInvite.create({ _id: 'i4', recordId: 'rec-1', round: 2, status: 'PENDING', isDeleted: false });
  await VerificationInvite.create({ _id: 'i5', recordId: 'rec-2', round: 1, status: 'PENDING', isDeleted: true });

  const byRecord = await prefetchPendingInvites([rec, rec2]);
  for (const [record, round] of [[rec, 1], [rec, 2], [rec2, 1], [rec, 3]]) {
    const old = (await VerificationInvite.find({ recordId: record._id, round, status: 'PENDING', isDeleted: false }))[0] || null;
    const picked = pickPendingInvite(byRecord, record, round);
    assert.equal(picked?._id ?? null, old?._id ?? null, `record ${record._id} round ${round}`);
  }
  assert.equal(pickPendingInvite(byRecord, rec, 2)._id, 'i3');
});

test('empty inputs make no queries and return empty maps', async () => {
  const { recordByAsset, contactById } = await prefetchBoardLookups({ _id: 'x' }, []);
  assert.equal(recordByAsset.size, 0);
  assert.equal(contactById.size, 0);
  assert.equal((await prefetchPendingInvites([])).size, 0);
});
