/** Goods Issuance Request from the first form to Delivered or RTO, for every issue kind, as the people who do it. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { AssetRequest } from '../assetRequests/assetRequest.model.js';
import assetRequestRoutes from '../assetRequests/assetRequest.routes.js';
import { Asset } from '../assets/asset.model.js';
import { CampOpsClient } from '../campOps/campOps.model.js';
import { Contact } from '../contacts/contact.model.js';
import { User } from '../users/user.model.js';
import { LogisticsInOutEntry, LogisticsProduct, LogisticsStockItem, LogisticsUom, LogisticsWarehouse } from './logistics.model.js';
import { loadDashboardRows } from './logistics.dashboardRows.js';
import logisticsRoutes from './logistics.routes.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goods-issue-'));
const people = {};
let server;
let base;
let warehouse;
let uom;
let swab;
let strip;
let puri;
let patna;
let client;

const person = async (name, grantedPermissions, extra = {}) => {
  const email = `${name}@tylo.local`;
  const user = await User.create({
    email, username: email, fullName: name, passwordHash: 'x', isActive: true, isDeleted: false, tokenVersion: 0, roleIds: [], grantedPermissions, ...extra,
  });
  people[name] = { user, token: jwt.sign({ sub: String(user._id), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '10m' }) };
  return user;
};

test.before(async () => {
  configurePersistence({ backend: 'file', dataDirectory: dir });
  await hydratePersistence();
  const manager = await person('manager', []);
  await person('requester', ['logistics:request', 'asset-requests:read'], { reportingManagerId: manager._id });
  await person('issuer', ['asset-requests:logistics:manage', 'logistics:read']);
  await person('store', ['logistics:read', 'logistics:write', 'asset-requests:logistics:manage']);
  await person('viewer', ['logistics:read', 'asset-requests:read']);
  await person('finance', ['asset-requests:finance:manage', 'finance:request']);
  await person('admin', ['*'], { systemRole: 'Super Admin' });
  warehouse = await LogisticsWarehouse.create({ name: 'Mumbai', code: 'WH', isActive: true, isDeleted: false });
  uom = await LogisticsUom.create({ name: 'Pieces', code: 'PCS', isActive: true, isDeleted: false });
  const product = (name) => LogisticsProduct.create({
    name, productType: 'Consumable', trackingKind: 'Batch', expiryApplicable: true, uomId: uom._id, isActive: true, isDeleted: false,
  });
  swab = await product('Alcohol Swab');
  strip = await product('RBS Strip');
  const contact = (name, city) => Contact.create({ name, city, state: 'State', contact: '9000000000', address: `${city} road`, pinCode: '752001', isDeleted: false });
  puri = await contact('Puri HCW', 'Puri');
  patna = await contact('Patna HCW', 'Patna');
  client = await CampOpsClient.create({ name: 'Acme Pharma', code: 'ACME', isActive: true, isDeleted: false });
  const app = express();
  app.use(express.json());
  app.use('/logistics', logisticsRoutes);
  app.use('/asset-requests', assetRequestRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  server?.close();
  clearPersistenceCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (who, method, url, body) => {
  const res = await fetch(base + url, {
    method, headers: { authorization: `Bearer ${people[who].token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body).slice(0, 400));
  return res.body.data;
};
const refused = (res, status, words) => {
  assert.equal(res.status, status, JSON.stringify(res.body).slice(0, 400));
  if (words) assert.match(JSON.stringify(res.body), words);
};

const form = (kind, over = {}) => ({
  requestType: 'LOGISTICS', logisticsKind: kind, transportMode: 'Courier', priority: 'High', clientId: client._id, clientName: 'Acme Pharma',
  divisionTherapy: 'Diabetes', hiringMethod: 'HbA1c', reason: 'For the camp',
  ...(kind === 'Fresh Dispatch' ? {} : { fromContactId: puri._id }), toContactId: patna._id,
  logisticsProducts: [swab, strip].map((p) => ({ productType: 'Consumable', productId: p._id, productName: p.name, qty: 10, uomId: uom._id })),
  ...over,
});
const raise = async (kind, over) => ok(await call('requester', 'POST', '/asset-requests', form(kind, over)), 201);
const approved = async (kind, over) => {
  const row = await raise(kind, over);
  return ok(await call('manager', 'POST', `/asset-requests/${row._id}/approve`, {}));
};
const pack = (row, { who = 'store', items = {}, lines = [0, 1], batch = 'B1', expiry = '2028-01-31', ...over } = {}) => call(who, 'POST', '/logistics/in-out/package', {
  entryType: row.logisticsKind === 'Recall / Pickup' ? 'Return' : 'Outward', assetRequestId: row._id, logisticsKind: row.logisticsKind, priority: 'High',
  deliveryMode: row.transportMode, warehouseId: warehouse._id, recipientName: 'Someone', city: 'Patna', toAddress: 'Patna road', toPinCode: '800001',
  transactionDate: '2026-12-29', packageWeight: '2', applicableWeight: '2', declaredPrice: '500', serviceType: 'PRIORITY',
  items: lines.map((i) => {
    const line = row.logisticsProducts[i];
    return {
      assetRequestLineId: line.lineId, packageStatus: 'Package ready', productId: line.productId, productType: line.productType, productName: line.productName, qty: line.qty,
      uomId: line.uomId, trackingKind: 'Batch', batchNumber: batch, batchOrSerial: batch, expiryApplicable: true, expiryDate: expiry, ...items[i],
    };
  }),
  ...over,
});
const issue = (row, body = {}, who = 'issuer') =>
  call(who, 'POST', `/asset-requests/${row._id}/process`, { issueNote: 'Handed over', transportMode: row.transportMode, awbNumber: 'AWB1', ...body });
const entriesOf = (row) => LogisticsInOutEntry.find({ assetRequestId: row._id, isDeleted: false });
const mark = async (row, outcome, who = 'store', extra = {}) => call(who, 'PATCH', `/logistics/in-out/${(await entriesOf(row))[0]._id}/delivery`, { outcome, ...extra });
const now = (row) => AssetRequest.findById(row._id);
const stock = async (batch = 'B1') => {
  const rows = await LogisticsStockItem.find({ batchNumber: batch, isDeleted: false });
  return [swab, strip].map((p) => rows.filter((r) => String(r.productId) === String(p._id)).reduce((n, r) => n + Number(r.quantity), 0));
};
const receive = async (batch, qty = 100, expiryDate = '2028-01-31') => {
  for (const p of [swab, strip]) {
    ok(await call('store', 'POST', '/logistics/in-out', {
      entryType: 'Inward', productId: p._id, productName: p.name, productType: 'Consumable', qty, warehouseId: warehouse._id, batchNumber: batch, batchOrSerial: batch,
      trackingKind: 'Batch', expiryApplicable: true, expiryDate, transactionDate: '2026-12-01', vendor: 'Acme', invoiceNumber: batch, deliveryMode: 'Hand Delivery',
    }), 201);
  }
};

for (const kind of ['Fresh Dispatch', 'Inter Transfer', 'Recall / Pickup']) {
  for (const outcome of ['Delivered', 'RTO']) {
    test(`${kind} by courier: request, approve, pack, issue, ${outcome}`, async () => {
      const batch = `${kind}-${outcome}`;
      if (kind !== 'Recall / Pickup') await receive(batch);
      const row = await approved(kind);
      assert.equal(ok(await pack(row, { batch }), 201).length, 2);
      ok(await issue(row));
      assert.equal((await now(row)).status, 'COMPLETED');
      ok(await mark(row, outcome));
      const entries = await entriesOf(row);
      assert.deepEqual(entries.map((e) => [e.dispatchStatus, e.awbNumber]), [[outcome, 'AWB1'], [outcome, 'AWB1']]);
      refused(await mark(row, outcome === 'RTO' ? 'Delivered' : 'RTO'), 409);
    });
  }
  test(`${kind} by hand and by porter: no AWB needed`, async () => {
    const batch = `${kind}-hand`;
    if (kind !== 'Recall / Pickup') await receive(batch);
    for (const transportMode of ['Hand Delivery', 'Porter']) {
      const row = await approved(kind, { transportMode });
      ok(await pack(row, { batch }), 201);
      ok(await issue(row, { awbNumber: '' }));
      ok(await mark(row, 'Delivered'));
    }
  });
}

test('recall: one line once, packed twice is refused, and stock goes up once', async () => {
  const row = await approved('Recall / Pickup');
  ok(await pack(row, { batch: 'REC' }), 201);
  refused(await pack(row, { batch: 'REC' }), 409);
  assert.deepEqual(await stock('REC'), [10, 10]);
});

test('recall of stock close to expiry needs no second approval', async () => {
  const row = await approved('Recall / Pickup');
  ok(await pack(row, { batch: 'NEAR', expiry: '2027-02-28' }), 201);
});

test('a recall packed before this fix can still be issued', async () => {
  const row = await approved('Recall / Pickup');
  ok(await pack(row, { batch: 'OLD' }), 201);
  await AssetRequest.findOneAndUpdate({ _id: row._id }, { $set: { fulfilledLineIds: [], logisticsProducts: row.logisticsProducts } });
  const listed = ok(await call('store', 'GET', '/asset-requests?requestType=LOGISTICS&status=APPROVED&limit=500')).find((r) => r._id === row._id);
  assert.equal(listed.fulfilledLineIds.length, 2);
  ok(await issue(row));
});

test('the package must be of the kind that was requested', async () => {
  await receive('KIND');
  const fresh = await approved('Fresh Dispatch');
  refused(await pack(fresh, { batch: 'KIND', entryType: 'Return' }), 400);
  refused(await pack(fresh, { batch: 'KIND', entryType: 'Inward' }), 400);
  const recall = await approved('Recall / Pickup');
  refused(await pack(recall, { batch: 'KIND', entryType: 'Outward' }), 400);
  assert.deepEqual(await stock('KIND'), [100, 100]);
});

test('nothing is packed before approval, after refusal, or for an unknown request', async () => {
  for (const kind of ['Fresh Dispatch', 'Recall / Pickup']) {
    const row = await raise(kind);
    refused(await pack(row, { batch: 'KIND' }), 409);
    ok(await call('manager', 'POST', `/asset-requests/${row._id}/reject`, { reason: 'No' }));
    refused(await pack(row, { batch: 'KIND' }), 409);
    refused(await pack({ ...row, _id: 'f'.repeat(24) }, { batch: 'KIND' }), 404);
  }
});

test('a courier parcel waiting for its AWB cannot be closed without it', async () => {
  await receive('AWB');
  const row = await approved('Fresh Dispatch');
  ok(await pack(row, { batch: 'AWB' }), 201);
  refused(await call('issuer', 'POST', `/asset-requests/${row._id}/complete`, {}), 409, /AWB/);
  refused(await issue(row, { transportMode: 'Hand Delivery', awbNumber: '' }), 409, /AWB/);
  refused(await issue(row, { awbNumber: '  ' }), 400, /AWB/);
  refused(await mark(row, 'Delivered'), 409, /AWB/);
  refused(await mark(row, 'RTO'), 409, /AWB/);
  ok(await issue(row));
  ok(await mark(row, 'Delivered'));
});

test('cancel and delete are refused once stock has left, and allowed again when it is back', async () => {
  await receive('CAN');
  const row = await approved('Fresh Dispatch');
  ok(await pack(row, { batch: 'CAN' }), 201);
  assert.deepEqual(await stock('CAN'), [90, 90]);
  refused(await call('requester', 'POST', `/asset-requests/${row._id}/cancel`, { reason: 'Changed' }), 409, /packed/);
  refused(await call('admin', 'POST', `/asset-requests/${row._id}/delete`, { deletionReason: 'Wrong request' }), 409, /packed/);
  for (const entry of await entriesOf(row)) ok(await call('admin', 'POST', `/logistics/in-out/${entry._id}/delete`, { deletionReason: 'Wrong batch' }));
  assert.deepEqual(await stock('CAN'), [100, 100]);
  ok(await call('requester', 'POST', `/asset-requests/${row._id}/cancel`, { reason: 'Changed' }));
});

test('a deleted package can be packed again', async () => {
  await receive('AGAIN');
  const row = await approved('Fresh Dispatch');
  ok(await pack(row, { batch: 'AGAIN' }), 201);
  const [first] = await entriesOf(row);
  ok(await call('admin', 'POST', `/logistics/in-out/${first._id}/delete`, { deletionReason: 'Wrong batch' }));
  refused(await issue(row), 409);
  const line = row.logisticsProducts.findIndex((l) => l.lineId === first.assetRequestLineId);
  ok(await pack(row, { batch: 'AGAIN', lines: [line] }), 201);
  assert.deepEqual(await stock('AGAIN'), [90, 90]);
  ok(await issue(row));
});

test('nothing in stock: the request is not closed as issued, and can be packed when stock comes', async () => {
  const row = await approved('Fresh Dispatch');
  const none = { packageStatus: 'No stock' };
  ok(await pack(row, { items: { 0: none, 1: none } }), 201);
  refused(await issue(row), 409);
  refused(await call('issuer', 'POST', `/asset-requests/${row._id}/complete`, {}), 409);
  await receive('LATE');
  ok(await pack(row, { batch: 'LATE' }), 201);
  ok(await issue(row));
});

test('closed parcels stay closed when edited', async () => {
  await receive('EDIT');
  const row = await approved('Fresh Dispatch');
  ok(await pack(row, { batch: 'EDIT' }), 201);
  ok(await issue(row));
  const [entry] = await entriesOf(row);
  ok(await call('store', 'PATCH', `/logistics/in-out/${entry._id}`, { dispatchStatus: 'Delivered', remark: 'x' }));
  assert.equal((await entriesOf(row))[0].dispatchStatus, 'POD Booked', 'Delivered has its own button');
  ok(await mark(row, 'RTO'));
  ok(await call('store', 'PATCH', `/logistics/in-out/${entry._id}`, { dispatchStatus: 'Open', deliveryOutcome: 'Delivered', closedAt: 'x', remark: 'y' }));
  const after = (await entriesOf(row))[0];
  assert.deepEqual([after.dispatchStatus, after.deliveryOutcome, after.remark], ['RTO', 'RTO', 'y']);
  refused(await call('store', 'PATCH', `/logistics/in-out/${entry._id}`, { qty: 1 }), 409);
});

test('delivery date must be a real date that has come', async () => {
  await receive('DATE');
  const row = await approved('Fresh Dispatch');
  ok(await pack(row, { batch: 'DATE' }), 201);
  ok(await issue(row));
  refused(await mark(row, 'Delivered', 'store', { deliveredAt: 'soon' }), 400);
  refused(await mark(row, 'Delivered', 'store', { deliveredAt: '2099-01-01' }), 400);
  refused(await mark(row, 'Lost'), 400);
});

test('what the form must have', async () => {
  const bad = [
    [{ logisticsKind: 'Gift' }], [{ transportMode: '' }], [{ priority: 'Whenever' }], [{ clientId: '', clientName: '' }], [{ divisionTherapy: '' }], [{ hiringMethod: '' }],
    [{ logisticsProducts: [] }], [{ toContactId: '' }], [{ toContactId: 'f'.repeat(24) }], [{ clientId: 'f'.repeat(24) }],
    [{ toContactId: puri._id }, 'Inter Transfer'], [{ fromContactId: '' }, 'Inter Transfer'], [{ fromContactId: '' }, 'Recall / Pickup'],
    ...[0, -1, 'many', null].map((qty) => [{ logisticsProducts: [{ productType: 'Consumable', productId: swab._id, qty, uomId: uom._id }] }]),
    [{ logisticsProducts: [1, 2].map(() => ({ productType: 'Consumable', productId: swab._id, qty: 1, uomId: uom._id })) }],
    [{ logisticsProducts: [{ productType: 'Consumable', productName: 'x', qty: 1 }] }],
    [{ logisticsProducts: [{ productType: 'Medical Device', productName: 'Analyser', qty: 1, uomId: uom._id }] }],
  ];
  for (const [over, kind = 'Fresh Dispatch'] of bad) {
    const res = await call('requester', 'POST', '/asset-requests', form(kind, over));
    assert.equal(res.status, 400, `${kind} ${JSON.stringify(over)} → ${res.status}`);
  }
});

test('who may do what', async () => {
  await receive('ROLE');
  const outsiders = ['viewer', 'finance'];
  for (const who of [...outsiders, 'issuer', 'store']) refused(await call(who, 'POST', '/asset-requests', form('Fresh Dispatch')), 403);
  const row = await raise('Fresh Dispatch');
  for (const who of ['requester', 'store', 'issuer', ...outsiders]) {
    refused(await call(who, 'POST', `/asset-requests/${row._id}/approve`, {}), 403);
    refused(await call(who, 'POST', `/asset-requests/${row._id}/reject`, { reason: 'x' }), 403);
  }
  for (const who of outsiders) {
    refused(await call(who, 'GET', `/asset-requests/${row._id}`), 403);
    refused(await call(who, 'POST', `/asset-requests/${row._id}/cancel`, { reason: 'x' }), 403);
    assert.equal(ok(await call(who, 'GET', '/asset-requests?limit=500')).length, 0);
  }
  ok(await call('manager', 'GET', `/asset-requests/${row._id}`));
  refused(await call('manager', 'POST', `/asset-requests/${row._id}/reject`, {}), 400);
  ok(await call('manager', 'POST', `/asset-requests/${row._id}/approve`, {}));
  refused(await call('manager', 'POST', `/asset-requests/${row._id}/approve`, {}), 400);
  for (const who of ['requester', 'manager', 'issuer', ...outsiders]) refused(await pack(row, { who, batch: 'ROLE' }), 403);
  ok(await pack(row, { batch: 'ROLE' }), 201);
  for (const who of ['requester', 'manager', ...outsiders]) {
    refused(await issue(row, {}, who), 403);
    refused(await call(who, 'POST', `/asset-requests/${row._id}/complete`, {}), 403);
  }
  ok(await issue(row));
  for (const who of ['requester', 'manager', 'issuer', ...outsiders]) refused(await mark(row, 'Delivered', who), 403);
  const [entry] = await entriesOf(row);
  for (const who of ['requester', 'manager', 'issuer', 'store', ...outsiders]) {
    refused(await call(who, 'POST', `/logistics/in-out/${entry._id}/delete`, { deletionReason: 'because' }), 403);
    refused(await call(who, 'POST', `/asset-requests/${row._id}/delete`, { deletionReason: 'because' }), 403);
  }
});

test('two people at once: one package, one issue, one outcome', async () => {
  await receive('RACE');
  const row = await approved('Fresh Dispatch');
  const codes = async (calls) => (await Promise.all(calls)).map((r) => r.status).sort();
  assert.deepEqual(await codes([pack(row, { batch: 'RACE' }), pack(row, { batch: 'RACE' })]), [201, 409]);
  assert.deepEqual(await stock('RACE'), [90, 90]);
  const [a, b] = await codes([issue(row), issue(row, {}, 'admin')]);
  assert.ok(a === 200 && b >= 400);
  const [c, d] = await codes([mark(row, 'Delivered'), mark(row, 'RTO', 'admin')]);
  assert.ok(c === 200 && d === 409, `${c} ${d}`);
});

const receiveBack = async (row, who = 'store') => call(who, 'PATCH', `/logistics/in-out/${(await entriesOf(row))[0]._id}/rto-received`, {});
const dashboard = async () => (await loadDashboardRows()).length;

for (const kind of ['Fresh Dispatch', 'Inter Transfer']) {
  test(`${kind} RTO: stock comes back only when the parcel is received at Tylo, once`, async () => {
    const batch = `BACK-${kind}`;
    await receive(batch);
    const row = await approved(kind);
    ok(await pack(row, { batch }), 201);
    ok(await issue(row));
    refused(await receiveBack(row), 409, /marked RTO/);
    ok(await mark(row, 'RTO'));
    assert.deepEqual(await stock(batch), [90, 90], 'the courier still has it');
    const counted = await dashboard();
    for (const who of ['requester', 'manager', 'issuer', 'viewer', 'finance']) refused(await receiveBack(row, who), 403);
    const codes = (await Promise.all([receiveBack(row), receiveBack(row, 'admin')])).map((r) => r.status).sort();
    assert.deepEqual(codes, [200, 409]);
    refused(await receiveBack(row), 409, /already received/);
    assert.deepEqual(await stock(batch), [100, 100]);
    assert.equal(await dashboard(), counted - 2, 'no longer counted as issued');
    const pod = ok(await call('store', 'GET', '/logistics/in-out/pods?limit=500')).find((p) => p.assetRequestId === row._id);
    assert.equal(pod.dispatchStatus, 'RTO');
    assert.ok(pod.rtoReceivedAt);
    // What came back can be sent again, all of it
    const next = await approved(kind, { logisticsProducts: [{ productType: 'Consumable', productId: swab._id, qty: 100, uomId: uom._id }] });
    ok(await pack(next, { batch, lines: [0] }), 201);
    assert.deepEqual(await stock(batch), [0, 100]);
    // Deleting the old one later does not add it a second time
    for (const entry of await entriesOf(row)) ok(await call('admin', 'POST', `/logistics/in-out/${entry._id}/delete`, { deletionReason: 'Clean up' }));
    assert.deepEqual(await stock(batch), [0, 100]);
  });
}

test('recall RTO: it never reached Tylo, so it leaves the stock again', async () => {
  const row = await approved('Recall / Pickup');
  ok(await pack(row, { batch: 'RBACK' }), 201);
  ok(await issue(row));
  assert.deepEqual(await stock('RBACK'), [10, 10]);
  ok(await mark(row, 'RTO'));
  assert.deepEqual(await stock('RBACK'), [0, 0]);
  refused(await receiveBack(row), 409);
});

test('recall RTO after some of it was issued: refused, and nothing changes', async () => {
  const row = await approved('Recall / Pickup');
  ok(await pack(row, { batch: 'RSOLD' }), 201);
  ok(await issue(row));
  const out = await approved('Fresh Dispatch', { transportMode: 'Hand Delivery', logisticsProducts: [{ productType: 'Consumable', productId: strip._id, qty: 4, uomId: uom._id }] });
  ok(await pack(out, { batch: 'RSOLD', lines: [0] }), 201);
  refused(await mark(row, 'RTO'), 409, /already been issued/);
  assert.deepEqual(await stock('RSOLD'), [10, 6]);
  assert.equal((await entriesOf(row))[0].dispatchStatus, 'POD Booked');
  ok(await mark(row, 'Delivered'));
});

test('by hand, products come back one at a time; the request can then be cancelled', async () => {
  await receive('HAND');
  const row = await approved('Fresh Dispatch', { transportMode: 'Hand Delivery' });
  ok(await pack(row, { batch: 'HAND' }), 201);
  const entries = await entriesOf(row);
  for (const [i, entry] of entries.entries()) {
    ok(await call('store', 'PATCH', `/logistics/in-out/${entry._id}/delivery`, { outcome: 'RTO' }));
    refused(await call('requester', 'POST', `/asset-requests/${row._id}/cancel`, { reason: 'Returned' }), 409);
    ok(await call('store', 'PATCH', `/logistics/in-out/${entry._id}/rto-received`, {}));
    assert.deepEqual((await stock('HAND')).sort((a, b) => a - b), i ? [100, 100] : [90, 100]);
  }
  ok(await call('requester', 'POST', `/asset-requests/${row._id}/cancel`, { reason: 'Returned' }));
});

test('the device comes back with an RTO', async () => {
  await receive('DRTO');
  const asset = await Asset.create({ assetTag: 'TY-2', serialNumber: 'S2', deviceNameSnapshot: 'Analyser', status: 'Warehouse', isDeleted: false });
  const over = { assetId: asset._id, logisticsProducts: [{ productType: 'Consumable', productId: swab._id, qty: 1, uomId: uom._id }] };
  const where = async () => {
    const a = await Asset.findById(asset._id);
    return [a.status, a.contactId ? String(a.contactId) : null, a.openMovementId || null];
  };
  const send = async (kind, extra = {}) => {
    const row = await approved(kind, { ...over, ...extra });
    ok(await pack(row, { batch: 'DRTO', lines: [0] }), 201);
    ok(await issue(row));
    return row;
  };
  const out = await send('Fresh Dispatch');
  ok(await mark(out, 'RTO'));
  assert.deepEqual(await where(), ['Assigned', String(patna._id), null], 'the courier still has it');
  ok(await receiveBack(out));
  assert.deepEqual(await where(), ['Warehouse', null, null]);

  ok(await mark(await send('Fresh Dispatch'), 'Delivered'));
  const recall = { fromContactId: patna._id, toContactId: puri._id };
  ok(await mark(await send('Recall / Pickup', recall), 'RTO'));
  assert.deepEqual(await where(), ['Assigned', String(patna._id), null], 'still with the person it was to come from');

  // It has moved on since: an old RTO does not pull it back
  ok(await mark(await send('Recall / Pickup', recall), 'Delivered'));
  const old = await send('Fresh Dispatch');
  ok(await mark(old, 'RTO'));
  await Asset.findOneAndUpdate({ _id: asset._id }, { $set: { contactId: puri._id } });
  ok(await receiveBack(old));
  assert.deepEqual(await where(), ['Assigned', String(puri._id), null]);
});

test('a device goes to the recipient on Issue, is locked meanwhile, and a recall brings it back', async () => {
  const asset = await Asset.create({ assetTag: 'TY-1', serialNumber: 'S1', deviceNameSnapshot: 'Analyser', status: 'Warehouse', isDeleted: false });
  const over = { assetId: asset._id, transportMode: 'Hand Delivery', logisticsProducts: [{ productType: 'Consumable', productId: swab._id, qty: 1, uomId: uom._id }] };
  await receive('DEV');
  const first = await approved('Fresh Dispatch', over);
  refused(await call('requester', 'POST', '/asset-requests', form('Fresh Dispatch', over)), 400);
  ok(await pack(first, { batch: 'DEV', lines: [0] }), 201);
  ok(await issue(first, { awbNumber: '' }));
  let at = await Asset.findById(asset._id);
  assert.deepEqual([at.status, String(at.contactId), at.openMovementId || null], ['Assigned', String(patna._id), null]);
  const back = await approved('Recall / Pickup', { ...over, fromContactId: patna._id, toContactId: puri._id });
  ok(await pack(back, { batch: 'DEV', lines: [0] }), 201);
  ok(await issue(back, { awbNumber: '' }));
  at = await Asset.findById(asset._id);
  assert.deepEqual([at.status, at.contactId || null], ['Warehouse', null]);
});
