import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import dashboardRoutes from '../dashboards/dashboard.routes.js';
import { User } from '../users/user.model.js';
import { buildDashboard } from './logistics.dashboard.js';
import { DASHBOARD_ROW_FIELDS, loadDashboardRows } from './logistics.dashboardRows.js';
import logisticsRoutes from './logistics.routes.js';

const RECENT = 5000;
let tempDir = '';
let server = null;
let base = '';
let token = '';

const entry = (id, entryType, qty, day, extra = {}) => ({
  _id: id, isDeleted: false, entryType, qty, perUnitCost: 2, transactionDate: day, createdAt: `${day}T10:00:00.000Z`, ...extra,
});

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'movement-totals-'));
  // The March entries are older than 5,000 newer ones.
  const rows = [
    entry('mar-in', 'Inward', 70, '2026-03-10'),
    entry('mar-out', 'Outward', 30, '2026-03-12', { city: 'Pune', state: 'Maharashtra', remark: 'Not needed for totals' }),
    entry('mar-deleted', 'Inward', 999, '2026-03-11', { isDeleted: true }),
    ...Array.from({ length: RECENT }, (_, i) => entry(`dec-${i}`, 'Inward', 1, '2026-12-05')),
  ];
  fs.writeFileSync(path.join(tempDir, 'logistics_in_out_entries.json'), JSON.stringify(rows));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  const email = 'movement@tylo.local';
  const user = await User.create({
    email, username: email, fullName: email, passwordHash: 'x', isActive: true, tokenVersion: 0, roleIds: [], grantedPermissions: ['*'],
  });
  token = jwt.sign({ sub: String(user._id), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  const app = express();
  app.use('/logistics', logisticsRoutes);
  app.use('/dashboards', dashboardRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server?.close();
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

async function get(url) {
  const res = await fetch(`${base}${url}`, { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body.data;
}

test('Movement One totals count entries older than the newest 5,000', async () => {
  const march = (await get('/logistics/dashboard?dateFrom=2026-03-01&dateTo=2026-03-31')).kpis;
  assert.deepEqual([march.inwardQty, march.outwardQty, march.inwardAmount], [70, 30, 140]);
  const all = await get('/logistics/dashboard');
  assert.deepEqual([all.kpis.inwardQty, all.kpis.outwardQty], [RECENT + 70, 30]);
  assert.deepEqual(all.filters.months, ['2026-12', '2026-03']);
});

test('Operations dashboard shows the same Movement totals', async () => {
  const find = (value) => {
    if (!value || typeof value !== 'object') return null;
    if (value.id === 'movement-one' && value.inward) return value;
    return Object.values(value).map(find).find(Boolean) || null;
  };
  const movement = find(await get('/dashboards/ops-overview-kpis?from=2026-03-01&to=2026-03-31'));
  assert.deepEqual([movement.inward.qty, movement.outward.qty, movement.closingBalance.qty], [70, 30, 40]);
});

test('rows come newest first, without fields the totals do not use', async () => {
  const rows = await loadDashboardRows();
  assert.equal(rows.length, RECENT + 2);
  assert.equal(rows.at(-1)._id, 'mar-in');
  assert.equal(rows.some((row) => 'remark' in row), false);
});

test('every field the dashboard reads is loaded', () => {
  const read = new Set();
  const spy = (entryType, values = {}) => new Proxy({ entryType, qty: 1, ...values }, {
    get(target, key) {
      if (typeof key === 'string') read.add(key);
      return target[key];
    },
  });
  const rows = ['Inward', 'Outward', 'Return', 'Stock adjustment'].flatMap((type) => [spy(type), spy(type, { empId: 'E1' })]);
  buildDashboard(rows, [], {});
  buildDashboard(rows, [], { hcwId: 'E1' });
  buildDashboard(rows, [], { inventoryType: 'Consumable' });
  buildDashboard(rows, [], { state: 'Maharashtra' });
  assert.deepEqual([...read].filter((key) => !DASHBOARD_ROW_FIELDS.includes(key)), []);
});
