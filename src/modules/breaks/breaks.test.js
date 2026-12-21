import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { configurePersistence } from '../../store/persistence.js';
import { DAILY_LIMIT_MS, SILENT_MS, attendanceOf, describe as rowOf, shiftsOpenNow, usedMs } from './breaks.rules.js';
import { hash, sameNetwork } from './breaks.access.js';
import { insertIfAbsent } from '../whatsapp/whatsapp.atomic.js';
import * as store from './breaks.store.js';
import { attendance, exportSheets, summaryOf } from './breaks.report.js';

const ist = (time, date = '2026-12-21') => Date.parse(`${date}T${time}:00+05:30`); // a Monday
const MIN = 60_000;
const DATE = '2026-12-21';

const addUser = (id, shift) => insertIfAbsent('users', { _id: id, fullName: id, shift, isActive: true, isDeleted: false });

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
  assert.deepEqual([row.shift, row.usedMs, row.breakCount], ['10:00 am to 7:00 pm', 10 * MIN, 1]);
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

scenario('a known shift starts by itself at the first unlock, once a day', async () => {
  const a = await addPerson('a', { shift: null });
  await addUser('a', 'B');
  await a.set('unlocked', ist('04:50'));
  assert.equal(await store.findDay('a', ist('05:00')), null, 'too early');
  await a.set('locked', ist('05:10'));
  await a.set('unlocked', ist('09:40'));
  let day = await store.findDay('a', ist('09:41'));
  assert.deepEqual([day.shift, day.startedAt, day.greeted], ['B', ist('09:40'), false]);
  assert.deepEqual([await store.takeGreeting('a', ist('09:41')), await store.takeGreeting('a', ist('09:42'))], [true, false]);
  await store.changeShift({ userId: 'a', shift: 'C', now: ist('10:30') });
  await a.set('locked', ist('11:00'));
  await a.set('unlocked', ist('11:10'));
  day = await store.findDay('a', ist('11:11'));
  assert.deepEqual([day.shift, day.startedAt, usedMs(day, ist('11:11'))], ['C', ist('09:40'), 10 * MIN], 'the change for today stays');
  await a.set('locked', ist('18:00'));
  await a.set('unlocked', ist('09:20', '2026-12-22'));
  assert.equal((await store.findDay('a', ist('09:21', '2026-12-22'))).shift, 'B', 'back to the usual shift');
  await a.set('locked', ist('18:00', '2026-12-22'));
  await a.set('unlocked', ist('10:00', '2026-12-27'));
  assert.equal(await store.findDay('a', ist('10:01', '2026-12-27')), null, 'Sunday');
});

scenario('no day starts on an office holiday; arriving wins over an absent mark', async () => {
  const [a, b] = [await addPerson('a', { shift: null }), await addPerson('b', { shift: null })];
  await addUser('a', 'A');
  await addUser('b', 'A');
  await store.setMark({ date: DATE, userId: 'a', mark: 'absent' });
  assert.equal(rowOf({ device: await store.findDevice('a'), mark: 'absent', name: 'a', now: ist('10:00') }).status, 'absent');
  await a.set('unlocked', ist('10:30'));
  const { people } = await attendance(DATE, DATE, ist('10:31'));
  const [who] = people.filter((p) => p.id === 'a');
  assert.deepEqual([summaryOf(who, ist('10:31')).present, summaryOf(who, ist('10:31')).absent], [1, []]);
  await store.setMark({ date: DATE, userId: 'all', mark: 'holiday' });
  await b.set('unlocked', ist('10:40'));
  assert.equal(await store.findDay('b', ist('10:41')), null);
  await store.setMark({ date: DATE, userId: 'all', mark: '' });
  await b.set('locked', ist('10:42'));
  await b.set('unlocked', ist('10:43'));
  assert.ok(await store.findDay('b', ist('10:44')), 'cleared holiday');
});

scenario('a date range counts each day once, across months', async () => {
  const now = ist('20:00', '2027-01-02');
  const a = await addPerson('a', { startAt: ist('09:00', '2026-12-30') });
  // The PC was added on 30 December, whatever day this test runs.
  const device = { ...(await store.findDevice('a')), createdAt: '2026-12-30T03:00:00.000Z' };
  await a.set('locked', ist('11:00', '2026-12-30'));
  await a.set('unlocked', ist('12:30', '2026-12-30'));
  await store.startDay({ userId: 'a', shift: 'A', now: ist('09:12', '2027-01-02') });
  await store.setMark({ date: '2026-12-31', userId: 'a', mark: 'leave' });
  await store.setMark({ date: '2027-01-01', userId: 'all', mark: 'holiday' });
  await store.setMark({ date: '2026-11-30', userId: 'a', mark: 'absent' });
  const range = await attendance('2026-12-29', '2027-01-04', now);
  const who = { ...range.people[0], device };
  const total = summaryOf(who, now);
  assert.deepEqual([total.present, total.leave, total.holiday, total.absent, total.overDays], [2, ['2026-12-31'], ['2027-01-01'], [], 1]);
  assert.deepEqual([total.breakCount, total.usedMs, total.averageMs], [1, 90 * MIN, 45 * MIN]);
  assert.deepEqual(range.holidays, ['2027-01-01']);
  const [summary, daily, breaks] = exportSheets([who], range.holidays, now);
  for (const sheet of [summary, daily, breaks]) for (const row of sheet.rows) assert.equal(row.length, sheet.headers.length, sheet.name);
  assert.deepEqual(breaks.rows, [['2026-12-30', 'Former employee', '11:00 AM', '12:30 PM', 90, 'Yes']]);
  const late = daily.rows.find((row) => row[0] === '2027-01-02');
  assert.deepEqual([late[1], late[4], late[6], late[7]], ['Saturday', 'Present', '09:12 AM', 12]);
});

test('attendance: a day without work or a mark is only "not marked" once every shift is over', () => {
  const on = (time) => attendanceOf({ date: DATE, now: ist(time) });
  assert.deepEqual([on('18:59'), on('19:00')], ['waiting', 'not_marked']);
  assert.equal(attendanceOf({ date: '2026-12-20', now: ist('10:00') }), 'day_off');
});

test('shifts: which can start', () => {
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
