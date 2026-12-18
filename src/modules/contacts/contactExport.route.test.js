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
import { Contact } from './contact.model.js';
import contactRoutes from './contact.routes.js';
import { CONTACT_DOCUMENT_HEADERS, CONTACT_EXPORT_HEADERS } from './contact.excel.js';

let tempDir = '';
let server = null;
let base = '';
let token = '';

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-export-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  const email = 'export@tylo.local';
  const user = await User.create({
    email, username: email, fullName: email, passwordHash: 'x', isActive: true, tokenVersion: 0, roleIds: [], grantedPermissions: ['*'],
  });
  token = jwt.sign({ sub: String(user._id), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  const app = express();
  app.use('/contacts', contactRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/contacts`;
});

test.after(() => {
  server?.close();
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test('download carries document statuses, and re-uploading it changes no ID numbers or documents', async () => {
  const worker = await Contact.create({
    name: 'Test Worker', contact: '9876543210', email: 'worker@example.com',
    contactCategory: 'Healthcare Worker', resourceType: 'Individual', profession: 'Nurse',
    address: '1 Test Road', state: 'Maharashtra', city: 'Pune', pinCode: '411001',
    panNumber: 'ABCDE1234F', aadhaarNumber: '123456789012',
    ifscCode: 'HDFC0001234', bankName: 'HDFC Bank', accountNumber: '001122334455', upiId: 'worker@upi',
    aadhaarFrontUrl: '/uploads/contacts/front.jpg', panCardCopyUrl: '/uploads/contacts/pan.pdf',
    educationalQualificationUrl: '/uploads/contacts/edu.pdf', educationalQie: { indicator: 'green' }, tyloCertified: true,
    isDeleted: false,
  });
  const headers = { authorization: `Bearer ${token}` };

  const res = await fetch(`${base}/export`, { headers });
  assert.equal(res.status, 200);
  const file = Buffer.from(await res.arrayBuffer());
  const sheet = Object.values(XLSX.read(file, { type: 'buffer' }).Sheets)[0];
  const [head, row] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  assert.deepEqual(head, CONTACT_EXPORT_HEADERS);
  assert.deepEqual(row.slice(-CONTACT_DOCUMENT_HEADERS.length), [
    'Present', 'Not Present', 'Present', 'Not Present', 'Double Tick', 'Not Present',
  ]);

  const form = new FormData();
  form.append('mode', 'COMMIT');
  form.append('file', new Blob([file], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }), 'Contact_Directory.xlsx');
  const up = await fetch(`${base}/import`, { method: 'POST', headers, body: form });
  const body = await up.json();
  assert.equal(up.status < 300, true, JSON.stringify(body));
  assert.doesNotMatch(JSON.stringify(body), /"field":/, JSON.stringify(body));

  assert.equal(await Contact.countDocuments({}), 1);
  const after = await Contact.findOne({ _id: worker._id });
  for (const key of [
    'name', 'pinCode', 'panNumber', 'aadhaarNumber', 'accountNumber', 'ifscCode', 'resourceType',
    'aadhaarFrontUrl', 'aadhaarBackUrl', 'panCardCopyUrl', 'passbookCopyUrl', 'educationalQualificationUrl', 'resumeUrl',
  ]) {
    assert.equal(after[key] || '', worker[key] || '', key);
  }
});
