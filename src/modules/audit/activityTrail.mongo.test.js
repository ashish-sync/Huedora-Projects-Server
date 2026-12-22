import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { configurePersistence, queryCollection, upsertDocument } from '../../store/persistence.js';
import { defineCollection } from '../../store/filedb.js';
import { flushAuditQueue, resetAuditChainForTests, writeAudit } from '../../utils/audit.js';
import { runWithRequestContext } from '../../utils/requestContext.js';
import { installRecordChangeTracking, setRecordTrackingForTests, __test } from './recordChanges.js';
import { verifyActivityChain } from './activityIntegrity.js';

const Asset = defineCollection('assets', {});

test('on MongoDB: fingerprints survive saving, changes are tracked, tampering is caught', async (t) => {
  const server = await MongoMemoryServer.create();
  const conn = await mongoose.createConnection(server.getUri()).asPromise();
  configurePersistence({ backend: 'mongo', db: conn.db });
  resetAuditChainForTests();
  installRecordChangeTracking();
  setRecordTrackingForTests(true);
  t.after(async () => {
    setRecordTrackingForTests(null);
    await conn.close();
    await server.stop();
  });

  const asset = await Asset.create({ serialNumber: 'SN-1', status: 'Available', createdById: 'ABCDEF0123456789ABCDEF01' });
  await writeAudit({ action: 'TEST.MARK', entityId: 'ABCDEF0123456789ABCDEF01', actorId: 'ABCDEF0123456789ABCDEF02' });
  const req = { method: 'PATCH', originalUrl: '/api/v1/assets/x', user: { _id: 'u1', email: 'ravi@example.com' }, headers: {}, params: {} };
  const ctx = { req, auditedIds: new Set(), wroteAudit: false, changes: [] };
  await runWithRequestContext(ctx, async () => {
    const row = await Asset.findById(asset._id);
    row.status = 'In Repair';
    await row.save();
  });
  __test.flushRequest(ctx, req, { statusCode: 200 });
  await flushAuditQueue();

  const { data } = await queryCollection('audit_logs', { sort: { seq: 1 } });
  assert.deepEqual(data.map((r) => r.action), ['RECORD.CREATE', 'TEST.MARK', 'RECORD.UPDATE']);
  const change = data[2];
  assert.equal(change.actorEmail, 'ravi@example.com');
  assert.equal(change.before.status, 'Available');
  assert.equal(change.after.status, 'In Repair');
  assert.equal(change.after._label, 'SN-1');
  assert.equal((await verifyActivityChain()).ok, true);

  await upsertDocument('audit_logs', { ...change, after: { ...change.after, status: 'Scrapped' } });
  const report = await verifyActivityChain();
  assert.equal(report.ok, false);
  assert.equal(report.problems[0].seq, 3);
});
