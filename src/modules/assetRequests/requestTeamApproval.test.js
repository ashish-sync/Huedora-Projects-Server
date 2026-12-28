import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';

import { createApp } from '../../app.js';
import { env } from '../../config/env.js';
import { clearPersistenceCache, configurePersistence } from '../../store/persistence.js';
import { Asset } from '../assets/asset.model.js';
import { LogisticsProduct, LogisticsUom } from '../logistics/logistics.model.js';
import { Notification } from '../notifications/notification.model.js';
import { User } from '../users/user.model.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-team-'));
const RAISE = ['asset-requests:read', 'asset-requests:request'];
let server;
let base;
let uom;
let product;
let asset;
let counter = 0;
const people = {};

async function person(name, manager, extra = {}) {
  people[name] = await User.create({
    email: `${name}@tylo.test`, username: name, fullName: name, designation: '', systemRole: 'User',
    grantedPermissions: [], roleIds: [], isActive: true, isDeleted: false, passwordHash: 'x', tokenVersion: 0,
    reportingManagerId: manager ? String(people[manager]._id) : null, ...extra,
  });
}

async function call(name, method, url, body) {
  const token = jwt.sign({ sub: String(people[name]._id), tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  const response = await fetch(`${base}${url}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

const goods = (extra = {}) => ({
  requestType: 'LOGISTICS', reason: `Need ${(counter += 1)}`, logisticsKind: 'Fresh Dispatch', transportMode: 'Courier',
  priority: 'Medium', clientName: 'Demo', clientCode: 'D', divisionTherapy: 'Cardio', hiringMethod: 'BMD',
  toName: 'Asha', toNumber: '9876543210', toState: 'Maharashtra', toCity: 'Pune', toPinCode: '411001', toAddress: 'Lane 1',
  logisticsProducts: [{ productType: 'Consumable', productId: String(product._id), productName: 'Gel', qty: 1, uomId: String(uom._id) }],
  ...extra,
});
const training = () => ({ requestType: 'TRAINING', reason: 'x', trainingTopic: 'Refresher Non Device', trainingName: 'Basics', trainingMode: 'Online' });

async function raise(name, body) {
  await Notification.deleteMany({});
  const created = await call(name, 'POST', '/asset-requests', body);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const names = new Map(Object.entries(people).map(([key, user]) => [String(user._id), key]));
  const told = (await Notification.find({})).map((row) => names.get(String(row.userId))).sort();
  return { id: created.body.data._id, told };
}

before(async () => {
  configurePersistence({ backend: 'file', dataDirectory: dir });
  await person('admin', null, { systemRole: 'Super Admin', grantedPermissions: ['*'] });
  await person('head', 'admin');
  await person('anita', 'head', { designation: 'Team Leader' });
  await person('ramesh', 'anita', { grantedPermissions: RAISE });
  await person('nakul', 'admin', { designation: 'Ops. Manager', grantedPermissions: RAISE });
  await person('preeti', 'nakul', { grantedPermissions: RAISE });
  uom = await LogisticsUom.create({ name: 'Pieces', code: 'PCS', isActive: true, isDeleted: false });
  product = await LogisticsProduct.create({
    name: 'Gel', sku: 'GEL-1', productType: 'Consumable', uomId: uom._id, purchasePrice: 99, isActive: true, isDeleted: false,
  });
  asset = await Asset.create({ assetTag: 'A-1', serialNumber: 'S-1', deviceNameSnapshot: 'BMD', deviceValue: 5000, status: 'Available', isDeleted: false });
  server = http.createServer(createApp());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  clearPersistenceCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the form lists load without Movement One or Asset One, and nothing else opens', async () => {
  const { status, body } = await call('ramesh', 'GET', '/asset-requests/form-options');
  assert.equal(status, 200);
  assert.equal(body.data.products[0].name, 'Gel');
  assert.equal(body.data.uoms[0].name, 'Pieces');
  assert.equal(body.data.assets[0].serialNumber, 'S-1');
  assert.doesNotMatch(JSON.stringify(body), /deviceValue|purchasePrice|:99[,}]|:5000/);
  assert.equal((await call('ramesh', 'GET', '/logistics/meta')).status, 403);
  assert.equal((await call('ramesh', 'GET', '/assets')).status, 403);
  assert.equal((await call('anita', 'GET', '/asset-requests/form-options')).status, 403, 'cannot raise, so no lists');
});

test('only the direct manager is told, whatever their designation', async () => {
  assert.deepEqual((await raise('ramesh', goods())).told, ['anita']);
  assert.deepEqual((await raise('ramesh', training())).told, ['anita']);
  assert.deepEqual((await raise('preeti', training())).told, ['nakul']);
});

test('without a manager, the Super Admin is told', async () => {
  await person('alone', null, { grantedPermissions: RAISE });
  assert.deepEqual((await raise('alone', goods())).told, ['admin']);
});

test('a manager without Request One access can open and approve their team’s requests', async () => {
  const { id } = await raise('ramesh', goods());
  const list = await call('anita', 'GET', '/asset-requests?limit=50');
  assert.equal(list.status, 200);
  assert.ok(list.body.data.every((row) => row.requestorId.fullName === 'ramesh'));
  assert.equal(list.body.data.find((row) => row._id === id).viewerIsManager, true);
  const opened = await call('anita', 'GET', `/asset-requests?requestId=${id}`);
  assert.deepEqual(opened.body.data.map((row) => row._id), [id], 'opens the one from the notification');
  assert.equal((await call('nakul', 'GET', `/asset-requests?requestId=${id}`)).body.data.length, 0);
  assert.equal((await call('anita', 'POST', `/asset-requests/${id}/approve`, {})).status, 200);
  assert.equal((await call('anita', 'GET', '/auth/me')).body.data.managesTeam, true);
  assert.equal((await call('ramesh', 'GET', '/auth/me')).body.data.managesTeam, false);
});

test('any manager above can see, approve and refuse', async () => {
  const first = await raise('ramesh', goods({ assetId: String(asset._id), logisticsProducts: [{ productType: 'Medical Device', productName: 'BMD', qty: 1, uomId: String(uom._id) }] }));
  const list = await call('head', 'GET', '/asset-requests?limit=50');
  assert.equal(list.body.data.find((row) => row._id === first.id).viewerIsManager, true);
  assert.equal((await call('head', 'GET', `/asset-requests/${first.id}`)).status, 200);
  assert.equal((await call('head', 'POST', `/asset-requests/${first.id}/approve`, {})).status, 200);
  const second = await raise('ramesh', goods());
  assert.equal((await call('head', 'POST', `/asset-requests/${second.id}/reject`, { reason: 'Not now' })).status, 200);
});

test('nobody else can: not the person, another team’s manager, or someone with no team', async () => {
  const { id } = await raise('ramesh', goods());
  for (const name of ['ramesh', 'nakul', 'preeti']) {
    assert.equal((await call(name, 'POST', `/asset-requests/${id}/approve`, {})).status, 403, name);
  }
  assert.ok(!(await call('nakul', 'GET', '/asset-requests?limit=50')).body.data.some((row) => row._id === id));
  assert.equal((await call('nakul', 'GET', `/asset-requests/${id}`)).status, 403);
  await person('visitor', 'anita');
  assert.equal((await call('visitor', 'GET', '/asset-requests')).status, 403);
});
