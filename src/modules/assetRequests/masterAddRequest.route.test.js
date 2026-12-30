/**
 * Master One requests, from raising one to the finished record.
 * Runs the real routes on a temporary data folder.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'master-add-'));
process.env.UPLOADS_DIR = path.join(dir, 'uploads');
process.env.SMTP_ENABLED = 'false';
fs.mkdirSync(path.join(dir, 'uploads', 'asset-requests'), { recursive: true });

// Loaded after the folder is set, so uploads never reach the real one
const { default: jwt } = await import('jsonwebtoken');
const { default: JSZip } = await import('jszip');
const { createApp } = await import('../../app.js');
const { env } = await import('../../config/env.js');
const { clearPersistenceCache, configurePersistence } = await import('../../store/persistence.js');
const { GeoDistrict, GeoPinCode, GeoState } = await import('../geo/geo.model.js');
const { LogisticsSupplier } = await import('../logistics/logistics.model.js');
const { DocumentTemplate } = await import('../templates/template.model.js');
const { User } = await import('../users/user.model.js');
const { AssetRequest } = await import('./assetRequest.model.js');

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const people = {};
let server;
let base;

async function person(name, extra) {
  people[name] = await User.create({
    email: `${name}@tylo.test`, username: name, fullName: name, designation: '', systemRole: 'User', roleIds: [],
    isActive: true, isDeleted: false, passwordHash: 'x', tokenVersion: 0, reportingManagerId: null, ...extra,
  });
}

async function call(name, method, url, body) {
  const token = jwt.sign({ sub: String(people[name]._id), tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  const form = body instanceof FormData;
  const response = await fetch(`${base}${url}`, {
    method,
    headers: { authorization: `Bearer ${token}`, connection: 'close', ...(form ? {} : { 'content-type': 'application/json' }) },
    body: form ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

const raise = (masterEntity, masterPayload, masterModule) =>
  call('requester', 'POST', '/asset-requests', { requestType: 'MASTER_ADD', masterModule, masterEntity, masterPayload, reason: 'Needed' });
const approve = (id) => call('admin', 'POST', `/asset-requests/${id}/approve`, { processRemark: 'Added' });

function attach(id, name, type, content) {
  const form = new FormData();
  form.append('attachment', new Blob([content], { type }), name);
  return call('requester', 'POST', `/asset-requests/${id}/attachment`, form);
}

async function wordFile() {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

before(async () => {
  configurePersistence({ backend: 'file', dataDirectory: dir });
  await person('admin', { systemRole: 'Super Admin', grantedPermissions: ['*'] });
  await person('requester', { grantedPermissions: ['asset-requests:read', 'asset-requests:request'] });
  server = http.createServer(createApp());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});

after(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
  clearPersistenceCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a vendor can be requested and is added to Vendor Master', async () => {
  const raised = await raise('vendors', { name: 'Fast Couriers', supplyCategory: 'Courier & Logistics', phone: '9876543210' }, 'movement');
  assert.equal(raised.status, 201, JSON.stringify(raised.body));
  const added = await approve(raised.body.data._id);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const vendor = await LogisticsSupplier.findOne({ _id: added.body.data.createdMasterId });
  assert.equal(vendor.name, 'Fast Couriers');
  assert.equal(vendor.partyType, 'Vendor');
});

test('a vendor that could not be approved is refused when it is raised', async () => {
  for (const wrong of [{ supplyCategory: '' }, { name: '' }, { phone: '123' }, { email: 'nobody' }]) {
    const raised = await raise('vendors', { name: 'Bad Vendor', supplyCategory: 'Courier & Logistics', ...wrong }, 'movement');
    assert.equal(raised.status, 400, JSON.stringify(wrong));
  }
});

test('a PIN code can be requested as the form sends it, and is added', async () => {
  const state = await GeoState.create({ name: 'Maharashtra', code: 'MH', isActive: true, isDeleted: false });
  const district = await GeoDistrict.create({ name: 'Pune', stateId: state._id, isActive: true, isDeleted: false });
  const payload = { pinCode: '411001', stateId: state._id, districtId: district._id, state: 'Maharashtra', district: 'Pune', zone: 'West' };
  const raised = await raise('pin-codes', payload, 'camp');
  assert.equal(raised.status, 201, JSON.stringify(raised.body));
  const added = await approve(raised.body.data._id);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const pin = await GeoPinCode.findOne({ pinCode: '411001' });
  assert.equal(String(pin.stateId), String(state._id));
  assert.equal(String(pin.districtId), String(district._id));
});

test('a PIN code without a full PIN, state or district is refused when it is raised', async () => {
  const good = { pinCode: '411002', stateId: 's', districtId: 'd', state: 'Maharashtra', district: 'Pune' };
  for (const wrong of [{ pinCode: '4110' }, { stateId: '', state: '' }, { districtId: '', district: '' }]) {
    assert.equal((await raise('pin-codes', { ...good, ...wrong }, 'camp')).status, 400, JSON.stringify(wrong));
  }
});

test('a document template takes its Word file, and is added under the file name it was given', async () => {
  const raised = await raise('templates', { name: 'Lease', documentType: 'LEASE', signingType: 'SIGNING' }, 'document');
  assert.equal(raised.status, 201, JSON.stringify(raised.body));
  const id = raised.body.data._id;
  assert.equal((await approve(id)).status, 409, 'not before the Word file is there');

  assert.equal((await attach(id, 'photo.png', 'image/png', PNG)).status, 400, 'a picture is not a template');
  assert.ok(!(await AssetRequest.findOne({ _id: id })).requestAttachment, 'the picture is not kept');

  const attached = await attach(id, 'Lease 2026.docx', DOCX, await wordFile());
  assert.equal(attached.status, 200, JSON.stringify(attached.body));
  const added = await approve(id);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const template = await DocumentTemplate.findOne({ _id: added.body.data.createdMasterId });
  assert.equal(template.originalFileName, 'Lease 2026.docx');
});

test('an Other Request still takes a picture', async () => {
  const { OTHER_REQUEST_OPTIONS } = await import('./assetRequest.model.js');
  const [otherCategory] = Object.keys(OTHER_REQUEST_OPTIONS);
  const raised = await call('requester', 'POST', '/asset-requests', {
    requestType: 'OTHER', otherCategory, otherSubcategory: OTHER_REQUEST_OPTIONS[otherCategory][0], reason: 'Needed',
  });
  assert.equal(raised.status, 201, JSON.stringify(raised.body));
  assert.equal((await attach(raised.body.data._id, 'photo.png', 'image/png', PNG)).status, 200);
});
