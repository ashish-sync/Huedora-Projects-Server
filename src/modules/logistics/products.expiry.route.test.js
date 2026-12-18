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
import logisticsRoutes from './logistics.routes.js';

let tempDir = '';
let server = null;
let base = '';
let token = '';

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'product-expiry-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  const email = 'products@tylo.local';
  const user = await User.create({
    email, username: email, fullName: email, passwordHash: 'x', isActive: true, tokenVersion: 0, roleIds: [], grantedPermissions: ['*'],
  });
  token = jwt.sign({ sub: String(user._id), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  const app = express();
  app.use(express.json());
  app.use('/logistics', logisticsRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/logistics/products`;
});

test.after(() => {
  server?.close();
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

async function call(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const consumable = { productType: 'Consumable', productCategory: 'Medical Consumable', brand: 'Acme', unitsPerPack: 1 };

test('a Consumable can be saved with Expiry Applicable Yes or No, and changed later', async () => {
  const no = await call('POST', '', { ...consumable, model: 'Tape', name: 'Acme Tape', expiryApplicable: false });
  assert.ok(no.status < 300, JSON.stringify(no.body));
  assert.equal(no.body.data.expiryApplicable, false);
  const unset = await call('POST', '', { ...consumable, model: 'Strips', name: 'Acme Strips' });
  assert.equal(unset.body.data.expiryApplicable, true);
  const id = unset.body.data._id;
  for (const value of [false, true]) {
    let res = await call('PATCH', `/${id}`, { ...consumable, model: 'Strips', name: 'Acme Strips', expiryApplicable: value });
    if (res.status === 404) res = await call('PUT', `/${id}`, { ...consumable, model: 'Strips', name: 'Acme Strips', expiryApplicable: value });
    assert.ok(res.status < 300, JSON.stringify(res.body));
    assert.equal(res.body.data.expiryApplicable, value);
  }
});

test('devices still never have an expiry', async () => {
  const res = await call('POST', '', { productType: 'Medical Device', productCategory: 'BMD', brand: 'Acme', model: 'Scan', name: 'Acme Scan', expiryApplicable: true });
  assert.ok(res.status < 300, JSON.stringify(res.body));
  assert.equal(res.body.data.expiryApplicable, false);
});

test('Excel import: No is kept, and a blank cell still means Yes for a Consumable', async () => {
  const row = (model, expiry) => ({
    'Product Classification': 'Medical', 'Product Category': 'Consumable', Method: 'Medical Consumable',
    'Brand - Manufacturer': 'Beta', 'Model - Variant': model, 'Display Name': `Beta ${model}`, 'Expiry Applicable': expiry,
  });
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([row('Wipes', 'No'), row('Gel', '')]), 'Products');
  const form = new FormData();
  form.append('mode', 'COMMIT');
  form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }), 'products.xlsx');
  const res = await fetch(`${base}/import`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
  const out = await res.json();
  assert.ok(res.status < 300, JSON.stringify(out));
  const list = (await call('GET', '?limit=100')).body.data;
  const rows = Array.isArray(list) ? list : list.items;
  const of = (name) => rows.find((p) => p.name === name)?.expiryApplicable;
  assert.equal(of('Beta Wipes'), false, JSON.stringify(out));
  assert.equal(of('Beta Gel'), true);
});
