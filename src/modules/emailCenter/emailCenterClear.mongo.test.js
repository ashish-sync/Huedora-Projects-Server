/**
 * Clearing and deleting emails from Email Centre, against a file store and a real (in-memory) MongoDB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { clearPersistenceCache, configurePersistence } from '../../store/persistence.js';
import { EmailDelivery } from './emailCenter.model.js';
import emailCenterRouter from './emailCenter.routes.js';
import {
  clearEmailDeliveries,
  countEmailsSentToday,
  deleteEmailDelivery,
  getEmailCenterOverview,
  listEmailDeliveries,
  queueEmail,
} from './emailCenter.service.js';

const actor = { _id: 'admin-1', email: 'admin@example.com' };
const reason = 'Old test emails';
let server;
let client;
let run = 0;

test.before(async () => {
  server = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  client = await new MongoClient(server.getUri()).connect();
});

test.after(async () => {
  clearPersistenceCache();
  await client?.close();
  await server?.stop();
});

const backends = {
  file: () =>
    configurePersistence({
      backend: 'file',
      dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-email-clear-')),
    }),
  mongo: () => configurePersistence({ backend: 'mongo', db: client.db(`email_clear_${(run += 1)}`) }),
};

const now = () => new Date().toISOString();
const email = (status, extra = {}) =>
  EmailDelivery.create({ status, to: ['a@example.com'], subject: status, ...extra });

for (const [name, configure] of Object.entries(backends)) {
  const scenario = (title, fn) =>
    test(`${name}: ${title}`, async () => {
      configure();
      clearPersistenceCache();
      await fn();
    });

  scenario('clears only the chosen group and keeps an audit stamp', async () => {
    const waiting = await email('queued');
    await email('queued');
    await email('sent', { sentAt: now() });
    await email('failed');

    const result = await clearEmailDeliveries({ status: 'queued', reason, actor });
    assert.deepEqual(result, { status: 'queued', deleted: 2, remaining: 0 });

    const left = await listEmailDeliveries({ limit: 100 });
    assert.deepEqual(left.map((r) => r.status).sort(), ['failed', 'sent']);
    const row = await EmailDelivery.findById(waiting._id);
    assert.equal(row.isDeleted, true);
    assert.equal(row.deletedBy, 'admin-1');
    assert.equal(row.deletionReason, reason);
  });

  scenario('an email being sent right now is left alone, a crashed one can be deleted', async () => {
    const sending = await email('queued', { claimToken: 'claim:1', claimedAt: now() });
    const stuck = await email('sending', { claimToken: 'claim:2', claimedAt: '2026-01-01T00:00:00.000Z' });

    assert.deepEqual(await clearEmailDeliveries({ status: 'queued', reason, actor }), {
      status: 'queued',
      deleted: 0,
      remaining: 1,
    });
    await assert.rejects(deleteEmailDelivery(sending._id, { reason, actor }), { status: 409 });
    assert.deepEqual(await deleteEmailDelivery(stuck._id, { reason, actor }), { deleted: 1 });
  });

  scenario('cleared sent emails still use up the daily limit', async () => {
    await email('sent', { sentAt: now() });
    await clearEmailDeliveries({ status: 'sent', reason, actor });
    assert.equal(await countEmailsSentToday(), 1);
    const { stats } = await getEmailCenterOverview();
    assert.equal(stats.sent, 0);
    assert.equal(stats.sentToday, 1);
  });

  scenario('a cleared email does not go out a second time', async () => {
    await email('sent', { dedupeKey: 'digest:today', sentAt: now() });
    await clearEmailDeliveries({ status: 'sent', reason, actor });
    const again = await queueEmail({ to: ['a@example.com'], subject: 'Digest', dedupeKey: 'digest:today' });
    assert.equal(again.duplicate, true);
  });

  scenario('deletes one email; a second delete says it is gone', async () => {
    const one = await email('sent');
    await email('sent');
    await deleteEmailDelivery(one._id, { reason, actor });
    assert.equal((await listEmailDeliveries({})).length, 1);
    await assert.rejects(deleteEmailDelivery(one._id, { reason, actor }), { status: 404 });
  });

  scenario('refuses anything other than waiting, sent or failed', async () => {
    await email('sent');
    for (const status of ['', 'all', 'sending', undefined]) {
      await assert.rejects(clearEmailDeliveries({ status, reason, actor }), { status: 400 });
    }
    assert.equal((await listEmailDeliveries({})).length, 1);
  });
}

test('both delete routes are admin only', () => {
  const stackFor = (routePath, method) =>
    emailCenterRouter.stack.find((l) => l.route?.path === routePath && l.route.methods[method]).route.stack;
  for (const [routePath, method] of [['/deliveries/clear', 'post'], ['/deliveries/:id', 'delete']]) {
    const [guard] = stackFor(routePath, method);
    let refused;
    guard.handle({ user: { _id: 'u' }, permissions: new Set() }, {}, (e) => { refused = e; });
    assert.equal(refused?.status, 403);
  }
});
