/**
 * Master rename on MongoDB as Prod runs it: a single server, no transactions.
 * Skips with a clear reason when mongodb-memory-server cannot start.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { clearPersistenceCache, configurePersistence, setFieldsByIds } from '../../store/persistence.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { repairClientRecords } from '../campOps/clientRepair.js';
import { runMasterRename } from './masterRename.js';

let server;
let client;
let db;

test.before(async () => {
  try {
    server = await MongoMemoryServer.create();
    client = new MongoClient(server.getUri());
    await client.connect();
    db = client.db('tylo_master_rename_test');
    configurePersistence({ backend: 'mongo', db });
  } catch (err) {
    db = null;
    console.log(`# Mongo memory server unavailable: ${err.message}`);
  }
});

test.after(async () => {
  clearPersistenceCache();
  await client?.close();
  await server?.stop();
});

test('300 camps follow a case-only client rename by id; name-only camps are linked', async (t) => {
  if (!db) return t.skip('no mongo');
  const parle = await CampOpsClient.create({ name: 'Parle Co', code: 'PCO', isDeleted: false });
  await CampOpsClientMaster.create({ clientId: parle._id, clientName: 'PARLE CO', programName: 'Cardio', campName: 'ECG', isDeleted: false });
  const docs = Array.from({ length: 300 }, (_, i) => ({
    _id: `c${String(i).padStart(23, '0')}`,
    campId: `P-${i}`,
    clientId: i < 290 ? String(parle._id) : null,
    clientName: 'PARLE CO',
    campaignType: 'Cardio',
    campaignName: 'ECG',
    doctorName: `Doc ${i}`,
    campDate: '2026-12-20',
    startTime: '09:00',
    isDeleted: false,
  }));
  await db.collection('tylo_camp_ops_camps').insertMany(docs);

  const started = Date.now();
  const result = await runMasterRename('client', { id: String(parle._id), from: 'PARLE CO', to: 'Parle Co' });
  assert.ok(Date.now() - started < 15000, 'hundreds of records in seconds');
  assert.equal(result.counts.camps, 300);
  assert.equal(result.counts.programs, 1);
  assert.equal(result.failed.length, 0);
  const left = await db.collection('tylo_camp_ops_camps').countDocuments({ clientName: 'PARLE CO' });
  assert.equal(left, 0);
  const linked = await db.collection('tylo_camp_ops_camps').countDocuments({ clientId: String(parle._id) });
  assert.equal(linked, 300);

  const again = await runMasterRename('client', { id: String(parle._id), from: 'PARLE CO', to: 'Parle Co' });
  assert.equal(again.total, 0, 'running again changes nothing');
});

test('Fix old records preview counts case-variant name-only camps without changing them', async (t) => {
  if (!db) return t.skip('no mongo');
  const acme = await CampOpsClient.create({ name: 'Acme Labs', code: 'ACM', isDeleted: false });
  await db.collection('tylo_camp_ops_camps').insertMany([
    { _id: 'a00000000000000000000001', campId: 'A-1', clientName: 'ACME  LABS', clientId: null, isDeleted: false },
    { _id: 'a00000000000000000000002', campId: 'A-2', clientName: 'acme labs', isDeleted: false },
  ]);
  const preview = await repairClientRecords(String(acme._id), { dryRun: true });
  assert.equal(preview.nameFixes.total, 2);
  assert.equal(await db.collection('tylo_camp_ops_camps').countDocuments({ clientId: String(acme._id) }), 0);
  const applied = await repairClientRecords(String(acme._id), { dryRun: false });
  assert.equal(applied.nameFixes.total, 2);
  assert.equal(await db.collection('tylo_camp_ops_camps').countDocuments({ clientId: String(acme._id), clientName: 'Acme Labs' }), 2);
});

test('setFieldsByIds changes only the named fields', async (t) => {
  if (!db) return t.skip('no mongo');
  const camp = await CampOpsCamp.create({ campId: 'S-1', clientName: 'Old', remarks: 'keep me', isDeleted: false });
  await db.collection('tylo_camp_ops_camps').updateOne({ _id: camp._id }, { $set: { remarks: 'edited meanwhile' } });
  const res = await setFieldsByIds('camp_ops_camps', [{ id: camp._id, set: { clientName: 'New' } }]);
  assert.equal(res.updated, 1);
  const row = await db.collection('tylo_camp_ops_camps').findOne({ _id: camp._id });
  assert.equal(row.clientName, 'New');
  assert.equal(row.remarks, 'edited meanwhile');
});
