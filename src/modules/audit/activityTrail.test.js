import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { configurePersistence, queryCollection, upsertDocument, deleteDocument } from '../../store/persistence.js';
import { defineCollection } from '../../store/filedb.js';
import { writeAudit, flushAuditQueue, resetAuditChainForTests } from '../../utils/audit.js';
import { requestContextMiddleware } from '../../utils/requestContext.js';
import { installRecordChangeTracking, setRecordTrackingForTests } from './recordChanges.js';
import { verifyActivityChain } from './activityIntegrity.js';
import { archiveOldActivity, listActivityArchives, restoreActivityMonth } from './activityArchive.js';
import { describeActivity } from './activityLog.js';
import { maskAuditValue } from '../../utils/auditMask.js';

const Product = defineCollection('logistics_products', {});
installRecordChangeTracking();
const Chat = defineCollection('chat_messages', {});

function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-trail-'));
  configurePersistence({ backend: 'file', dataDirectory: dir });
  process.env.ACTIVITY_ARCHIVE_DIR = path.join(dir, 'activity-archive');
  resetAuditChainForTests();
  return dir;
}

async function rows() {
  await flushAuditQueue();
  const { data } = await queryCollection('audit_logs', { sort: { seq: 1 } });
  return data;
}

async function call(app, method, url, body) {
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { 'content-type': 'application/json', 'user-agent': 'trail-test' },
      body: body ? JSON.stringify(body) : undefined,
    });
    await res.text();
    await new Promise((r) => setTimeout(r, 30));
    return res.status;
  } finally {
    server.close();
  }
}

function appWith(routes) {
  installRecordChangeTracking();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.requestId = 'req-1'; next(); });
  app.use(requestContextMiddleware);
  app.use((req, _res, next) => {
    req.user = { _id: 'u1', email: 'asha@example.com', name: 'Asha' };
    next();
  });
  routes(app);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  return app;
}

test('secrets are dropped and identity numbers partly hidden', () => {
  const out = maskAuditValue({ password: 'x', passwordHash: 'h', pan: 'ABCDE1234F', phone: '9876543210', pinCode: '110001', nested: { otp: '123456' } });
  assert.equal(out.password, '[hidden]');
  assert.equal(out.passwordHash, '[hidden]');
  assert.equal(out.pan, '••••••234F');
  assert.equal(out.phone, '••••••3210');
  assert.equal(out.pinCode, '110001');
  assert.equal(out.nested.otp, '[hidden]');
});

test('entries are numbered and fingerprinted; a changed or removed entry is caught', async () => {
  freshStore();
  for (let i = 1; i <= 4; i += 1) await writeAudit({ action: 'TEST.CREATE', entityType: 'thing', entityId: `t${i}`, actorEmail: 'a@x.com' });
  const all = await rows();
  assert.deepEqual(all.map((r) => r.seq), [1, 2, 3, 4]);
  assert.equal(all[1].prevHash, all[0].hash);
  assert.equal((await verifyActivityChain()).ok, true);

  await upsertDocument('audit_logs', { ...all[1], actorEmail: 'someone-else@x.com' });
  let report = await verifyActivityChain();
  assert.equal(report.ok, false);
  assert.deepEqual(report.problems.map((p) => [p.kind, p.seq]), [['changed', 2]]);

  await upsertDocument('audit_logs', all[1]);
  await deleteDocument('audit_logs', all[2]._id);
  report = await verifyActivityChain();
  assert.equal(report.ok, false);
  assert.equal(report.problems[0].kind, 'missing');
  assert.equal(report.problems[0].seq, 3);
});

test('a route that saves records without logging gets field-level entries with before and after', async () => {
  freshStore();
  setRecordTrackingForTests(true);
  try {
    const product = await Product.create({ name: 'Glucometer', price: 100, secretKey: 'abc' });
    await flushAuditQueue();
    const app = appWith((a) => {
      a.patch('/api/v1/logistics/products/:id', async (req, res) => {
        const row = await Product.findById(req.params.id);
        row.price = req.body.price;
        await row.save();
        await Chat.create({ text: 'hi' });
        res.json({ ok: true });
      });
    });
    assert.equal(await call(app, 'PATCH', `/api/v1/logistics/products/${product._id}`, { price: 120 }), 200);
    const all = await rows();
    const created = all.find((r) => r.action === 'RECORD.CREATE');
    assert.equal(created.actorType, 'SYSTEM', 'made outside a request');
    assert.equal(created.after.secretKey, '[hidden]');
    const changed = all.find((r) => r.action === 'RECORD.UPDATE');
    assert.ok(changed, 'change was logged');
    assert.equal(changed.actorEmail, 'asha@example.com');
    assert.equal(changed.actorName, 'Asha');
    assert.equal(changed.requestId, 'req-1');
    assert.equal(changed.userAgent, 'trail-test');
    assert.equal(changed.before.price, 100);
    assert.equal(changed.after.price, 120);
    assert.equal(changed.after._label, 'Glucometer');
    assert.deepEqual(changed.changes.map((c) => [c.field, c.from, c.to]), [['price', '100', '120']]);
    assert.equal(all.some((r) => r.entityType === 'chat_messages'), false, 'chat is not tracked');
    assert.equal(all.some((r) => r.action.startsWith('REQUEST.')), false, 'no extra request entry when changes were logged');
    assert.match(describeActivity(changed).summary, /^Asha \(asha@example.com\) changed a product \(Glucometer\)\.$/);
    assert.equal((await verifyActivityChain()).ok, true);
  } finally {
    setRecordTrackingForTests(null);
  }
});

test('a record the route already described is not logged twice', async () => {
  freshStore();
  setRecordTrackingForTests(true);
  try {
    const product = await Product.create({ name: 'Thermometer', price: 50 });
    const app = appWith((a) => {
      a.post('/api/v1/logistics/products/:id/reprice', async (req, res) => {
        const row = await Product.findById(req.params.id);
        const before = row.toObject();
        row.price = 55;
        await row.save();
        await writeAudit({ action: 'LOGISTICS.PRODUCT_UPDATE', entityType: 'product', entityId: row._id, before, after: row.toObject() });
        res.json({ ok: true });
      });
    });
    await call(app, 'POST', `/api/v1/logistics/products/${product._id}/reprice`);
    const all = (await rows()).filter((r) => r.entityId === String(product._id) && r.action !== 'RECORD.CREATE');
    assert.deepEqual(all.map((r) => r.action), ['LOGISTICS.PRODUCT_UPDATE']);
    assert.equal(all[0].actorEmail, 'asha@example.com', 'person filled in from the request');
  } finally {
    setRecordTrackingForTests(null);
  }
});

test('an action that saves nothing, and a refused attempt, each leave one entry', async () => {
  freshStore();
  setRecordTrackingForTests(true);
  try {
    const app = appWith((a) => {
      a.post('/api/v1/movements/:id/approve', (_req, res) => res.json({ ok: true }));
      a.delete('/api/v1/users/:id', (_req, res) => res.status(403).json({ error: 'Forbidden' }));
      a.post('/api/v1/chat/conversations', (_req, res) => res.json({ ok: true }));
    });
    await call(app, 'POST', '/api/v1/movements/m1/approve');
    await call(app, 'DELETE', '/api/v1/users/u9');
    await call(app, 'POST', '/api/v1/chat/conversations');
    const all = await rows();
    assert.deepEqual(all.map((r) => [r.action, r.result, r.module]), [
      ['REQUEST.POST', 'SUCCESS', 'movement-one'],
      ['REQUEST.DELETE', 'DENIED', 'access'],
    ]);
    assert.equal(all[0].entityId, 'm1');
    assert.match(describeActivity(all[1]).summary, /was refused \(no permission\)/);
  } finally {
    setRecordTrackingForTests(null);
  }
});

test('entries older than 12 months move to a compressed month file and can be restored', async () => {
  const dir = freshStore();
  for (let i = 0; i < 3; i += 1) await writeAudit({ action: 'TEST.OLD', entityId: `o${i}` });
  await writeAudit({ action: 'TEST.NEW', entityId: 'n1' });
  await flushAuditQueue();
  // Age the first three entries to March 2025 without touching their fingerprints' content... by
  // rewriting them as if written then (the fingerprint covers `at`, so recompute the chain).
  const all = await rows();
  const { entryFingerprint } = await import('../../utils/auditChain.js');
  let prev = '';
  for (const [i, row] of all.entries()) {
    if (i < 3) row.at = `2025-03-0${i + 1}T10:00:00.000Z`;
    row.prevHash = prev || null;
    row.hash = entryFingerprint(row, prev);
    prev = row.hash;
    await upsertDocument('audit_logs', row);
  }
  resetAuditChainForTests();
  const result = await archiveOldActivity({ now: new Date('2026-12-22T00:00:00Z') });
  assert.equal(result.archived, 3);
  assert.ok(fs.existsSync(path.join(dir, 'activity-archive', 'activity-2025-03.jsonl.gz')));
  const months = listActivityArchives();
  assert.equal(months[0].month, '2025-03');
  assert.equal(months[0].count, 3);
  assert.equal(months[0].chainHolds, true);
  const live = await rows();
  assert.deepEqual(live.map((r) => r.action), ['TEST.NEW', 'ACTIVITY.ARCHIVE']);
  const report = await verifyActivityChain();
  assert.equal(report.ok, true, JSON.stringify(report.problems));
  assert.deepEqual(report.archives.map((a) => [a.month, a.ok]), [['2025-03', true]]);

  // Running again changes nothing; restoring puts the month back.
  assert.equal((await archiveOldActivity({ now: new Date('2026-12-22T00:00:00Z') })).archived, 0);
  assert.equal((await restoreActivityMonth('2025-03')).restored, 3);
  assert.equal((await rows()).filter((r) => r.action === 'TEST.OLD').length, 3);
  assert.equal((await verifyActivityChain()).ok, true);
});
