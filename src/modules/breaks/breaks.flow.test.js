import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import XLSX from 'xlsx';
import { createApp } from '../../app.js';
import { env } from '../../config/env.js';
import { PERMISSIONS } from '../../config/constants.js';
import { configurePersistence } from '../../store/persistence.js';
import { User } from '../users/user.model.js';
import { hash } from './breaks.access.js';
import * as store from './breaks.store.js';

const ist = (date, time) => Date.parse(`${date}T${time}:00+05:30`);

test('the shift from Access Control, marks, a date range and the Excel, as signed-in people', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-breaks-flow-'));
  configurePersistence({ backend: 'file', dataDirectory: dir });
  process.env.BREAK_MONITORING_ENABLED = 'true';
  t.mock.timers.enable({ apis: ['Date'], now: ist('2026-12-21', '09:05') });
  const server = createApp().listen(0);
  await new Promise((done) => { server.once('listening', done); });
  t.after(() => {
    server.close();
    delete process.env.BREAK_MONITORING_ENABLED;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function person(name, grantedPermissions, systemRole = 'User') {
    const user = await User.create({
      email: `${name}@tylo.test`, username: name, fullName: name, isActive: true, isDeleted: false, passwordHash: 'x', roleIds: [], grantedPermissions, systemRole, tokenVersion: 0,
    });
    const id = String(user._id);
    return {
      id,
      async fetch(url, method = 'GET', body = undefined) {
        const token = jwt.sign({ sub: id, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
        return fetch(`http://127.0.0.1:${server.address().port}/api/v1${url.startsWith('/users') ? '' : '/breaks'}${url}`, {
          method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body && JSON.stringify(body),
        });
      },
      async call(...args) {
        const res = await this.fetch(...args);
        return { status: res.status, ...(await res.json()) };
      },
    };
  }
  const admin = await person('Admin', [PERMISSIONS.ALL], 'Super Admin');
  const priya = await person('Priya', []);
  for (const { id } of [priya]) {
    await store.approveDevice({ userId: id, pcName: 'Desk 1', codeHash: hash(id), codeUntil: Date.now() + 1000 });
    await store.redeemCode({ codeHash: hash(id), keyHash: hash('x'), now: Date.now() });
  }

  await t.test('nothing starts until an admin sets the shift; then every day starts by itself with one greeting', async () => {
    assert.equal((await priya.call('/me')).data.greeting, null);
    assert.equal(await store.findDay(priya.id, Date.now()), null);
    assert.equal((await priya.call('/start', 'POST', { shift: 'A' })).status, 403, 'staff cannot pick a shift');
    assert.equal((await admin.call(`/users/${priya.id}`, 'PATCH', { shift: 'Z' })).status, 400);
    assert.equal((await admin.call(`/users/${priya.id}`, 'PATCH', { shift: 'A' })).data.shift, 'A');
    assert.deepEqual((await priya.call('/me')).data.greeting, { shift: '9:00 am to 6:00 pm' });
    t.mock.timers.setTime(ist('2026-12-22', '09:10'));
    assert.deepEqual((await priya.call('/me')).data.greeting, { shift: '9:00 am to 6:00 pm' });
    assert.equal((await priya.call('/me')).data.greeting, null, 'greeted once');
  });

  await t.test('a changed shift applies today and from then on; it can be cleared; new users can have one', async () => {
    const edit = (body) => admin.call(`/users/${priya.id}`, 'PATCH', body);
    await edit({ shift: 'B' });
    assert.equal((await store.findDay(priya.id, Date.now())).shift, 'B');
    await edit({ fullName: 'Priya Shah' });
    assert.equal((await User.findOne({ _id: priya.id })).shift, 'B', 'other edits keep it');
    assert.equal((await edit({ shift: '' })).data.shift, '');
    assert.equal((await User.findOne({ _id: priya.id })).shift || '', '');
    assert.equal((await store.findDay(priya.id, Date.now())).shift, 'B', 'clearing leaves today alone');
    await edit({ shift: 'B' });
    const made = await admin.call('/users', 'POST', {
      email: 'new@tylo.test', fullName: 'New Person', password: 'test-only-password', systemRole: 'User', shift: 'C', roleIds: [], grantedPermissions: [PERMISSIONS.CAMPS_READ || 'camp_ops:read'],
    });
    assert.deepEqual([made.status, made.data?.shift], [201, 'C'], JSON.stringify(made.error));
  });

  await t.test('setting a shift starts the day of someone already at their PC', async () => {
    const ravi = await person('Ravi', []);
    await store.approveDevice({ userId: ravi.id, pcName: 'Desk 2', codeHash: hash(ravi.id), codeUntil: Date.now() + 1000 });
    await store.redeemCode({ codeHash: hash(ravi.id), keyHash: hash('y'), now: Date.now() });
    await store.recordReport(await store.findDevice(ravi.id), { run: 'r', seq: 1, state: 'unlocked', asleep: false, changes: [{ seq: 1, state: 'unlocked', ago: 0 }] }, Date.now());
    assert.equal(await store.findDay(ravi.id, Date.now()), null);
    await admin.call(`/users/${ravi.id}`, 'PATCH', { shift: 'A' });
    assert.ok(await store.findDay(ravi.id, Date.now()));
    await store.removeDevice(ravi.id, Date.now());
  });

  await t.test('marks skip worked days, and holidays apply to everyone', async () => {
    const mark = (body) => admin.call('/marks', 'PUT', body);
    assert.equal((await priya.call('/marks', 'PUT', {})).status, 403);
    assert.equal((await mark({ userId: priya.id, mark: 'absent', from: '2026-12-22', to: '2026-12-22' })).error.code, 'ALREADY_WORKED');
    assert.deepEqual((await mark({ userId: priya.id, mark: 'leave', from: '2026-12-22', to: '2026-12-24' })).data, { marked: 2, skipped: 1 });
    assert.equal((await mark({ userId: 'all', mark: 'absent', from: '2026-12-25', to: '2026-12-25' })).status, 400);
    assert.equal((await mark({ userId: 'all', mark: 'holiday', from: '2026-12-25', to: '2026-12-25' })).status, 200);
    assert.equal((await mark({ userId: priya.id, mark: 'leave', from: '2026-12-25', to: '2026-12-24' })).status, 400);
    assert.equal((await mark({ userId: priya.id, mark: 'leave', from: '2026-02-31', to: '2026-02-31' })).status, 400);
    t.mock.timers.setTime(ist('2026-12-25', '10:00'));
    assert.deepEqual((await priya.call('/me')).data.greeting, null);
    const board = (await admin.call('/board')).data;
    assert.deepEqual([board.isHoliday, board.rows[0].status], [true, 'holiday']);
    assert.equal((await admin.call('/board?date=2026-12-23')).data.rows[0].attendance, 'leave');
  });

  await t.test('the range and its Excel agree', async () => {
    t.mock.timers.setTime(ist('2026-12-26', '20:00'));
    const { data } = await admin.call('/summary?from=2026-12-21&to=2026-12-27');
    const row = data.rows.find((p) => p.userId === priya.id);
    assert.deepEqual([row.present, row.leave.length, row.holiday.length, row.notMarked], [2, 2, 1, ['2026-12-26']]);
    for (const query of ['', '?from=2026-12-21', '?from=2026-12-22&to=2026-12-21', '?from=2024-01-01&to=2026-12-21']) {
      assert.equal((await admin.call(`/summary${query}`)).status, 400, query);
    }
    assert.equal((await priya.fetch('/export?from=2026-12-21&to=2026-12-27')).status, 403);
    const book = XLSX.read(Buffer.from(await (await admin.fetch('/export?from=2026-12-21&to=2026-12-27')).arrayBuffer()));
    assert.deepEqual(book.SheetNames, ['Summary', 'Daily', 'Breaks', 'Office Holidays']);
    const total = XLSX.utils.sheet_to_json(book.Sheets.Summary).find((p) => p.Employee === 'Priya Shah');
    assert.deepEqual([total['Days Present'], total['Days On Leave'], total.Holidays, total['Days Not Marked']], [2, 2, 1, 1]);
    const daily = XLSX.utils.sheet_to_json(book.Sheets.Daily).filter((d) => d.Employee === 'Priya Shah');
    assert.deepEqual(daily.map((d) => d.Attendance), ['Present', 'Present', 'On leave', 'On leave', 'Holiday', 'Not marked', 'Sunday']);
    assert.equal(daily[0].Date, '21-12-2026');
  });
});
