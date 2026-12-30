import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import XLSX from 'xlsx';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import { AssetRequest } from '../assetRequests/assetRequest.model.js';
import { User } from '../users/user.model.js';
import { LogisticsInOutEntry, LogisticsProduct, LogisticsStockItem, LogisticsWarehouse } from './logistics.model.js';
import logisticsRoutes from './logistics.routes.js';
import assetRequestRoutes from '../assetRequests/assetRequest.routes.js';

/** One package for several products of a request: one POD, one delivery, separate stock. */
export function runPackageSuite({ connect, close }) {
  let server;
  let base;
  let token;
  let warehouse;
  const products = [];

  test.before(async () => {
    await connect();
    const email = 'package@tylo.local';
    const user = await User.create({
      email, username: email, fullName: email, passwordHash: 'x', isActive: true, tokenVersion: 0, roleIds: [], grantedPermissions: ['*'],
    });
    token = jwt.sign({ sub: String(user._id), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
    warehouse = await LogisticsWarehouse.create({ name: 'Mumbai', code: 'WH-MUM', isActive: true, isDeleted: false });
    for (const name of ['Safety Lancets', 'Alcohol Swab', 'RBS Strip']) {
      products.push(await LogisticsProduct.create({
        name, productType: 'Consumable', trackingKind: 'Batch', expiryApplicable: true, isActive: true, isDeleted: false,
      }));
    }
    const app = express();
    app.use(express.json());
    app.use('/logistics', logisticsRoutes);
    app.use('/asset-requests', assetRequestRoutes);
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}/logistics`;
  });
  test.after(async () => {
    server?.close();
    await close?.();
  });

  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const stockIn = async (batchNumber, qty = 100) => {
    for (const product of products) {
      const res = await call('POST', '/in-out', {
        entryType: 'Inward', productId: product._id, productName: product.name, productType: 'Consumable', qty, warehouseId: warehouse._id,
        batchNumber, batchOrSerial: batchNumber, trackingKind: 'Batch', expiryApplicable: true, expiryDate: '2028-01-31',
        transactionDate: '2026-12-01', vendor: 'Acme', invoiceNumber: `INV-${batchNumber}`, deliveryMode: 'Hand Delivery', remark: 'stock',
      });
      assert.equal(res.status, 201, JSON.stringify(res.body));
    }
  };
  const onHand = async (batchNumber) => {
    const rows = await LogisticsStockItem.find({ batchNumber, isDeleted: false });
    return products.map((p) => rows.filter((r) => String(r.productId) === String(p._id) && r.status === 'Available').reduce((n, r) => n + Number(r.quantity), 0));
  };
  const request = (extra = {}) => AssetRequest.create({
    requestNumber: `G-${Math.random()}`, requestType: 'LOGISTICS', status: 'APPROVED', logisticsKind: 'Fresh Dispatch', isDeleted: false,
    fulfilledLineIds: [], fulfillmentPendingLineIds: [],
    logisticsProducts: products.map((p, i) => ({ lineId: `line-${i}`, productId: p._id, productName: p.name, productType: 'Consumable', qty: 50 })),
    ...extra,
  });
  const pack = (req, batch, items, extra = {}) => call('POST', '/in-out/package', {
    entryType: 'Outward', assetRequestId: req._id, logisticsKind: 'Fresh Dispatch', priority: 'Medium', deliveryMode: 'Courier',
    warehouseId: warehouse._id, recipientName: 'Rajit', city: 'Puri', toAddress: 'Puri', toPinCode: '752001', number: '9000000000',
    transactionDate: '2026-12-29', remark: 'Fresh Dispatch', packageWeight: '2', applicableWeight: '2', declaredPrice: '500',
    serviceType: 'PRIORITY', podRemark: 'DTDC',
    items: items.map(([i, over]) => ({
      assetRequestLineId: `line-${i}`, packageStatus: 'Package ready', qty: 50, batchNumber: batch, batchOrSerial: batch, trackingKind: 'Batch',
      expiryApplicable: true, expiryDate: '2028-01-31', contentType: products[i].name, courierType: 'NON DOCUMENT', ...over,
    })),
    ...extra,
  });
  const pods = async (q) => (await call('GET', `/in-out/pods?q=${q}`)).body.data;

  test('three products make one POD, one Excel row and one delivery', async () => {
    await stockIn('B1');
    const req = await request();
    const res = await pack(req, 'B1', [[0], [1], [2]], { awbNumber: 'AWB-ONE' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.length, 3);
    assert.equal(res.body.fulfillment.allProductLinesFulfilled, true);
    assert.deepEqual(await onHand('B1'), [50, 50, 50]);

    const list = await pods('AWB-ONE');
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].packageItems.map((i) => [i.productName, i.qty]), products.map((p) => [p.name, 50]));
    assert.equal(list[0].dispatchStatus, 'POD Booked');
    assert.equal(list[0].applicableWeight, '2');
    assert.equal((await pods('swab')).length, 1, 'any product in it finds the package');

    const file = await fetch(`${base}/in-out/pods/export?ids=${list[0]._id}`, { headers: { authorization: `Bearer ${token}` } });
    const book = XLSX.read(Buffer.from(await file.arrayBuffer()));
    const rows = XLSX.utils.sheet_to_json(book.Sheets.PODs);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]['Content Type'], 'Safety Lancets, Alcohol Swab, RBS Strip');

    assert.equal((await call('PATCH', `/in-out/${list[0]._id}/delivery`, { outcome: 'Delivered' })).status, 200);
    const entries = await LogisticsInOutEntry.find({ assetRequestId: req._id });
    assert.deepEqual(entries.map((e) => e.dispatchStatus), ['Delivered', 'Delivered', 'Delivered']);
    assert.equal((await call('PATCH', `/in-out/${list[0]._id}/delivery`, { outcome: 'RTO' })).status, 409);
    assert.equal((await pack(req, 'B1', [[0]], { awbNumber: 'X' })).status, 409, 'not twice');
  });

  test('one product short of stock: nothing is saved, and it can be tried again', async () => {
    await stockIn('B2');
    const req = await request();
    const res = await pack(req, 'B2', [[0], [1], [2, { batchNumber: 'NONE', batchOrSerial: 'NONE' }]], { awbNumber: 'AWB-TWO' });
    assert.ok(res.status >= 400);
    assert.deepEqual(await onHand('B2'), [100, 100, 100]);
    assert.equal((await LogisticsInOutEntry.find({ assetRequestId: req._id, isDeleted: false })).length, 0);
    const after = await AssetRequest.findById(req._id);
    assert.deepEqual([after.fulfilledLineIds, after.fulfillmentPendingLineIds], [[], []]);
    assert.equal((await pack(req, 'B2', [[0], [1], [2]], { awbNumber: 'AWB-TWO' })).status, 201);
  });

  test('part quantity, no stock, and the rest of a request already started', async () => {
    await stockIn('B3');
    const req = await request();
    assert.equal((await pack(req, 'B3', [[0]], { awbNumber: 'AWB-3' })).status, 201);
    const rest = await pack(req, 'B3', [[1, { packageStatus: 'Partially ready', qty: 20 }], [2, { packageStatus: 'No stock' }]], { awbNumber: 'awb-3', applicableWeight: '4' });
    assert.equal(rest.status, 201, JSON.stringify(rest.body));
    assert.equal(rest.body.fulfillment.allProductLinesFulfilled, true);
    assert.deepEqual(await onHand('B3'), [50, 80, 100]);
    const lines = (await AssetRequest.findById(req._id)).logisticsProducts;
    assert.deepEqual(lines.map((l) => l.packageStatus), ['Package ready', 'Partially ready', 'No stock']);
    const list = await pods('AWB-3');
    assert.equal(list.length, 1, 'the same AWB on the same request is one POD');
    assert.equal(list[0].applicableWeight, '4');
  });

  test('no AWB while preparing: one POD waits for it, and Issue in Request One fills it in', async () => {
    await stockIn('B5');
    const req = await request({ requestNumber: 'G-WAIT', transportMode: 'Courier' });
    const other = await request();
    assert.equal((await pack(req, 'B5', [[0]])).status, 201);
    assert.equal((await pack(req, 'B5', [[1], [2]])).status, 201);
    assert.equal((await pack(other, 'B5', [[0]], { recipientName: 'Someone Else' })).status, 201);
    const mine = async () => (await pods('')).filter((p) => String(p.assetRequestId) === String(req._id));
    let list = await mine();
    assert.equal(list.length, 1, 'both parts wait as one POD');
    assert.deepEqual([list[0].awbNumber || '', list[0].dispatchStatus, list[0].packageItems.length], ['', 'POD Booked', 3]);

    const issue = (body) => fetch(`${base.replace('/logistics', '')}/asset-requests/${req._id}/process`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await issue({ issueNote: 'Sent', transportMode: 'Courier' })).status, 400, 'Issue still needs the AWB');
    const done = await issue({ issueNote: 'Sent', transportMode: 'Courier', awbNumber: 'AWB-5' });
    assert.equal(done.status, 200, await done.clone().text());
    list = await mine();
    assert.deepEqual([list.length, list[0].awbNumber, list[0].packageItems.length], [1, 'AWB-5', 3]);
    assert.equal((await pods('AWB-5')).length, 1, 'another request is not touched');

    const [waiting] = await LogisticsInOutEntry.find({ assetRequestId: other._id });
    assert.equal((await call('PATCH', `/in-out/${waiting._id}/delivery`, { outcome: 'Delivered' })).status, 409, 'Issue comes first');
    await AssetRequest.findOneAndUpdate({ _id: other._id }, { $set: { status: 'COMPLETED' } });
    assert.equal((await call('PATCH', `/in-out/${waiting._id}/delivery`, { outcome: 'Delivered' })).status, 200, 'an older one closed without AWB is not stuck');
    assert.ok((await pods('')).some((p) => String(p._id) === String(waiting._id)), 'a delivered POD stays listed without an AWB');
  });

  test('hand delivery books no POD, and a line cannot be packed twice', async () => {
    await stockIn('B4');
    const req = await request();
    assert.equal((await pack(req, 'B4', [[0], [0]], { awbNumber: 'A' })).status, 400);
    const res = await pack(req, 'B4', [[0], [1], [2]], { deliveryMode: 'Hand Delivery' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(res.body.data.map((r) => r.dispatchStatus), ['Packed', 'Packed', 'Packed']);
    const single = await request();
    const old = await call('POST', '/in-out', {
      entryType: 'Outward', assetRequestId: single._id, assetRequestLineId: 'line-0', packageStatus: 'Package ready', qty: 50, warehouseId: warehouse._id,
      batchNumber: 'B4', batchOrSerial: 'B4', trackingKind: 'Batch', expiryApplicable: true, expiryDate: '2028-01-31', deliveryMode: 'Hand Delivery',
      transactionDate: '2026-12-29', recipientName: 'Rajit', remark: 'x',
    });
    assert.equal(old.status, 201, JSON.stringify(old.body));
    assert.equal(old.body.fulfillment.fulfilledCount, 1);
  });
}
