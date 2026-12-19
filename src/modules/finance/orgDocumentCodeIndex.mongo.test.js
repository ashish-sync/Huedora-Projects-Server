/**
 * One document code per live organisation, enforced by the database itself.
 * Runs against a real (in-memory) MongoDB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import {
  clearPersistenceCache,
  configurePersistence,
  ensureListIndexes,
  getListIndexStatus,
} from '../../store/persistence.js';
import { FinanceOrgProfile } from './finance.model.js';

const INDEX = 'uniq_live_document_code';
let server;
let client;
let profiles;
let run = 0;

async function bootWith(rows, { only = 'finance_org_profile' } = {}) {
  const db = client.db(`org_codes_${(run += 1)}`);
  configurePersistence({ backend: 'mongo', db });
  clearPersistenceCache();
  profiles = db.collection('tylo_finance_org_profile');
  await profiles.insertMany(rows);
  await ensureListIndexes({ only });
}

const builtIndex = async () => (await profiles.indexes()).find((i) => i.name === INDEX);
const reportedMissing = () => getListIndexStatus().notEnforced.some((i) => i.index === INDEX);

test.before(async () => {
  server = await MongoMemoryServer.create();
  client = await new MongoClient(server.getUri()).connect();
});

test.after(async () => {
  clearPersistenceCache();
  await client?.close();
  await server?.stop();
});

test('the index is built and rejects a second live profile with the same code', async () => {
  await bootWith([{ _id: 'default', documentCode: 'TC', isDeleted: false }], { only: null });
  assert.equal((await builtIndex())?.unique, true);
  assert.deepEqual(getListIndexStatus().notEnforced, []);

  await assert.rejects(FinanceOrgProfile.create({ _id: 'dup', documentCode: 'TC' }), { code: 11000 });
  const other = await FinanceOrgProfile.create({ _id: 'other', documentCode: 'MD' });
  other.documentCode = 'TC';
  await assert.rejects(other.save(), { code: 11000 });
  assert.equal(await profiles.countDocuments({ documentCode: 'TC' }), 1);
});

test('deleted profiles and profiles without a code do not collide', async () => {
  await bootWith([
    { _id: 'live', documentCode: 'TC', isDeleted: false },
    { _id: 'gone', documentCode: 'TC', isDeleted: true },
    { _id: 'blank-1', documentCode: '', isDeleted: false },
    { _id: 'blank-2', documentCode: '', isDeleted: false },
    { _id: 'no-code-1' },
    { _id: 'no-code-2' },
  ]);
  assert.equal(reportedMissing(), false);
  await FinanceOrgProfile.create({ _id: 'gone-2', documentCode: 'TC', isDeleted: true });
  await FinanceOrgProfile.create({ _id: 'blank-3' });
  // Bringing a deleted profile back must not create a second live holder of the code
  await assert.rejects(profiles.updateOne({ _id: 'gone' }, { $set: { isDeleted: false } }), { code: 11000 });
});

test('an old profile saved without isDeleted counts as live', async () => {
  await bootWith([{ _id: 'default', documentCode: 'TC' }]);
  assert.equal(reportedMissing(), false);
  await assert.rejects(FinanceOrgProfile.create({ _id: 'dup', documentCode: 'TC' }), { code: 11000 });
});

test('existing collisions are reported, left unchanged, and do not stop the app', async () => {
  for (const legacy of [{ isDeleted: false }, {}]) {
    const rows = [
      { _id: 'a', documentCode: 'TC', isDeleted: false },
      { _id: 'b', documentCode: 'TC', ...legacy },
    ];
    await bootWith(rows);
    assert.equal(await builtIndex(), undefined);
    assert.equal(getListIndexStatus().ok, true);
    assert.equal(reportedMissing(), true);
    assert.deepEqual(await profiles.find().sort({ _id: 1 }).toArray(), rows);

    // Once someone gives one of them its own code, the next start enforces the rule
    await profiles.updateOne({ _id: 'b' }, { $set: { documentCode: 'MD' } });
    await ensureListIndexes({ only: 'finance_org_profile' });
    assert.equal((await builtIndex())?.unique, true);
    assert.equal(reportedMissing(), false);
  }
});
