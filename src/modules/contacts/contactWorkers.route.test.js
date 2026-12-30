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
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { DeletionHistory } from '../deletion/deletionHistory.model.js';
import { Contact } from './contact.model.js';
import { GeoCity } from '../geo/geo.model.js';
import { Asset } from '../assets/asset.model.js';
import { moveDevice } from '../assetRequests/goodsFulfilment.js';
import { contactDeletionCheck } from './contactDeletionGuard.js';
import { findPerson } from './contactWorkers.js';
import contactRoutes from './contact.routes.js';

let tempDir = '';
let server = null;
let base = '';
const tokens = {};
let kumar = null;

async function makeUser(key, extra) {
  const email = `${key}@tylo.local`;
  const user = await User.create({
    email, username: email, fullName: key, passwordHash: 'x', isActive: true, tokenVersion: 0, roleIds: [], ...extra,
  });
  tokens[key] = jwt.sign({ sub: String(user._id), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
}

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-workers-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  await makeUser('admin', { systemRole: 'Super Admin', grantedPermissions: ['*'] });
  await makeUser('editor', { grantedPermissions: ['masters:people:read', 'masters:people:write'] });
  await makeUser('reader', { grantedPermissions: ['masters:people:read'] });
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

test.beforeEach(async () => {
  for (const row of await Contact.find({})) {
    row.isDeleted = true;
    await row.save();
  }
  kumar = await Contact.create({
    name: 'Kumar', contact: '9800000000', contactCategory: 'Healthcare Worker', resourceType: 'Service Provider',
    state: 'Delhi', city: 'New Delhi', aadhaarNumber: '123456789012', bankName: 'HDFC Bank', isDeleted: false,
    providerEmployees: [
      ...Array.from({ length: 39 }, (_, i) => ({
        id: `e${i}`, name: `Staff ${i}`, mobile: `98111000${String(i).padStart(2, '0')}`, profession: 'Nurse', campAmount: 100 + i,
        educationalQualificationUrl: `/uploads/contacts/cert-${i}.pdf`, educationalQie: { indicator: 'green' },
      })),
      { id: 'ravi', name: 'Ravi Sharma', mobile: '9822200000', profession: 'Technician', campAmount: 900, educationalQualificationUrl: '/uploads/contacts/ravi.pdf' },
    ],
  });
  await Contact.create({
    name: 'Asha Patil', contact: '9833300000', contactCategory: 'Healthcare Worker', resourceType: 'Individual', isDeleted: false,
  });
});

async function call(method, url, body, who = 'admin') {
  const res = await fetch(base + url, {
    method,
    headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const names = async (query) => (await call('GET', `/directory?limit=100${query}`)).body.data.map((r) => r.name);
const roster = async () => (await Contact.findOne({ _id: kumar._id })).providerEmployees;
const others = (list) => JSON.stringify(list.filter((e) => e.id !== 'ravi'));

test('searching a worker shows the worker, not the provider', async () => {
  assert.deepEqual(await names('&q=ravi'), ['Ravi Sharma']);
  assert.deepEqual(await names('&q=98222'), ['Ravi Sharma']);
  const [ravi] = (await call('GET', '/directory?q=ravi')).body.data;
  assert.equal(ravi._id, `spe:${kumar._id}:ravi`);
  assert.equal(ravi.serviceProviderName, 'Kumar');
});

test("a worker's row never carries the provider's Aadhaar, bank or other staff", async () => {
  const [ravi] = (await call('GET', '/directory?q=ravi')).body.data;
  const sent = JSON.stringify(ravi);
  for (const secret of ['123456789012', 'HDFC', 'Staff 1', '9800000000']) assert.equal(sent.includes(secret), false, secret);
});

test('tabs: workers list people, providers list agencies, a provider lists everyone under it', async () => {
  const workers = await names('&contactCategory=Healthcare%20Worker');
  assert.equal(workers.length, 41);
  assert.equal(workers.includes('Kumar'), false);
  const providers = (await call('GET', '/directory?providers=1')).body.data;
  assert.deepEqual(providers.map((p) => [p.name, p.staffCount]), [['Kumar', 40]]);
  assert.equal((await names(`&providerId=${kumar._id}`)).length, 40);
  assert.equal((await names('&q=kumar')).length, 41);
  const paged = (await call('GET', '/directory?limit=25&page=2')).body;
  assert.equal(paged.data.length, 17);
  assert.equal(paged.meta.total, 42);
});

test('correcting Ravi changes only Ravi', async () => {
  const before = await roster();
  const res = await call('PATCH', `/${kumar._id}/workers/ravi`, {
    name: 'Ravi Kumar Sharma', mobile: '+91 98222 00009', profession: 'Nurse',
    expected: { name: 'Ravi Sharma', mobile: '9822200000', profession: 'Technician' },
  }, 'editor');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = await roster();
  assert.equal(after.length, 40);
  assert.equal(others(after), others(before));
  const ravi = after.find((e) => e.id === 'ravi');
  assert.deepEqual([ravi.name, ravi.mobile, ravi.profession], ['Ravi Kumar Sharma', '9822200009', 'Nurse']);
  assert.equal(ravi.campAmount, 900);
  assert.equal(ravi.educationalQualificationUrl, '/uploads/contacts/ravi.pdf');
  assert.equal((await Contact.findOne({ _id: kumar._id })).aadhaarNumber, '123456789012');
});

test('ten people saved at the same moment all keep their change', async () => {
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => call('PATCH', `/${kumar._id}/workers/e${i}`, {
    name: `Changed ${i}`, mobile: `98111000${String(i).padStart(2, '0')}`, profession: 'Nurse',
  })));
  assert.ok(results.every((r) => r.status === 200));
  const list = await roster();
  assert.equal(list.length, 40);
  for (let i = 0; i < 10; i += 1) assert.equal(list.find((e) => e.id === `e${i}`).name, `Changed ${i}`);
});

test('an older screen cannot undo a newer correction', async () => {
  const seen = { name: 'Ravi Sharma', mobile: '9822200000', profession: 'Technician' };
  assert.equal((await call('PATCH', `/${kumar._id}/workers/ravi`, { ...seen, name: 'Ravi S', expected: seen })).status, 200);
  const late = await call('PATCH', `/${kumar._id}/workers/ravi`, { ...seen, profession: 'Doctor', expected: seen });
  assert.equal(late.status, 409);
  assert.equal((await roster()).find((e) => e.id === 'ravi').name, 'Ravi S');
});

test('adding: needs a name, a real mobile and a number not already used under the provider', async () => {
  const add = (body, who) => call('POST', `/${kumar._id}/workers`, body, who);
  assert.equal((await add({ name: '', mobile: '9844400000' })).status, 400);
  assert.equal((await add({ name: 'Meena', mobile: '12345' })).status, 400);
  assert.equal((await add({ name: 'Meena', mobile: '09822200000' })).status, 409);
  assert.equal((await add({ name: 'Meena', mobile: '9844400000' }, 'reader')).status, 403);
  assert.equal((await add({ name: 'Meena', mobile: '9844400000', profession: 'Phlebotomist' }, 'editor')).status, 201);
  assert.equal((await roster()).length, 41);
  assert.deepEqual(await names('&q=meena'), ['Meena']);
});

test('removing: Super Admin with a remark; blocked by upcoming camps; adding again restores', async () => {
  const url = `/${kumar._id}/workers/ravi`;
  assert.equal((await call('POST', `${url}/delete`, { deletionReason: 'Left the agency' }, 'editor')).status, 403);
  assert.equal((await call('POST', `${url}/delete`, {})).status, 400);

  const camp = await CampOpsCamp.create({
    campId: 'C-1', campDate: '2099-01-01', status: 'approved', hcwContactId: `spe:${kumar._id}:ravi`, isDeleted: false,
  });
  const check = await call('GET', `${url}/deletion-check`);
  assert.equal(check.body.data.blockers[0].code, 'UPCOMING_CAMPS');
  assert.equal((await call('POST', `${url}/delete`, { deletionReason: 'Left the agency' })).status, 409);
  assert.equal((await roster()).length, 40);

  camp.status = 'cancelled';
  await camp.save();
  const before = others(await roster());
  assert.equal((await call('POST', `${url}/delete`, { deletionReason: 'Left the agency' })).status, 200);
  assert.equal((await roster()).length, 39);
  assert.equal(others(await roster()), before);
  assert.equal((await DeletionHistory.find({ entityId: `spe:${kumar._id}:ravi` }))[0].deletionReason, 'Left the agency');
  assert.deepEqual(await names('&q=ravi'), []);

  const back = await call('POST', `/${kumar._id}/workers`, { name: 'Ravi Sharma', mobile: '9822200000', profession: 'Technician' });
  assert.equal(back.body.meta.restored, true);
  const ravi = (await roster()).find((e) => e.id === 'ravi');
  assert.equal(ravi.educationalQualificationUrl, '/uploads/contacts/ravi.pdf');
  assert.equal(ravi.campAmount, 900);
});

test('the last worker can be removed, and an old worker without an id keeps the id camps use', async () => {
  const solo = await Contact.create({
    name: 'Solo', contact: '9855500000', contactCategory: 'Healthcare Worker', resourceType: 'Service Provider', state: 'Goa',
    isDeleted: false, providerEmployees: [{ name: 'Old Hand', mobile: '9866600000', profession: 'Nurse' }],
  });
  const key = encodeURIComponent('Old Hand:9866600000');
  const res = await call('PATCH', `/${solo._id}/workers/${key}`, { name: 'Older Hand', mobile: '9866600000', profession: 'Nurse' });
  assert.equal(res.body.data._id, `spe:${solo._id}:Old Hand:9866600000`);
  assert.equal((await call('POST', `/${solo._id}/workers/${key}/delete`, { deletionReason: 'Closed down' })).status, 200);
  assert.deepEqual((await Contact.findOne({ _id: solo._id })).providerEmployees, []);
});

test('Excel: worker named first, provider beside them, and importing the file again changes nothing', async () => {
  const res = await fetch(`${base}/export`, { headers: { authorization: `Bearer ${tokens.admin}` } });
  const file = Buffer.from(await res.arrayBuffer());
  const rows = XLSX.utils.sheet_to_json(Object.values(XLSX.read(file, { type: 'buffer' }).Sheets)[0], { header: 1, defval: '' });
  assert.deepEqual(rows.find((r) => r[0] === 'Ravi Sharma').slice(0, 3), ['Ravi Sharma', 'Kumar', 'Kumar']);
  assert.deepEqual(rows.find((r) => r[0] === 'Asha Patil').slice(0, 2), ['Asha Patil', '']);

  const before = JSON.stringify(await roster());
  const form = new FormData();
  form.append('mode', 'COMMIT');
  form.append('file', new Blob([file], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'c.xlsx');
  const up = await (await fetch(`${base}/import`, { method: 'POST', headers: { authorization: `Bearer ${tokens.admin}` }, body: form })).json();
  assert.equal(up.data.errorRows, 0, JSON.stringify(up.data.errors));
  assert.equal(up.data.created, 0);
  assert.equal(JSON.stringify(await roster()), before);
});

test('double tick: a completed TYLO Training Certificate certifies that one worker, and it lasts', async () => {
  const { markContactTyloCertifiedFromAgreement } = await import('../agreements/tyloCertification.js');
  const rowId = `spe:${kumar._id}:ravi`;
  const before = others(await roster());
  await markContactTyloCertifiedFromAgreement({ _id: 'lease', type: 'LEASE', contactId: rowId });
  assert.equal((await roster()).some((e) => e.tyloCertified), false);
  await markContactTyloCertifiedFromAgreement({
    _id: 'crt-1', type: 'TYLO_TRAINING_CERTIFICATE', contactId: rowId, completedAt: '2026-12-24T10:00:00.000Z',
  });
  assert.equal(others(await roster()), before);
  assert.equal((await Contact.findOne({ _id: kumar._id })).tyloCertified, false);
  const one = await call('GET', `/${encodeURIComponent(rowId)}`);
  assert.equal(one.body.data.tyloCertified, true);
  assert.equal(one.body.data.name, 'Ravi Sharma');

  // Correcting details, or an older screen sending the whole list, keeps it and can't award it to others.
  await call('PATCH', `/${kumar._id}/workers/ravi`, { name: 'Ravi S', mobile: '9822200000', profession: 'Nurse' });
  const list = (await roster()).map(({ tyloCertified: _t, ...e }) => (e.id === 'e1' ? { ...e, tyloCertified: true } : e));
  assert.equal((await call('PATCH', `/${kumar._id}`, { providerEmployees: list })).status, 200);
  assert.deepEqual((await roster()).filter((e) => e.tyloCertified).map((e) => e.name), ['Ravi S']);

  const file = await (await fetch(`${base}/export`, { headers: { authorization: `Bearer ${tokens.admin}` } })).arrayBuffer();
  const rows = XLSX.utils.sheet_to_json(Object.values(XLSX.read(Buffer.from(file)).Sheets)[0]);
  assert.equal(rows.find((r) => r['Employee Full Name'] === 'Ravi S')['Educational Certificate'], 'Double Tick');
});

test('Document One: a provider worker can get the training certificate, not other documents', async () => {
  const { default: agreementRoutes } = await import('../agreements/agreement.routes.js');
  const app = express();
  app.use(express.json());
  app.use('/agreements', agreementRoutes);
  app.use(errorHandler);
  const docs = http.createServer(app);
  await new Promise((resolve) => docs.listen(0, '127.0.0.1', resolve));
  try {
    const create = async (type) => {
      const res = await fetch(`http://127.0.0.1:${docs.address().port}/agreements`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokens.admin}`, 'content-type': 'application/json' },
        body: JSON.stringify({ contactId: `spe:${kumar._id}:ravi`, type, title: 'Test', bodyHtml: '<p>Test</p>' }),
      });
      return { status: res.status, body: await res.json() };
    };
    const lease = await create('LEASE');
    assert.equal(lease.status, 400);
    assert.equal(lease.body.error?.code || lease.body.code, 'PROVIDER_WORKER_CERTIFICATE_ONLY');
    const certificate = await create('TYLO_TRAINING_CERTIFICATE');
    assert.equal(certificate.status, 201, JSON.stringify(certificate.body));
    assert.equal(certificate.body.data.partyName, 'Ravi Sharma');
    assert.equal(certificate.body.data.contactId, `spe:${kumar._id}:ravi`);
    const check = await call('GET', `/${kumar._id}/workers/ravi/deletion-check`);
    assert.equal(check.body.data.blockers[0].code, 'OPEN_AGREEMENTS');
  } finally {
    docs.close();
  }
});

test('the list shows people A to Z first, then the Service Providers', async () => {
  const rows = (await call('GET', '/directory?limit=100')).body.data;
  const firstProvider = rows.findIndex((r) => r.rowType === 'provider');
  assert.ok(firstProvider > 0);
  assert.ok(rows.slice(firstProvider).every((r) => r.rowType === 'provider'));
});

test('Added On: new people are dated, a full list save cannot change it, older ones stay blank', async () => {
  const { workerAddedAt } = await import('./contactWorkers.js');
  const today = new Date().toISOString().slice(0, 10);
  const saved = async (name) => (await roster()).find((e) => e.name === name);
  await call('POST', `/${kumar._id}/workers`, { name: 'Nina Rao', mobile: '9855500001', profession: 'Nurse' });
  const { addedAt } = await saved('Nina Rao');
  assert.equal(addedAt.slice(0, 10), today);
  const row = (await call('GET', '/directory?q=Nina')).body.data[0];
  assert.equal(row.createdAt, addedAt);

  const old = (await roster()).find((e) => !e.addedAt);
  assert.ok(old, 'some test people were saved before dates were kept');
  const list = (await roster()).map((e) => ({ ...e, addedAt: '2001-01-01T00:00:00.000Z' }));
  assert.equal((await call('PATCH', `/${kumar._id}`, { providerEmployees: [...list, { name: 'Omkar', mobile: '9855500002' }] })).status, 200);
  assert.equal((await saved('Nina Rao')).addedAt, addedAt);
  assert.equal((await saved(old.name)).addedAt, undefined);
  assert.equal((await saved('Omkar')).addedAt.slice(0, 10), today);

  const at = Date.UTC(2026, 10, 5);
  assert.equal(workerAddedAt({ id: `emp_${at.toString(36)}_abc123` }), new Date(at).toISOString());
  assert.equal(workerAddedAt({ id: 'emp_kumarold_x' }), '');
  assert.equal(workerAddedAt({ id: 'ravi' }), '');
});

test("a person's own PIN, city and date of birth are kept; until then the provider's city shows", async () => {
  const send = async (method, url, body) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.editor}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };
  const row = async () => (await send('GET', '/directory?q=9822200000')).body.data.find((r) => r.workerId === 'ravi');
  const url = `/${kumar._id}/workers/ravi`;
  const basic = { name: 'Ravi Sharma', mobile: '9822200000', profession: 'Technician' };
  const own = { pinCode: '411001', city: 'Pune', state: 'Maharashtra', dateOfBirth: '1995-08-15' };

  let ravi = await row();
  assert.deepEqual([ravi.city, ravi.state, ravi.locationFromProvider], ['New Delhi', 'Delhi', true]);

  for (const wrong of [{ pinCode: '4110' }, { dateOfBirth: '1995-02-30' }, { dateOfBirth: '2999-01-01' }]) {
    assert.equal((await send('PATCH', url, { ...basic, ...own, ...wrong })).status, 400, JSON.stringify(wrong));
  }
  const none = { pinCode: '', city: '', state: '', dateOfBirth: '' };
  assert.equal((await send('PATCH', url, { ...basic, ...own, expected: { ...basic, ...none } })).status, 200);
  ravi = await row();
  assert.deepEqual(
    [ravi.pinCode, ravi.city, ravi.state, ravi.dateOfBirth, ravi.locationFromProvider],
    ['411001', 'Pune', 'Maharashtra', '1995-08-15', false],
  );

  // An older screen that doesn't know these details leaves them alone, one person or the whole list.
  assert.equal((await send('PATCH', url, basic)).status, 200);
  const list = (await Contact.findOne({ _id: kumar._id })).providerEmployees
    .map(({ id, name, mobile, profession }) => ({ id, name, mobile, profession }));
  assert.equal((await send('PATCH', `/${kumar._id}`, { providerEmployees: list })).status, 200);
  assert.equal((await row()).city, 'Pune');

  assert.equal((await send('PATCH', url, { ...basic, ...none, expected: { ...basic, ...none } })).status, 409, 'opened before the change');
  assert.equal((await send('PATCH', url, { ...basic, ...none })).status, 200);
  assert.equal((await row()).city, 'New Delhi');
});

test('a contact keeps a date of birth and greetings tick, and both can be taken off again', async () => {
  const asha = await Contact.findOne({ name: 'Asha Patil', isDeleted: false });
  const save = async (body) => {
    const res = await fetch(`${base}/${asha._id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.editor}` }, body: JSON.stringify(body),
    });
    const saved = await Contact.findOne({ _id: asha._id });
    return [res.status, saved.dateOfBirth, Boolean(saved.whatsappGreetings)];
  };
  assert.deepEqual(await save({ dateOfBirth: '1990-01-12', whatsappGreetings: true }), [200, '1990-01-12', true]);
  assert.deepEqual(await save({ email: 'asha@x.test' }), [200, '1990-01-12', true], 'other edits leave them alone');
  assert.deepEqual(await save({ dateOfBirth: '2999-01-12' }), [400, '1990-01-12', true]);
  assert.deepEqual(await save({ dateOfBirth: '', whatsappGreetings: false }), [200, '', false]);
});

test('camp assignment finds people by their own state and city, else the provider\'s', async () => {
  const get = async (url) => (await fetch(`${base}${url}`, { headers: { authorization: `Bearer ${tokens.editor}` } })).json();
  kumar.providerEmployees = kumar.providerEmployees.map((emp) => (
    emp.id === 'ravi' ? { ...emp, city: 'Pune', state: 'Maharashtra', dateOfBirth: '1995-08-15' } : emp));
  await kumar.save();
  const facets = (extra = '') => get(`/assign-facets?resourceType=Service%20Provider${extra}`);
  assert.deepEqual((await facets()).data.states, ['Delhi', 'Maharashtra']);
  assert.deepEqual((await facets('&state=maharashtra')).data.cities, ['Pune']);

  const list = (extra) => get(`/?contactCategory=Healthcare%20Worker&resourceType=Service%20Provider&assign=1${extra}`);
  const found = (await list('&state=Maharashtra&city=Pune')).data;
  assert.deepEqual(found.map((c) => c.name), ['Kumar']);
  const ravi = found[0].providerEmployees.find((emp) => emp.id === 'ravi');
  assert.equal(ravi.city, 'Pune');
  assert.equal('dateOfBirth' in ravi, false);
  assert.equal((await list('&state=Kerala')).data.length, 0);
  assert.equal((await list('&state=Delhi&q=Kumar')).data.length, 1);
});

test('Excel fills in date of birth, PIN and city; blank cells and old files change nothing', async () => {
  await GeoCity.create({ name: 'Pune', stateName: 'Maharashtra', isActive: true, isDeleted: false });
  await GeoCity.create({ name: 'Udaipur', stateName: 'Rajasthan', isActive: true, isDeleted: false });
  await GeoCity.create({ name: 'Udaipur', stateName: 'Tripura', isActive: true, isDeleted: false });
  const lead = { 'Full Name': 'Kumar', 'Contact Number': '9800000000', 'Contact Category': 'Healthcare Worker', Association: 'Service Provider', State: 'Delhi' };
  const ravi = { ...lead, 'Employee Full Name': 'Ravi Sharma', 'Employee Contact Number': '9822200000' };
  const upload = async (rows) => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows, { cellDates: true }), 'Contacts');
    const form = new FormData();
    form.append('mode', 'COMMIT');
    form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'c.xlsx');
    const res = await (await fetch(`${base}/import`, { method: 'POST', headers: { authorization: `Bearer ${tokens.admin}` }, body: form })).json();
    return (res.data.errors || []).map((e) => e.message);
  };
  const saved = async (id = 'ravi') => {
    const emp = (await Contact.findOne({ _id: kumar._id })).providerEmployees.find((e) => e.id === id);
    return [emp.dateOfBirth, emp.pinCode, emp.city, emp.state];
  };
  assert.deepEqual(await upload([{ ...ravi, 'Employee Date of Birth': '15-08-95', 'Employee PIN Code': 411001, 'Employee City': 'pune' }]), []);
  assert.deepEqual(await saved(), ['1995-08-15', '411001', 'Pune', 'Maharashtra']);
  assert.deepEqual(await upload([ravi]), []);
  assert.deepEqual(await saved(), ['1995-08-15', '411001', 'Pune', 'Maharashtra'], 'a file without the new columns');

  // A real Excel date cell, and problems named row by row.
  const staff = { ...lead, 'Employee Full Name': 'Staff 1', 'Employee Contact Number': '9811100001' };
  assert.deepEqual(await upload([{ ...staff, 'Employee Date of Birth': new Date(1992, 1, 5) }]), []);
  assert.equal((await saved('e1'))[0], '1992-02-05');
  const problems = await upload([
    { ...staff, 'Employee City': 'Udaipur' }, { ...staff, 'Employee City': 'Puen' }, { ...staff, 'Employee PIN Code': '4110' }, { ...staff, 'Employee Date of Birth': 'soon' },
  ]);
  assert.match(problems.join('|'), /more than one state.*\|.*not in the city list.*\|.*6 digits.*\|.*is not a date/);
  assert.deepEqual(await upload([{ ...staff, 'Employee City': 'Udaipur', 'Employee State': 'Rajasthan' }]), []);
  assert.deepEqual((await saved('e1')).slice(2), ['Udaipur', 'Rajasthan']);

  assert.deepEqual(await upload([{ 'Full Name': 'Asha Patil', 'Contact Number': '9833300000', 'Contact Category': 'Healthcare Worker', Association: 'Individual', State: 'Delhi', 'Date of Birth': '12-01-1990' }]), []);
  assert.equal((await Contact.findOne({ name: 'Asha Patil', isDeleted: false })).dateOfBirth, '1990-01-12');
  const file = Buffer.from(await (await fetch(`${base}/export`, { headers: { authorization: `Bearer ${tokens.admin}` } })).arrayBuffer());
  const rows = XLSX.utils.sheet_to_json(Object.values(XLSX.read(file, { type: 'buffer' }).Sheets)[0]);
  const out = rows.find((r) => r['Employee Full Name'] === 'Ravi Sharma');
  assert.deepEqual([out['Employee Date of Birth'], String(out['Employee PIN Code']), out['Employee City'], out['Employee State']], ['15-08-1995', '411001', 'Pune', 'Maharashtra']);
});

test('people lists: everyone at once, with the address a form fills in and nothing private', async () => {
  for (let i = 0; i < 230; i += 1) {
    await Contact.create({ name: `Person ${String(i).padStart(3, '0')}`, contactCategory: 'Resource', resourceType: 'Freelancer', address: `House ${i}`, isDeleted: false });
  }
  Object.assign(kumar, { address: '12 Ring Road', pinCode: '110001' });
  kumar.providerEmployees[0] = { ...kumar.providerEmployees[0], city: 'Pune', state: 'Maharashtra', dateOfBirth: '1995-08-15' };
  await kumar.save();
  const { status, body } = await call('GET', '/people', null, 'reader');
  assert.equal(status, 200);
  assert.equal(body.data.length, 230 + 1 + 1 + 40); // Resources, Asha, Kumar, Kumar's workers
  const by = (name) => body.data.find((p) => p.name === name);
  assert.equal(by('Person 229').address, 'House 229');
  assert.equal(by('Kumar').address, '12 Ring Road');
  const place = ({ address, pinCode, city, state }) => [address, pinCode, city, state];
  assert.deepEqual(place(by('Ravi Sharma')), ['12 Ring Road', '110001', 'New Delhi', 'Delhi']);
  assert.equal(by('Ravi Sharma').serviceProviderName, 'Kumar');
  assert.deepEqual(place(by('Staff 0')), [undefined, undefined, 'Pune', 'Maharashtra'], 'never half of two addresses');
  const sent = JSON.stringify(body.data);
  for (const secret of ['123456789012', 'HDFC', '1995-08-15', 'campAmount', 'cert-']) assert.equal(sent.includes(secret), false, secret);
});

test('people lists: Movement One staff may read the short list but not the directory', async () => {
  await makeUser('store', { grantedPermissions: ['logistics:write'] });
  await makeUser('outsider', { grantedPermissions: [] });
  assert.equal((await call('GET', '/people', null, 'store')).status, 200);
  assert.equal((await call('GET', '/directory', null, 'store')).status, 403);
  assert.equal((await call('GET', '/', null, 'store')).status, 403);
  assert.equal((await call('GET', '/people', null, 'outsider')).status, 403);
});

test("a provider's worker can hold a device, shows by name, and keeps the provider from being deleted", async () => {
  const id = `spe:${kumar._id}:ravi`;
  assert.equal((await findPerson(id)).name, 'Ravi Sharma');
  assert.equal((await findPerson(String(kumar._id))).name, 'Kumar');
  assert.equal(await findPerson(`spe:${kumar._id}:gone`), null);
  assert.equal(await findPerson(null), null);

  const actor = await User.findOne({ email: 'admin@tylo.local' });
  const device = await Asset.create({ name: 'BP Monitor', status: 'Warehouse', custody: 'Tylo Office', isDeleted: false });
  await moveDevice({ _id: 'r1', toContactId: id, toName: 'Ravi Sharma' }, device, 'to', actor, 'Issued');
  const held = await Asset.findOne({ _id: device._id }).populate('contactId', 'name city');
  assert.deepEqual([held.contactId.name, held.contactId.city, held.custody], ['Ravi Sharma', 'New Delhi', 'Service Provider']);
  const check = await contactDeletionCheck(await Contact.findOne({ _id: kumar._id }));
  assert.deepEqual(check.blockers.map((b) => b.code), ['DEVICES_IN_CUSTODY']);
});
