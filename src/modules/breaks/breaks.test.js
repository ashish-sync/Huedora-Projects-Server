import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { configurePersistence } from '../../store/persistence.js';
import { DAILY_LIMIT_MS, SILENT_MS, describe as rowOf, shiftsOpenNow, suggestShift, usedMs } from './breaks.rules.js';
import { hash, sameNetwork } from './breaks.access.js';
import * as store from './breaks.store.js';

const ist = (time, date = '2026-12-21') => Date.parse(`${date}T${time}:00+05:30`); // a Monday
const MIN = 60_000;
const DATE = '2026-12-21';

async function addPerson(userId, { shift = 'A', startAt = ist('09:00') } = {}) {
  await store.approveDevice({ userId, pcName: `PC ${userId}`, codeHash: hash(userId), codeUntil: startAt + MIN });
  await store.redeemCode({ codeHash: hash(userId), keyHash: hash('x'), now: startAt });
  if (shift) await store.startDay({ userId, shift, now: startAt });
  let seq = 1;
  const pc = {
    async set(state, now, extra = {}) {
      seq += 1;
      await pc.send({ state, changes: [{ seq, state, ago: 0 }], ...extra }, now);
    },
    async beat(state, now, extra = {}) {
      await pc.send({ state, changes: [], ...extra }, now);
    },
    async send(report, now) {
      await store.recordReport(await store.findDevice(userId), { run: 'r1', seq, asleep: false, ...report }, now);
    },
    async row(now) {
      return rowOf({ device: await store.findDevice(userId), day: await store.findDay(userId, now), name: userId, now });
    },
  };
  return pc;
}

const cases = [];
const scenario = (name, run) => cases.push([name, run]);

scenario('lock starts a break and unlock ends it', async () => {
  const a = await addPerson('a');
  await a.set('locked', ist('11:00'));
  assert.equal((await a.row(ist('11:05'))).status, 'on_break');
  await a.set('unlocked', ist('11:10'));
  const row = await a.row(ist('11:10'));
  assert.deepEqual([row.status, row.usedMs, row.breakCount], ['working', 10 * MIN, 1]);
});

scenario('three can be on break, a fourth is flagged, and an unlock frees the slot', async () => {
  const people = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((id) => addPerson(id)));
  const at = ist('12:00');
  await Promise.all(people.map((p) => p.set('locked', at)));
  const rows = await Promise.all(people.map((p) => p.row(at + MIN)));
  assert.equal(rows.filter((r) => r.status === 'on_break').length, 3);
  const extra = rows.filter((r) => r.status === 'not_registered');
  assert.equal(extra.length, 2);
  assert.deepEqual(extra[0].alerts, ['not_registered']);
  assert.equal(extra[0].usedMs, MIN, 'time without a slot still counts');

  const onBreak = people[rows.findIndex((r) => r.status === 'on_break')];
  const waiting = people[rows.findIndex((r) => r.status === 'not_registered')];
  await onBreak.set('unlocked', at + 2 * MIN);
  await waiting.set('unlocked', at + 3 * MIN);
  await waiting.set('locked', at + 4 * MIN);
  assert.equal((await waiting.row(at + 5 * MIN)).status, 'on_break');
});

scenario('repeated, late and out-of-order messages do not create extra breaks', async () => {
  const a = await addPerson('a');
  const report = { seq: 3, state: 'unlocked', changes: [{ seq: 2, state: 'locked', ago: 5 * MIN }, { seq: 3, state: 'unlocked', ago: MIN }] };
  await a.send(report, ist('11:00'));
  await a.send(report, ist('11:01'));
  await a.send({ seq: 2, state: 'locked', changes: [{ seq: 2, state: 'locked', ago: 0 }] }, ist('11:02'));
  const row = await a.row(ist('11:02'));
  assert.deepEqual([row.status, row.usedMs, row.breakCount], ['working', 4 * MIN, 1]);
});

scenario('over one hour raises an alert until it is acknowledged', async () => {
  const a = await addPerson('a');
  await a.set('locked', ist('11:00'));
  await a.beat('locked', ist('12:00'));
  assert.deepEqual((await a.row(ist('12:00'))).alerts, [], 'exactly one hour is allowed');
  assert.deepEqual((await a.row(ist('12:00') + 1000)).alerts, ['over_limit']);
  await store.acknowledge('a', 'over_limit', ist('12:01'));
  const row = await a.row(ist('12:02'));
  assert.deepEqual([row.alerts, row.over], [[], true]);
  assert.ok(row.usedMs > DAILY_LIMIT_MS);
});

scenario('only time inside the shift counts', async () => {
  const a = await addPerson('a', { startAt: ist('08:40') });
  await a.set('locked', ist('08:50'));
  assert.equal((await a.row(ist('08:50'))).status, 'working');
  await a.beat('locked', ist('09:05'));
  assert.equal((await a.row(ist('09:05'))).usedMs, 5 * MIN);
  await a.set('unlocked', ist('09:06'));
  await a.set('locked', ist('17:50'));
  const evening = await a.row(ist('21:00'));
  assert.deepEqual([evening.status, evening.alerts, evening.usedMs], ['shift_over', [], 16 * MIN]);
  await store.freeStaleSlots(ist('18:00'));
  const b = await addPerson('b', { shift: 'C', startAt: ist('10:00') });
  await b.set('locked', ist('18:05'));
  assert.equal((await b.row(ist('18:06'))).status, 'on_break');
});

scenario('a PC that dies keeps its slot for 15 minutes; a sleeping PC keeps it', async () => {
  const [a, b] = [await addPerson('a'), await addPerson('b')];
  const at = ist('13:00');
  await a.set('locked', at);
  await b.set('locked', at);
  await b.beat('locked', at, { asleep: true });
  await store.freeStaleSlots(at + SILENT_MS - 1);
  assert.equal((await a.row(at + 14 * MIN)).status, 'on_break');
  await store.freeStaleSlots(at + SILENT_MS);
  const lost = await a.row(at + 20 * MIN);
  assert.deepEqual([lost.status, lost.usedMs], ['no_contact', 0]);
  assert.equal((await b.row(at + 20 * MIN)).status, 'on_break');
  await a.beat('locked', at + 30 * MIN);
  const back = await a.row(at + 30 * MIN);
  assert.deepEqual([back.status, back.usedMs], ['on_break', 30 * MIN]);
});

scenario('sign out ends the break; no break without a started shift', async () => {
  const a = await addPerson('a');
  await a.set('locked', ist('11:00'));
  await a.set('off', ist('11:05'));
  assert.deepEqual([(await a.row(ist('11:05'))).status, (await a.row(ist('12:00'))).usedMs], ['signed_off', 5 * MIN]);
  const b = await addPerson('b', { shift: null });
  await b.set('unlocked', ist('10:00'));
  assert.equal((await b.row(ist('10:01'))).status, 'not_started');
  await b.set('locked', ist('10:02'));
  assert.equal((await b.row(ist('10:03'))).breakCount, 0);
});

scenario('a corrected shift keeps the breaks but counts only time inside it', async () => {
  const a = await addPerson('a', { shift: 'A' });
  await a.set('locked', ist('09:50'));
  await a.set('unlocked', ist('10:10'));
  assert.equal((await a.row(ist('10:11'))).usedMs, 20 * MIN);
  await store.changeShift({ userId: 'a', shift: 'C', now: ist('10:12') });
  const row = await a.row(ist('10:13'));
  assert.deepEqual([row.shiftId, row.usedMs, row.breakCount], ['C', 10 * MIN, 1]);
  assert.equal(await store.changeShift({ userId: 'nobody', shift: 'C', now: ist('10:12') }), null);
});

scenario('a code works once, and a removed PC frees its slot', async () => {
  const a = await addPerson('a');
  assert.equal(await store.redeemCode({ codeHash: hash('a'), keyHash: 'y', now: ist('09:00') }), null);
  await a.set('locked', ist('11:00'));
  await store.removeDevice('a', ist('11:10'));
  assert.equal(await store.findDevice('a'), null);
  const [day] = await store.listDays(DATE);
  assert.deepEqual([day.openId, usedMs(day, ist('12:00'))], ['none', 10 * MIN]);
});

test('shifts: which can start, and the closest one', () => {
  assert.equal(suggestShift(ist('08:55')), 'A');
  assert.equal(suggestShift(ist('09:28')), 'B');
  assert.equal(suggestShift(ist('11:00')), 'C');
  assert.deepEqual(shiftsOpenNow(ist('18:15')).map((s) => s.id), ['B', 'C']);
  assert.deepEqual(shiftsOpenNow(ist('19:00')), []);
  assert.deepEqual(shiftsOpenNow(ist('10:00', '2026-12-20')), [], 'Sunday');
});

test('office address: IPv4 must match, IPv6 matches the office network', () => {
  assert.ok(sameNetwork('::ffff:203.0.113.10', '203.0.113.10'));
  assert.ok(!sameNetwork('203.0.113.11', '203.0.113.10'));
  assert.ok(sameNetwork('2001:db8:1:2::5', '2001:db8:1:2:aaaa:bbbb:cccc:dddd'));
  assert.ok(!sameNetwork('2001:db8:1:3::5', '2001:db8:1:2::5'));
});

test('in MongoDB', async (t) => {
  const server = await MongoMemoryServer.create();
  const connection = await mongoose.createConnection(server.getUri()).asPromise();
  configurePersistence({ backend: 'mongo', db: connection.db });
  t.after(async () => {
    await connection.close();
    await server.stop();
  });
  const wipe = () => connection.db.dropDatabase();

  await t.test('50 people locking together never get more than 3 slots', async () => {
    const people = await Promise.all(Array.from({ length: 50 }, (_, i) => addPerson(`p${i}`)));
    for (let round = 0; round < 3; round += 1) {
      const at = ist('12:00') + round * 10 * MIN;
      await Promise.all(people.map((p) => p.set('locked', at)));
      const rows = await Promise.all(people.map((p) => p.row(at)));
      assert.equal(rows.filter((r) => r.status === 'on_break').length, 3);
      await Promise.all(people.map((p) => p.set('unlocked', at + MIN)));
    }
    await wipe();
  });
  for (const [name, run] of cases) await t.test(name, async () => { await wipe(); await run(); });
});

test('in the local file store', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-breaks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [i, [name, run]] of cases.entries()) {
    await t.test(name, async () => {
      configurePersistence({ backend: 'file', dataDirectory: path.join(dir, String(i)) });
      await run();
    });
  }
});
