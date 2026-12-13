/**
 * Mongo read-path regressions for queryCollection / filedb models:
 * - countDocuments must only count (Mongo cursor.limit(0) = no limit, which used
 *   to download every matching document just to return the total).
 * - find/findOne must not run an extra countDocuments they throw away.
 * - Model.find().limit(0) keeps Mongo's "no limit" meaning.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { configurePersistence, queryCollection } from './persistence.js';
import { defineCollection } from './filedb.js';

let server;
let client;
let db;
let calls;

function instrument(collectionName) {
  const col = db.collection(collectionName);
  const realFind = col.find.bind(col);
  const realCount = col.countDocuments.bind(col);
  calls = { find: 0, count: 0 };
  const proxy = new Proxy(col, {
    get(target, prop) {
      if (prop === 'find') return (...a) => { calls.find += 1; return realFind(...a); };
      if (prop === 'countDocuments') return (...a) => { calls.count += 1; return realCount(...a); };
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const realCollection = db.collection.bind(db);
  db.collection = (name, ...rest) => (name === collectionName ? proxy : realCollection(name, ...rest));
}

test('setup mongo', async (t) => {
  try {
    server = await MongoMemoryServer.create();
    client = new MongoClient(server.getUri());
    await client.connect();
    db = client.db('tylo_count_test');
    configurePersistence({ backend: 'mongo', db });
    await db.collection('tylo_widgets').insertMany(
      Array.from({ length: 30 }, (_, i) => ({ _id: `w${i}`, kind: i % 3 === 0 ? 'a' : 'b', n: i })),
    );
    instrument('tylo_widgets');
  } catch (err) {
    t.skip(`Mongo memory server unavailable: ${err.message}`);
  }
});

test('countDocuments counts without fetching documents', async (t) => {
  if (!db) return t.skip('no mongo');
  const Widget = defineCollection('widgets');
  calls.find = 0; calls.count = 0;
  assert.equal(await Widget.countDocuments({ kind: 'a' }), 10);
  assert.equal(await Widget.countDocuments({}), 30);
  assert.equal(calls.find, 0, 'no find() for a count');
  assert.equal(calls.count, 2);
});

test('find / findOne skip the unused count; results unchanged', async (t) => {
  if (!db) return t.skip('no mongo');
  const Widget = defineCollection('widgets');
  calls.find = 0; calls.count = 0;
  const rows = await Widget.find({ kind: 'b' }).sort({ n: -1 }).limit(5);
  assert.deepEqual(rows.map((r) => r.n), [29, 28, 26, 25, 23]);
  const one = await Widget.findOne({ _id: 'w4' });
  assert.equal(one.n, 4);
  assert.equal(calls.count, 0, 'no countDocuments on plain reads');
  assert.equal(calls.find, 2);
});

test('find().limit(0) still means no limit', async (t) => {
  if (!db) return t.skip('no mongo');
  const Widget = defineCollection('widgets');
  const rows = await Widget.find({}).limit(0);
  assert.equal(rows.length, 30);
});

test('queryCollection keeps returning total by default (paginated lists)', async (t) => {
  if (!db) return t.skip('no mongo');
  const { data, total } = await queryCollection('widgets', { filter: { kind: 'b' }, sort: { n: 1 }, limit: 5 });
  assert.equal(data.length, 5);
  assert.equal(total, 20);
  const countOnly = await queryCollection('widgets', { filter: { kind: 'a' }, limit: 0 });
  assert.deepEqual(countOnly, { data: [], total: 10 });
});

test('teardown', async () => {
  await client?.close();
  await server?.stop();
});
