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
import { User } from '../users/user.model.js';
import { CampOpsCamp, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { createOrRefreshProgramRequestLink } from '../campOps/campRequestForm.service.js';
import campOpsRoutes from '../campOps/campOps.routes.js';
import campRequestFormRoutes from '../campOps/campRequestForm.routes.js';
import formRoutes from './form.routes.js';

let tempDir = '';
let server = null;
let base = '';
let token = '';
let template = null;

async function call(method, route, body, { auth = true } = {}) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'form-links-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  const user = await User.create({
    email: 'admin@tylo.local', username: 'admin@tylo.local', fullName: 'Admin', passwordHash: 'x',
    isActive: true, tokenVersion: 0, roleIds: [], systemRole: 'Super Admin', grantedPermissions: ['*'],
  });
  token = jwt.sign({ sub: String(user._id), email: user.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  const app = express();
  app.use(express.json());
  app.use('/forms', formRoutes);
  app.use('/camp-ops', campOpsRoutes);
  app.use('/camp-request', campRequestFormRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  template = (await call('GET', '/forms/meta')).body.data.templates[0];
});

test.after(() => {
  server?.close();
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

let seq = 0;
async function makeForm(extra = {}) {
  seq += 1;
  const res = await call('POST', '/forms', { ...template, code: `F${seq}`, ...extra });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
}

async function makeProgram(formMasterId) {
  seq += 1;
  const res = await call('POST', '/camp-ops/client-masters', {
    clientName: `Form Co ${seq}`, clientCode: `FC${seq}`, programName: 'Cardio', campName: 'ECG Screening', campType: 'HCW + Device',
    campDuration: '4:00', healthcareWorker: ['Nurse'], requestTimeline: 'Minimum 18 working hours', executedCampUnit: 5000, formMasterId,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
}

function requestBody(extra = {}) {
  const day = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  return {
    doctorName: 'Dr Asha Rao', doctorCode: 'D1', speciality: 'Cardiology', campDate: day, startTime: '10:00', endTime: '14:00',
    durationHours: 4, campAddress: '12 MG Road, Pune', pincode: '411001', city: 'Pune', state: 'Maharashtra', district: 'Pune',
    hq: 'Pune', contactPersonLevel: 'MR', contactPersons: [{ level: 'MR', name: 'Ravi', phone: '9876543210' }],
    fieldPersonName: 'Ravi', fieldPersonPhone: '9876543210', expectedPatients: 40, remarks: 'none', ...extra,
  };
}

test('extra fields reach the public form, are required there, and their answers stay on the camp', async () => {
  const form = await makeForm({
    fields: [
      ...template.fields,
      { key: 'ageBand', label: 'Patient Age Band', type: 'select', options: ['18-40', '40-60'], required: true },
      { key: 'campNote', label: 'Camp Note', type: 'text' },
      { key: 'consentScan', label: 'Consent Scan', type: 'file', required: true, options: ['pdf'] },
    ],
  });
  const program = await makeProgram(form._id);
  const link = await createOrRefreshProgramRequestLink(await CampOpsClientMaster.findById(program._id), {});

  const ctx = await call('GET', `/camp-request/${link.token}`, null, { auth: false });
  assert.deepEqual(ctx.body.data.form.extraFieldKeys, ['ageBand', 'campNote'], 'file fields are not offered publicly');

  const missing = await call('POST', `/camp-request/${link.token}`, requestBody(), { auth: false });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error.message, /Patient Age Band is required/);

  const wrong = await call('POST', `/camp-request/${link.token}`, requestBody({ ageBand: '90+' }), { auth: false });
  assert.equal(wrong.status, 400);
  assert.match(wrong.body.error.message, /listed options/);

  const ok = await call('POST', `/camp-request/${link.token}`, requestBody({ ageBand: '40-60', campNote: ' bring forms ' }), { auth: false });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const camp = await CampOpsCamp.findOne({ campId: ok.body.data.campId });
  assert.deepEqual(camp.formResponses, [
    { key: 'ageBand', label: 'Patient Age Band', type: 'select', value: '40-60' },
    { key: 'campNote', label: 'Camp Note', type: 'text', value: 'bring forms' },
  ]);
});

test('a linked form cannot be switched off or deleted; an unlinked one can', async () => {
  const form = await makeForm();
  const program = await makeProgram(form._id);

  const off = await call('PATCH', `/forms/${form._id}`, { isActive: false });
  assert.equal(off.status, 409);
  assert.equal(off.body.error.code, 'FORM_IN_USE');
  assert.match(off.body.error.message, /linked to 1 programme/);
  const del = await call('DELETE', `/forms/${form._id}`, { deletionReason: 'no longer needed here' });
  assert.equal(del.status, 409);

  const unlink = await call('PUT', `/camp-ops/client-masters/${program._id}`, { clientId: program.clientId, formMasterId: '' });
  assert.equal(unlink.status, 200, JSON.stringify(unlink.body));
  assert.ok(!(await CampOpsClientMaster.findById(program._id)).formMasterId, 'choosing no form clears the link');

  assert.equal((await call('PATCH', `/forms/${form._id}`, { isActive: false })).status, 200);
  assert.equal((await call('DELETE', `/forms/${form._id}`, { deletionReason: 'no longer needed here' })).status, 200);
});

test('a programme whose form was switched off earlier still saves its other sections', async () => {
  const form = await makeForm();
  const program = await makeProgram(form._id);
  // Switched off before this guard existed (old data).
  const { FormMaster } = await import('./form.model.js');
  const row = await FormMaster.findById(form._id);
  row.isActive = false;
  await row.save();

  const edit = await call('PUT', `/camp-ops/client-masters/${program._id}`, { clientId: program.clientId, campDuration: '5:00' });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  const relink = await call('PUT', `/camp-ops/client-masters/${program._id}`, { clientId: program.clientId, formMasterId: String((await makeForm({ isActive: false }))._id) });
  assert.equal(relink.status, 400, 'linking an inactive form is still refused');
});

test('clearing the description sticks, and an invalid pattern is refused', async () => {
  const form = await makeForm({ description: 'Old text' });
  const cleared = await call('PATCH', `/forms/${form._id}`, { description: '' });
  assert.equal(cleared.body.data.description, '');
  const bad = await call('POST', '/forms', { ...template, code: 'BADRX', fields: [{ key: 'doctorName', label: 'Doctor', type: 'text', pattern: '([a-z' }] });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error.message, /Invalid pattern/);
});
