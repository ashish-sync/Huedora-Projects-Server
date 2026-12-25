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
import { LogisticsProduct } from '../logistics/logistics.model.js';
import { ASSET_MASTER_HEADERS, ASSET_SAMPLE_ROWS } from './device.excel.js';
import deviceRoutes from './device.routes.js';

let tempDir = '';
let server = null;
let base = '';
let headers = {};

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-import-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  const user = await User.create({
    email: 'admin@tylo.local', username: 'admin@tylo.local', fullName: 'Admin', passwordHash: 'x',
    isActive: true, tokenVersion: 0, roleIds: [], systemRole: 'Super Admin', grantedPermissions: ['*'],
  });
  const token = jwt.sign({ sub: String(user._id), email: user.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  headers = { authorization: `Bearer ${token}` };
  const app = express();
  app.use('/devices', deviceRoutes);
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

test('every row of the downloaded sample imports once its products and contacts exist', async () => {
  // The two things the sample tells people to set up first
  const col = (name) => ASSET_MASTER_HEADERS.indexOf(name);
  const products = new Map(ASSET_SAMPLE_ROWS.map((r) => [r[col('Display Name')], r[col('Asset Type (Product Type)')]]));
  for (const [name, productType] of products) {
    await LogisticsProduct.create({ name, productType, isActive: true, isDeleted: false });
  }
  for (const phone of ASSET_SAMPLE_ROWS.map((r) => r[col('Custodian Contact')]).filter(Boolean)) {
    await Contact.create({ name: `Worker ${phone}`, contact: phone, contactCategory: 'Healthcare Worker', isDeleted: false });
  }

  const template = await fetch(`${base}/devices/import-template`, { headers });
  assert.equal(template.status, 200);
  const book = XLSX.read(Buffer.from(await template.arrayBuffer()));
  const upload = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(upload, book.Sheets.Sample, 'Sample');
  const form = new FormData();
  form.append('file', new Blob([XLSX.write(upload, { type: 'buffer', bookType: 'xlsx' })]), 'Asset_Inventory_Sample.xlsx');

  const res = await fetch(`${base}/devices/import`, { method: 'POST', headers, body: form });
  const { data } = await res.json();
  assert.deepEqual(data.errors, []);
  assert.equal(data.created, ASSET_SAMPLE_ROWS.length);
});
