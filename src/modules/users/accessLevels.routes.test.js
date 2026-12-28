/** Each level opens its own module and nothing else, checked through the real routes. */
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
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { User } from './user.model.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-levels-'));
const people = {};
let server;
let base;

const ACCESS = {
  none: [],
  assetRequest: ['assets:request'],
  assetView: ['assets:read'],
  movementEdit: ['logistics:read', 'logistics:write', 'logistics:master'],
  documentEdit: ['agreements:read', 'agreements:write', 'documents:write'],
  productsView: ['masters:products:read'],
  productsEdit: ['masters:products:read', 'masters:products:write'],
  peopleRequest: ['masters:people:request'],
  campView: ['camps:read'],
  campEdit: ['camps:read', 'camps:request'],
  campApprove: ['camps:read', 'camps:approve'],
  peopleEdit: ['masters:people:read', 'masters:people:write'],
};

async function status(name, method, url, body) {
  return (await call(name, method, url, body)).status;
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

before(async () => {
  configurePersistence({ backend: 'file', dataDirectory: dir });
  for (const [name, grantedPermissions] of Object.entries(ACCESS)) {
    people[name] = await User.create({
      email: `${name}@tylo.test`, username: name, fullName: name, systemRole: 'User', grantedPermissions, roleIds: [],
      isActive: true, isDeleted: false, passwordHash: 'x', tokenVersion: 0,
    });
  }
  await Asset.create({ assetTag: 'A-1', serialNumber: 'S-1', deviceNameSnapshot: 'BMD', remarks: 'private', status: 'Available', isDeleted: false });
  server = http.createServer(createApp());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  clearPersistenceCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

const ASSETS = '/assets';
const EXPENSE = ['POST', '/logistics/expense-categories', { name: 'Travel' }];
const CONTACT = ['POST', '/contacts', {}];
const FORBIDDEN = 403;

test('Asset One: only View opens the register; Document One sees just enough to link a device', async () => {
  for (const name of ['none', 'assetRequest', 'movementEdit', 'productsEdit']) {
    assert.equal(await status(name, 'GET', ASSETS), FORBIDDEN, name);
  }
  assert.equal((await call('assetView', 'GET', ASSETS)).body.data[0].remarks, 'private');
  const linked = (await call('documentEdit', 'GET', ASSETS)).body.data[0];
  assert.equal(linked.serialNumber, 'S-1');
  assert.equal('remarks' in linked, false);
});

test('Master One: Edit is needed to change records, and Movement or Document Edit no longer gives it', async () => {
  for (const name of ['none', 'movementEdit', 'documentEdit', 'productsView', 'peopleEdit']) {
    assert.equal(await status(name, ...EXPENSE), FORBIDDEN, name);
  }
  assert.notEqual(await status('productsEdit', ...EXPENSE), FORBIDDEN);
  assert.equal(await status('productsView', 'GET', '/logistics/products'), 200);
  assert.equal(await status('movementEdit', 'GET', '/logistics/products'), 200, 'Movement One still fills its own forms');
  for (const name of ['none', 'documentEdit', 'movementEdit', 'productsEdit', 'peopleRequest']) {
    assert.equal(await status(name, ...CONTACT), FORBIDDEN, name);
  }
  assert.notEqual(await status('peopleEdit', ...CONTACT), FORBIDDEN);
});

test('Camp One follows its ticks: None, View, Edit, Approve', async () => {
  const LIST = ['GET', '/camp-ops/camps'];
  const CREATE = ['POST', '/camp-ops/camps', {}];
  const APPROVE = ['POST', '/camp-ops/camps/missing/approve', {}];
  const SUBMIT = ['POST', '/camp-ops/camps/missing/submit-to-finance', {}];
  const allowed = async (name) => {
    const codes = [];
    for (const step of [LIST, CREATE, APPROVE, SUBMIT]) codes.push((await status(name, ...step)) !== FORBIDDEN);
    return codes;
  };
  assert.deepEqual(await allowed('none'), [false, false, false, false]);
  assert.deepEqual(await allowed('campView'), [true, false, false, false]);
  assert.deepEqual(await allowed('campEdit'), [true, true, false, false]);
  assert.deepEqual(await allowed('campApprove'), [true, false, true, true]);
});

test('refusing or cancelling a camp by saving it needs Approve, not just Edit', async () => {
  const client = await CampOpsClient.create({ name: 'Acme', code: 'acm', isDeleted: false });
  await CampOpsClientMaster.create({
    clientId: String(client._id), clientName: 'Acme', programName: 'Cardio', campName: 'BMD', isActive: true, isDeleted: false,
    assignedUserEmails: ['campEdit@tylo.test', 'campapprove@tylo.test', 'campedit@tylo.test', 'campApprove@tylo.test'],
  });
  const camp = (lifecycleStage) => CampOpsCamp.create({
    campId: `C-${lifecycleStage}`, clientId: String(client._id), clientName: 'Acme', campaignType: 'Cardio', campaignName: 'BMD',
    doctorName: 'Dr. Rao', campDate: '2030-01-10', startTime: '10:00', endTime: '14:00', status: 'approved', lifecycleStage, isDeleted: false,
  });
  const refuse = { editingStage: 'assignment', lifecycleOnly: true, assignmentDecision: 'refuse', assignmentRefusalReason: 'Refused' };
  const cancel = { editingStage: 'execution', lifecycleOnly: true, executionStatus: 'Cancelled by Client', cancellationReason: 'Doctor away' };
  for (const [stage, body] of [['assignment', refuse], ['execution', cancel]]) {
    const { _id } = await camp(stage);
    const saved = await call('campEdit', 'PUT', `/camp-ops/camps/${_id}`, body);
    assert.equal(saved.status, FORBIDDEN, JSON.stringify(saved.body));
    assert.match(saved.body.error.message, /Approve access/);
    assert.equal((await CampOpsCamp.findOne({ _id })).status, 'approved');
  }
});

test('Request on one module raises that kind only', async () => {
  const raise = (name, body) => status(name, 'POST', '/asset-requests', { reason: 'x', ...body });
  const asset = { requestType: 'OTHER', otherCategory: 'Asset Request', otherSubcategory: 'New Asset' };
  assert.equal(await raise('assetRequest', asset), 201);
  assert.equal(await raise('assetRequest', { ...asset, otherCategory: 'IT Support', otherSubcategory: 'Software Support' }), FORBIDDEN);
  assert.equal(await raise('assetRequest', { requestType: 'HIRING' }), FORBIDDEN);
  assert.equal(await raise('none', asset), FORBIDDEN);
  assert.equal(await raise('peopleRequest', { requestType: 'MASTER_ADD', masterEntity: 'products' }), FORBIDDEN);
  assert.notEqual(await raise('peopleRequest', { requestType: 'MASTER_ADD', masterEntity: 'contacts' }), FORBIDDEN);
  assert.equal(await status('assetRequest', 'GET', '/asset-requests'), 200);
  assert.equal(await status('assetRequest', 'GET', '/asset-requests/form-options'), 200);
});
