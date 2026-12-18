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
import { cleanPhone } from '../../utils/identityNormalize.js';
import { User } from '../users/user.model.js';
import { Contact } from './contact.model.js';
import contactRoutes from './contact.routes.js';

let tempDir = '';
let server = null;
let base = '';
let token = '';

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-phone-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  const email = 'phone@tylo.local';
  const user = await User.create({
    email, username: email, fullName: email, passwordHash: 'x', isActive: true, tokenVersion: 0, roleIds: [], grantedPermissions: ['*'],
  });
  token = jwt.sign({ sub: String(user._id), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  const app = express();
  app.use(express.json());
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

async function call(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

async function importRows(rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows), 'Contacts');
  const form = new FormData();
  form.append('mode', 'COMMIT');
  form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }), 'contacts.xlsx');
  const res = await fetch(`${base}/import`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
  return (await res.json()).data;
}

const worker = { name: 'Worker', contactCategory: 'Healthcare Worker', resourceType: 'Individual', profession: 'Nurse' };
const agency = { name: 'Agency', contactCategory: 'Healthcare Worker', resourceType: 'Service Provider', state: 'Delhi' };
const agencyRow = (mobile, name = 'Asha') => ({
  'Full Name': 'Agency', 'Contact Number': '+91 98111 22233', 'Contact Category': 'Healthcare Worker',
  'Resource Type': 'Service Provider', State: 'Delhi', 'Employee Full Name': name, 'Employee Contact Number': mobile,
});

test('cleanPhone: mobiles become 10 digits; landlines and unclear values stay as written', () => {
  for (const v of ['9876543210', '09876543210', '98765 43210', '+91 98765 43210', '919876543210', '+91-0-9876543210', '00919876543210']) {
    assert.equal(cleanPhone(v), '9876543210', v);
  }
  for (const v of ['080-26401234', '022-24931234', '9876543210 / 9123456780', '98765 043210', '0987654321', 'a@b.in', '']) {
    assert.equal(cleanPhone(v), v, v);
  }
});

test('saving a contact stores 10 digits and refuses unclear numbers', async () => {
  const made = await call('POST', '', { ...worker, contact: '+91 98765 43210' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.data.contact, '9876543210');
  assert.equal((await call('POST', '', { ...worker, name: 'Two', contact: '9876543211 / 9123456780' })).status, 400);
  assert.equal((await call('PATCH', `/${made.body.data._id}`, { contact: '98765 043210' })).status, 400);
});

test('an unclear number saved earlier does not block other edits, and old formats are found by search', async () => {
  const old = await Contact.create({ ...worker, name: 'Old', contact: '9000000001 / 9000000002', isDeleted: false });
  const edit = await call('PATCH', `/${old._id}`, { city: 'Pune' });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.equal(edit.body.data.contact, '9000000001 / 9000000002');
  await Contact.create({ ...worker, name: 'Spaced', contact: '+91 90000 00003', isDeleted: false });
  for (const q of ['9000000003', '90000 00003', '+91 90000 00003', 'Spaced']) {
    const found = await call('GET', `?q=${encodeURIComponent(q)}`);
    assert.deepEqual(found.body.data.map((c) => c.name), ['Spaced'], q);
  }
});

test('employee numbers: import keeps the right digits, repairs cut-short ones, reports bad ones', async () => {
  const saved = await Contact.create({
    ...agency, contact: '9811122233', isDeleted: false,
    providerEmployees: [
      { id: 'e1', name: 'Asha', mobile: '0987654321', profession: 'Nurse', educationalQualificationUrl: '/uploads/contacts/a.pdf' },
      { id: 'e2', name: 'Ravi', mobile: '9198765432', profession: 'Nurse' },
    ],
  });
  const result = await importRows([
    agencyRow('09876543210'), agencyRow('+91 98765 43211', 'Ravi'), agencyRow('+91 99999 88888', 'New Person'),
    agencyRow('1234567890', 'Bad'),
  ]);
  assert.deepEqual(result.errors.map((e) => [e.row, e.field]), [[5, 'Employee Contact Number']]);
  const after = await Contact.findOne({ _id: saved._id });
  assert.deepEqual(after.providerEmployees.map((e) => [e.name, e.mobile]), [
    ['Asha', '9876543210'], ['Ravi', '9876543211'], ['New Person', '9999988888'],
  ]);
  assert.equal(after.providerEmployees[0].id, 'e1');
  assert.equal(after.providerEmployees[0].educationalQualificationUrl, '/uploads/contacts/a.pdf');

  const bad = await call('PATCH', `/${saved._id}`, { providerEmployees: [{ id: 'e1', name: 'Asha', mobile: '0987654321' }] });
  assert.equal(bad.status, 400);
  assert.match(JSON.stringify(bad.body), /Employee 1 \(Asha\)/);
  // Editing something else leaves the employees alone
  assert.equal((await call('PATCH', `/${saved._id}`, { city: 'Delhi' })).status, 200);
});
