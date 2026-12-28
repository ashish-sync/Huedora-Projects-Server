import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';
import XLSX from 'xlsx';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { User } from '../users/user.model.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from './campOps.model.js';
import campOpsRoutes from './campOps.routes.js';
import { MONITORING_EXPORT_HEADERS } from './campOps.monitoringExport.js';

let tempDir = '';
let server = null;
let base = '';

async function tokenFor(email, extra) {
  const user = await User.create({
    email, username: email, fullName: email, passwordHash: 'x', isActive: true, tokenVersion: 0, roleIds: [], ...extra,
  });
  return jwt.sign({ sub: String(user._id), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
}

async function get(route, token) {
  return fetch(`${base}${route}`, { headers: { authorization: `Bearer ${token}` } });
}

async function exported(query, token) {
  const res = await get(`/monitoring/export?${query}`, token);
  if (res.status !== 200) return { status: res.status, message: (await res.json()).error?.message };
  const sheet = Object.values(XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' }).Sheets)[0];
  const [head, ...rows] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  return { status: 200, head, rows: rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]]))) };
}

let admin = '';
let coordinator = '';

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitoring-export-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  admin = await tokenFor('admin@tylo.local', { systemRole: 'Super Admin', grantedPermissions: ['*'] });
  coordinator = await tokenFor('coord@tylo.local', { systemRole: 'User', designation: 'Healthcare Camp Coordinator', grantedPermissions: ['camps:read'] });

  const acme = await CampOpsClient.create({ name: 'Acme', code: 'acm', isDeleted: false });
  const other = await CampOpsClient.create({ name: 'Other Co', code: 'oth', isDeleted: false });
  await CampOpsClientMaster.create({
    clientId: acme._id, clientName: 'Acme', programName: 'Cardio', campName: 'ECG',
    assignedUserEmails: ['coord@tylo.local'], isDeleted: false,
  });
  const camp = (campId, campDate, extra) => CampOpsCamp.create({
    campId, campDate, startTime: '14:30', clientId: acme._id, clientName: 'Acme', campaignType: 'Cardio', campaignName: 'ECG',
    doctorName: 'Dr Rao', city: 'Pune', state: 'Maharashtra', hcwName: 'Anita', hcwCategory: 'Nurse',
    assignmentStatus: 'Assigned', status: 'approved', latitude: 19.07, longitude: 72.87, isDeleted: false, ...extra,
  });
  await camp('A-1', '2026-01-10', {
    inTime: '14:28', inTimeSelfieUrl: '/uploads/a.jpg',
    executorGps: { latitude: 19.0704, longitude: 72.87, withinRadius: true, distanceMeters: 45, capturedAt: '2026-01-10T08:58:00.000Z' },
  });
  await camp('A-2', '2026-03-31', { hcwName: 'Ravi' });
  await camp('A-3', '2026-04-01');
  await camp('A-4', '2026-02-01', { status: 'cancelled' });
  await camp('A-5', '2026-02-02', { isDeleted: true });
  await camp('B-1', '2026-02-03', { clientId: other._id, clientName: 'Other Co', campaignType: 'Derma' });

  const app = express();
  app.use('/camp-ops', campOpsRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/camp-ops`;
});

test.after(() => {
  server?.close();
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test('holds exactly the camps of the dates, first and last day included', async () => {
  const file = await exported('dateFrom=2026-01-10&dateTo=2026-03-31', admin);
  assert.deepEqual(file.head, MONITORING_EXPORT_HEADERS);
  assert.deepEqual(file.rows.map((r) => r['Camp ID']), ['A-1', 'B-1', 'A-2']);
  assert.deepEqual(file.rows[0], {
    'Camp Date': '10-01-2026', 'Camp ID': 'A-1', 'Client Name': 'Acme', 'Client Code': 'ACM',
    'Division / Therapy': 'Cardio', Method: 'ECG', 'HCW Name': 'Anita', 'HCW Category': 'Nurse',
    'Doctor Name': 'Dr Rao', City: 'Pune', State: 'Maharashtra', 'Scheduled Time': '02:30 PM',
    'Selfie Status': 'Uploaded', 'Selfie Uploaded At': '10-01-2026 02:28 PM', Location: 'Matched',
    'Distance From Clinic (m)': 45, Attendance: 'On Time', Punctuality: file.rows[0].Punctuality, Alerts: '',
  });
  assert.equal(file.rows[2].Attendance, 'Investigate');
  assert.equal(file.rows[2].Alerts, 'Missing In Selfie');
});

test('agrees with the page for the same dates and filters', async () => {
  for (const query of ['dateFrom=2026-03-31&dateTo=2026-04-01', 'dateFrom=2026-03-31&dateTo=2026-04-01&hcw=ravi']) {
    const page = (await (await get(`/monitoring/today?${query}`, admin)).json()).data;
    const file = await exported(query, admin);
    assert.ok(page.rows.length);
    assert.deepEqual(file.rows.map((r) => r['Camp ID']), page.rows.map((r) => r.campId));
  }
});

test('a coordinator only gets the camps of their own programmes', async () => {
  const file = await exported('dateFrom=2026-01-01&dateTo=2026-12-31', coordinator);
  assert.deepEqual(file.rows.map((r) => r['Camp ID']), ['A-1', 'A-2', 'A-3']);
});

test('says why there is no file', async () => {
  assert.deepEqual(await exported('dateFrom=2025-01-01&dateTo=2025-01-02', admin), {
    status: 404, message: 'No camps found for these dates and filters',
  });
  assert.equal((await exported('dateFrom=2025-01-01&dateTo=2026-12-31', admin)).status, 400);
  assert.equal((await get('/monitoring/today?dateFrom=2026-01-01&dateTo=2026-03-31', admin)).status, 400);
  assert.equal((await fetch(`${base}/monitoring/export`)).status, 401);
});
