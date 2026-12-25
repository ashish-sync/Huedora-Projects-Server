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
import { Contact } from '../contacts/contact.model.js';
import { DeviceMaster } from '../devices/device.model.js';
import { Asset } from './asset.model.js';
import { AssetEvent } from './assetEvent.model.js';
import assetRoutes from './asset.routes.js';

let tempDir = '';
let server = null;
let base = '';
let token = '';
let serial = 0;

async function patchAsset(id, body) {
  const res = await fetch(`${base}/assets/${id}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-custody-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  const user = await User.create({
    email: 'admin@tylo.local', username: 'admin@tylo.local', fullName: 'Admin', passwordHash: 'x',
    isActive: true, tokenVersion: 0, roleIds: [], systemRole: 'Super Admin', grantedPermissions: ['*'],
  });
  token = jwt.sign({ sub: String(user._id), email: user.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  const app = express();
  app.use(express.json());
  app.use('/assets', assetRoutes);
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

/** An asset held by a person, saved in both the register and the device master. */
async function heldAsset(custody = 'Individual', { linked = true } = {}) {
  serial += 1;
  const contact = await Contact.create({
    name: `Asha Rao ${serial}`, contact: `98765000${10 + serial}`, city: 'Pune', state: 'Maharashtra',
    contactCategory: 'Healthcare Worker', resourceType: 'Individual', isDeleted: false,
  });
  const held = { custody, custodianName: contact.name, custodianContact: contact.contact };
  const master = await DeviceMaster.create({
    name: 'BP Monitor', serialNumber: `SN-${serial}`, ...held, custodianCity: 'Pune', custodianState: 'Maharashtra',
  });
  const asset = await Asset.create({
    deviceMasterId: master._id, deviceNameSnapshot: 'BP Monitor', serialNumber: `SN-${serial}`, ...held,
    contactId: linked ? contact._id : null, location: { city: 'Pune', state: 'Maharashtra' },
  });
  return { asset, master, contact };
}

async function stored({ asset, master }) {
  const [a, m, events] = await Promise.all([
    Asset.findById(asset._id), DeviceMaster.findById(master._id), AssetEvent.find({ assetId: asset._id }),
  ]);
  return { a, m, events };
}

function assertNoCustodian({ a, m }) {
  assert.equal(a.contactId, null);
  assert.equal(a.custodianName || '', '');
  assert.equal(a.custodianContact || '', '');
  assert.equal(a.location?.city || '', '');
  assert.equal(a.location?.state || '', '');
  assert.equal(m.custodianName || '', '');
  assert.equal(m.custodianContact || '', '');
  assert.equal(m.custodianCity || '', '');
  assert.equal(m.custodianState || '', '');
}

for (const custody of ['Tylo Office', 'Client / Rented']) {
  test(`moving an asset from a person to ${custody} removes the person everywhere`, async () => {
    const held = await heldAsset();
    const { status, body } = await patchAsset(held.asset._id, { custody, contactId: null });
    assert.equal(status, 200, JSON.stringify(body));
    const after = await stored(held);
    assert.equal(after.a.custody, custody);
    assert.equal(after.m.custody, custody);
    assertNoCustodian(after);
    assert.equal(body.data.contactId, null);
  });
}

test('the person is removed even when the request does not mention the contact', async () => {
  const held = await heldAsset('Service Provider');
  await patchAsset(held.asset._id, { custody: 'Tylo Office' });
  assertNoCustodian(await stored(held));
});

test('the audit trail says who held the asset before it came back', async () => {
  const held = await heldAsset();
  await patchAsset(held.asset._id, { custody: 'Tylo Office', contactId: null });
  const { events } = await stored(held);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.eventType, 'CUSTODY_CHANGE');
  assert.equal(event.fromCustody, 'Individual');
  assert.equal(event.toCustody, 'Tylo Office');
  assert.equal(String(event.fromContactId), String(held.contact._id));
  assert.equal(event.fromLocation.city, 'Pune');
  assert.equal(event.reason, `Custody: Individual → Tylo Office; Custodian removed: ${held.contact.name}, Pune`);
});

test('a new custodian sent with the custody change is kept, without mixing in the old one', async () => {
  const held = await heldAsset();
  const { status, body } = await patchAsset(held.asset._id, {
    custody: 'Client / Rented', custodianName: 'Client Stores', custodianCity: 'Nagpur',
  });
  assert.equal(status, 200, JSON.stringify(body));
  const { a, m } = await stored(held);
  assert.equal(a.contactId, null);
  assert.equal(a.custodianName, 'Client Stores');
  assert.equal(a.custodianContact || '', '');
  assert.deepEqual(a.location, { city: 'Nagpur' });
  assert.equal(m.custodianName, 'Client Stores');
  assert.equal(m.custodianContact || '', '');
  assert.equal(m.custodianCity, 'Nagpur');
});

test('editing a Client / Rented asset without changing custody keeps its imported custodian', async () => {
  const held = await heldAsset('Client / Rented', { linked: false });
  await patchAsset(held.asset._id, { custody: 'Client / Rented', contactId: null, cost: 500 });
  const { a, m } = await stored(held);
  assert.equal(a.custodianName, held.contact.name);
  assert.equal(a.location.city, 'Pune');
  assert.equal(m.custodianName, held.contact.name);
});

test('an old warehouse label for the same custody does not count as a change', async () => {
  const held = await heldAsset('TCPL - HO', { linked: false });
  await patchAsset(held.asset._id, { cost: 500 });
  assert.equal((await stored(held)).a.custodianName, held.contact.name);
  await patchAsset(held.asset._id, { custody: 'Tylo Office', contactId: null });
  assert.equal((await stored(held)).a.custodianName, held.contact.name);
});

test('Individual custody still needs a contact', async () => {
  const held = await heldAsset();
  const { status } = await patchAsset(held.asset._id, { custody: 'Individual', contactId: null });
  assert.equal(status, 400);
  assert.equal((await stored(held)).a.custodianName, held.contact.name);
});
