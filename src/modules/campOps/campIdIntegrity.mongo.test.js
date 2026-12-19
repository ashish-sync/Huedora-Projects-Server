/**
 * One Camp ID = one database record, for good. Runs against a real (in-memory) MongoDB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import mongoose from 'mongoose';
import {
  clearPersistenceCache,
  configurePersistence,
  ensureListIndexes,
  getListIndexStatus,
} from '../../store/persistence.js';
import { hardDeleteCampsByCampaignTypeExact } from '../../utils/hardDeleteCampsByCampaignTypeOnBoot.js';
import { createCampEnsuringNoDuplicate } from './campDuplicate.js';
import { allocateCampId, assignMissingCampIds, dedupeDuplicateCampIds, inventoryCampIds } from './campIdSequence.js';
// A second copy of the module has its own in-memory locks, like a second server process
import * as otherProcess from './campIdSequence.js?process=2';
import { restoreCampById } from './campLifecycle.js';
import { CampOpsCamp } from './campOps.model.js';

let server;
let client;
let camps;
let counters;
let run = 0;

async function freshDb(rows = []) {
  const db = client.db(`camp_ids_${(run += 1)}`);
  configurePersistence({ backend: 'mongo', db });
  clearPersistenceCache();
  camps = db.collection('tylo_camp_ops_camps');
  counters = db.collection('tylo_counters');
  if (rows.length) await camps.insertMany(rows);
}

/** Is the Camp ID index listed among the rules the database is not enforcing? */
const reportedMissing = () => getListIndexStatus().notEnforced.some((i) => i.index === 'uniq_campId');
const uniqueIndex = async () => (await camps.indexes()).find((i) => i.name === 'uniq_campId');

async function withDedupGate(fn) {
  const prev = process.env.TYLO_CAMP_ID_DEDUP;
  process.env.TYLO_CAMP_ID_DEDUP = '1';
  try {
    return await fn();
  } finally {
    if (prev == null) delete process.env.TYLO_CAMP_ID_DEDUP;
    else process.env.TYLO_CAMP_ID_DEDUP = prev;
  }
}

/** Shapes seen in the December 2026 export: a live camp whose ID older, deleted camps also hold. */
const LEGACY = [
  { _id: 'old-deleted', campId: '26-11-2475', isDeleted: true, createdAt: '2026-11-24T00:00:00Z', campDate: '2026-11-30' },
  { _id: 'live', campId: '26-11-2475', isDeleted: false, createdAt: '2026-11-26T10:00:00Z', campDate: '2026-11-26', doctorName: 'Dr A', totalPayout: 700, submittedToFinanceAt: '2026-12-15T11:00:00Z' },
  { _id: 'both-deleted-1', campId: '26-11-2460', isDeleted: true, createdAt: '2026-11-25T00:00:00Z', campDate: '2026-11-30' },
  { _id: 'both-deleted-2', campId: '26-11-2460', isDeleted: true, createdAt: '2026-11-26T00:00:00Z', campDate: '2026-11-30' },
  { _id: 'unique', campId: '26-11-2567', isDeleted: false, createdAt: '2026-11-27T00:00:00Z', campDate: '2026-11-30' },
];

test.before(async () => {
  server = await MongoMemoryServer.create();
  client = await new MongoClient(server.getUri()).connect();
});

test.after(async () => {
  clearPersistenceCache();
  await client?.close();
  await server?.stop();
});

test('two server processes starting a new month never hand out the same ID', async () => {
  for (let i = 0; i < 15; i += 1) {
    await freshDb();
    const ids = await Promise.all(
      Array.from({ length: 10 }, (_, n) => (n % 2 ? otherProcess : { allocateCampId }).allocateCampId('2027-03-05')),
    );
    assert.equal(new Set(ids).size, 10, ids.join(' '));
  }
});

test('a slow process cannot rewind the counter', async () => {
  await freshDb([{ _id: 'a', campId: '27-04-0005', isDeleted: true }]);
  const first = await allocateCampId('2027-04-01');
  await camps.deleteMany({}); // even with every camp gone
  assert.equal(first, '27-04-0006');
  assert.equal(await otherProcess.allocateCampId('2027-04-01'), '27-04-0007');
  await otherProcess.initializeAllCampIdCounters({ 202704: 2 });
  assert.equal(await allocateCampId('2027-04-01'), '27-04-0008');
});

test('old duplicates are reported as not enforced, not silently accepted', async () => {
  await freshDb(LEGACY);
  await ensureListIndexes();
  assert.equal(await uniqueIndex(), undefined);
  assert.equal(getListIndexStatus().ok, true, 'the app must still start');
  assert.equal(reportedMissing(), true);
});

test('cleanup keeps every live camp’s ID, loses no record, and lets the database enforce uniqueness', async () => {
  await freshDb(LEGACY);
  const liveBefore = await camps.find({ isDeleted: false }).sort({ _id: 1 }).toArray();

  const plan = await dedupeDuplicateCampIds();
  assert.equal(plan.applied, false);
  assert.deepEqual(plan.changes.map((c) => c._id).sort(), ['both-deleted-2', 'old-deleted']);
  assert.deepEqual((await camps.distinct('campId')).length, 3, 'a dry run writes nothing');

  await withDedupGate(() => dedupeDuplicateCampIds({ dryRun: false, apply: true }));
  assert.equal(await camps.countDocuments({}), LEGACY.length);
  assert.deepEqual(await camps.find({ isDeleted: false }).sort({ _id: 1 }).toArray(), liveBefore);
  const renumbered = await camps.findOne({ _id: 'old-deleted' });
  assert.equal(renumbered.campIdDedupedFrom, '26-11-2475');
  assert.match(renumbered.campId, /^26-11-25(68|69)$/);
  assert.equal(renumbered.isDeleted, true);
  assert.equal((await inventoryCampIds()).indexReady, true);

  await ensureListIndexes();
  assert.equal((await uniqueIndex()).unique, true);
  assert.equal(reportedMissing(), false);
  for (const campId of ['26-11-2475', renumbered.campId]) {
    await assert.rejects(camps.insertOne({ _id: `x-${campId}`, campId, isDeleted: false }), { code: 11000 });
    await assert.rejects(CampOpsCamp.create({ campId, isDeleted: true }), { code: 11000 });
  }

  // Running it again changes nothing, and the renumbered camp can be restored without a clash
  assert.equal((await withDedupGate(() => dedupeDuplicateCampIds({ dryRun: false, apply: true }))).changes.length, 0);
  const restored = await restoreCampById('old-deleted', { reason: 'test' });
  assert.equal(restored.camp.campId, renumbered.campId);
});

test('deleting the latest camp does not release its ID; restoring brings the same ID back', async () => {
  await freshDb();
  await ensureListIndexes();
  const make = async (n) =>
    CampOpsCamp.create({ _id: `c${n}`, campId: await allocateCampId('2027-05-10'), campDate: '2027-05-10' });
  await make(1);
  const second = await make(2);
  second.isDeleted = true;
  await second.save();
  assert.equal((await make(3)).campId, '27-05-0003');
  assert.equal((await restoreCampById('c2', { reason: 'mistake' })).camp.campId, '27-05-0002');
  assert.equal(await camps.countDocuments({ campId: '27-05-0002' }), 1);
});

test('permanently removed camps keep their IDs reserved, even ones from before the counter existed', async () => {
  await freshDb([{ _id: 'h1', campId: '27-06-0009', campaignType: 'Old Therapy', isDeleted: true }]);
  // The purge uses the app's own mongoose connection
  await mongoose.connect(server.getUri(), { dbName: camps.dbName });
  try {
    await hardDeleteCampsByCampaignTypeExact('Old Therapy');
  } finally {
    await mongoose.disconnect();
  }
  assert.equal(await camps.countDocuments({}), 0);
  assert.equal(await allocateCampId('2027-06-01'), '27-06-0010');
});

test('concurrent creations that arrive with the same ID end up with different IDs', async () => {
  await freshDb();
  await ensureListIndexes();
  const sameId = await allocateCampId('2027-07-01');
  const created = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      createCampEnsuringNoDuplicate(CampOpsCamp, {
        campId: sameId, clientName: 'Demo', doctorName: `Doctor ${i}`, campaignType: 'Bone', campaignName: 'BMD',
        campDate: '2027-07-01', startTime: '10:00', isDeleted: false,
      }, { client: { _id: 'client-1', name: 'Demo' } }),
    ),
  );
  assert.equal(new Set(created.map((c) => c.campId)).size, 5);
  assert.equal(await camps.countDocuments({}), 5);
  assert.equal(Number((await counters.findOne({ _id: 'campOps.campId.202707' })).seq), 5);
});

test('camps with no Camp ID are given one, and no longer stop the database enforcing uniqueness', async () => {
  await freshDb([
    { _id: 'm1', campDate: '2027-08-03', isDeleted: false, doctorName: 'Dr A' },
    { _id: 'm2', campId: '', campDate: '2027-08-04', isDeleted: true },
    { _id: 'm3', campId: null, campDate: '2027-08-05', isDeleted: false },
    { _id: 'has', campId: '27-08-0007', campDate: '2027-08-01', isDeleted: false },
  ]);
  assert.equal((await assignMissingCampIds({ apply: true })).changes.every((c) => !c.applied), true, 'needs the gate');
  assert.equal((await inventoryCampIds()).missingCampId, 3);

  await withDedupGate(() => assignMissingCampIds({ apply: true }));
  assert.deepEqual((await camps.distinct('campId')).sort(), ['27-08-0007', '27-08-0008', '27-08-0009', '27-08-0010']);
  assert.equal((await camps.findOne({ _id: 'm1' })).doctorName, 'Dr A');
  await ensureListIndexes();
  assert.equal(reportedMissing(), false);
});
