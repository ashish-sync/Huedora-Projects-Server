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
import { Contact } from '../contacts/contact.model.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import financeRoutes from './finance.routes.js';
import { campPayoutExportHeaders } from './campPayoutExport.js';

let tempDir = '';
let server = null;
let base = '';
let financeToken = '';
let otherToken = '';
let campDocId = '';

async function token(email, grantedPermissions) {
  const user = await User.create({
    email, username: email, fullName: email, passwordHash: 'x', isActive: true, tokenVersion: 0, roleIds: [], grantedPermissions,
  });
  return jwt.sign({ sub: String(user._id), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
}

async function download(url, auth = financeToken) {
  const res = await fetch(`${base}${url}`, { headers: { authorization: `Bearer ${auth}`, connection: 'close' } });
  if (res.status !== 200) return { status: res.status, message: (await res.json()).error?.message };
  const book = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' });
  const [headers, ...rows] = XLSX.utils.sheet_to_json(Object.values(book.Sheets)[0], { header: 1, defval: '' });
  return { status: 200, headers, rows: rows.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i]]))) };
}

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'payout-export-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  financeToken = await token('finance@tylo.local', ['finance:read']);
  otherToken = await token('other@tylo.local', ['contacts:read']);
  const provider = await Contact.create({
    name: 'Agency B', resourceType: 'Service Provider', panNumber: 'ABCDE1234F', accountNumber: '001122334455', ifscCode: 'TEST0000001', isDeleted: false,
  });
  const worker = await Contact.create({
    name: 'Worker A', serviceProviderContactId: String(provider._id), accountNumber: '999', ifscCode: 'OTHER000001', isDeleted: false,
  });
  const camp = await CampOpsCamp.create({
    campId: 'CAMP-1', clientName: 'Demo Pharma', campaignType: 'Cardio', campaignName: 'ECG', campDate: '2026-12-05',
    hcwContactId: String(worker._id), hcwName: 'Worker A', campAmount: 1500, paidAmount: 500,
    paymentRemark: 'Part payment', submittedToFinanceAt: '2026-12-06T05:00:00.000Z', isDeleted: false,
  });
  campDocId = String(camp._id);
  await CampOpsCamp.create({ campId: 'CAMP-NOT-SENT', campDate: '2026-12-05', submittedToFinanceAt: null, isDeleted: false });
  const app = express();
  app.use('/finance', financeRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/finance`;
});

test.after(() => {
  server?.close();
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test('queue and single downloads share the format and pay the provider account', async () => {
  for (const url of ['/camp-payouts/export', `/camp-payouts/${campDocId}/export`]) {
    const file = await download(url);
    assert.equal(file.status, 200, url);
    assert.deepEqual(file.headers, campPayoutExportHeaders());
    assert.deepEqual(file.rows, [{
      'Camp ID': 'CAMP-1', 'Client Name': 'Demo Pharma', 'Division / Therapy': 'Cardio', Method: 'ECG',
      'Camp Date': '05-12-2026', 'Payee Name': 'Agency B', 'Payee Association': 'Service Provider', 'PAN Card': 'XXXXXX234F', 'Bank Account Number': '001122334455', 'IFSC Code': 'TEST0000001',
      'Net Amount': 1500, 'Paid Amount': 500, 'Balance Amount': 1000, 'TDS Rate %': '', 'TDS Amount': '',
      'Accounts Comment': 'Part payment',
    }]);
  }
});

test('download needs finance access because it carries bank details', async () => {
  assert.equal((await download('/camp-payouts/export', otherToken)).status, 403);
});

test('a list too long for one file is refused with what to do, never cut short', async () => {
  // With CAMP-1 this makes 10,000: the most one file holds
  const camps = (count, campDate) => Array.from({ length: count }, (_, i) => ({
    campId: `${campDate}-${i}`, campDate, submittedToFinanceAt: '2026-12-06T05:00:00.000Z', isDeleted: false,
  }));
  await CampOpsCamp.insertMany(camps(9999, '2026-11-05'));
  assert.equal((await download('/payout-queue/export')).rows.length, 10000);

  await CampOpsCamp.insertMany(camps(1, '2026-12-07'));
  for (const url of ['/payout-queue/export', '/payout-queue/export?type=camp', '/camp-payouts/export']) {
    const refused = await download(url);
    assert.equal(refused.status, 400, url);
    assert.match(refused.message, /10,001 payouts, but one file holds 10,000\. Choose shorter From \/ To dates/);
  }
  assert.equal((await download('/payout-queue/export?dateFrom=2026-12-01')).rows.length, 2);
});
