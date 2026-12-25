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
import { DeviceMaster } from '../devices/device.model.js';
import { AssetRequest } from '../assetRequests/assetRequest.model.js';
import assetRequestRoutes from '../assetRequests/assetRequest.routes.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { DeviceBookingReservation } from '../deviceBooking/deviceBooking.model.js';
import { assertHeldDevicesNotInRepair } from '../deviceBooking/deviceBooking.allocate.js';
import { assertAssetBookableForClient } from '../deviceBooking/deviceBooking.eligibility.js';
import { assertAssetEligibleForAutoAllocation } from '../deviceSchedule/allocationEligibility.js';
import { Agreement, AgreementAsset, AgreementDocument } from '../agreements/agreement.model.js';
import { Asset } from './asset.model.js';
import { lockAssetsForSignedAgreement } from './assetContactSync.js';
import { AssetEvent } from './assetEvent.model.js';
import { indiaDay } from './assetRepair.js';
import assetRoutes from './asset.routes.js';

let tempDir = '';
let server = null;
let base = '';
let token = '';
let serial = 0;

const day = (offset) => indiaDay(new Date(Date.now() + offset * 24 * 60 * 60 * 1000));

async function call(method, url, body) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

async function ok(method, url, body) {
  const res = await call(method, url, body);
  assert.ok(res.status < 300, `${method} ${url}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
}

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-repair-'));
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
  app.use('/asset-requests', assetRequestRoutes);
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

async function machine(extra = {}) {
  serial += 1;
  const agreementStatus = extra.agreementStatus || 'Not Initiated';
  const master = await DeviceMaster.create({ name: 'BP Monitor', serialNumber: `RP-${serial}`, agreementStatus });
  return Asset.create({
    deviceMasterId: master._id, deviceNameSnapshot: 'BP Monitor', serialNumber: `RP-${serial}`,
    custody: 'Tylo Office', operationalHqId: 'hq-1', agreementStatus, ...extra,
  });
}

async function signedMachine() {
  const asset = await machine({ agreementStatus: 'Agreement Signed' });
  const agreement = await Agreement.create({ agreementNumber: `AG-${serial}`, status: 'COMPLETED' });
  await AgreementAsset.create({ agreementId: agreement._id, assetId: asset._id, isActive: true });
  await AgreementDocument.create({ agreementId: agreement._id, storageKey: 'signed.pdf', isDeleted: false });
  await Asset.updateOne({ _id: asset._id }, { $set: { activeAgreementId: agreement._id } });
  return { asset, agreement };
}

const reload = (asset) => Asset.findById(asset._id);

async function assertBookable(asset, expected) {
  const now = await reload(asset);
  const client = assertAssetBookableForClient({ asset: now, clientId: 'client-1' });
  const auto = await assertAssetEligibleForAutoAllocation({ asset: now, bookingHqId: 'hq-1' });
  assert.equal(client.eligible, expected, `client booking: ${client.reasons}`);
  assert.equal(auto.eligible, expected, `auto allocation: ${auto.reasons}`);
}

const raise = (asset, extra = {}) => call('POST', '/asset-requests', {
  requestType: 'REPAIR', assetId: asset._id, issueCategory: 'Hardware', reason: 'Cuff leaks', expectedDate: day(7), ...extra,
});

for (const [name, date] of [['no date', undefined], ['a past date', day(-1)], ['a date that does not exist', '2099-02-31']]) {
  test(`both screens refuse a repair with ${name}`, async () => {
    const asset = await machine();
    const patched = await call('PATCH', `/assets/${asset._id}`, { agreementStatus: 'Under Repairs', repairExpectedReturn: date });
    assert.equal(patched.status, 400);
    const raised = await raise(asset, { expectedDate: date });
    assert.equal(raised.status, 400);
    const after = await reload(asset);
    assert.equal(after.agreementStatus, 'Not Initiated');
    await assertBookable(asset, true);
  });
}

test('Asset One: under repair is hidden from booking until the status is changed back', async () => {
  const asset = await machine();
  await ok('PATCH', `/assets/${asset._id}`, { agreementStatus: 'Under Repairs', repairExpectedReturn: day(5) });
  const out = await reload(asset);
  assert.equal(out.repairExpectedReturn, day(5));
  assert.equal(out.repairFromAgreementStatus, 'Not Initiated');
  await assertBookable(asset, false);

  await ok('PATCH', `/assets/${asset._id}`, { agreementStatus: 'Under Repairs', repairExpectedReturn: day(9) });
  assert.equal((await reload(asset)).repairExpectedReturn, day(9));
  assert.equal((await reload(asset)).repairFromAgreementStatus, 'Not Initiated');

  await ok('PATCH', `/assets/${asset._id}`, { agreementStatus: 'Not Initiated' });
  const back = await reload(asset);
  assert.equal(back.repairExpectedReturn || '', '');
  assert.equal(back.repairFromAgreementStatus || '', '');
  await assertBookable(asset, true);
});

test('the machine stays hidden after its return date passes, and other edits still save', async () => {
  const asset = await machine({ agreementStatus: 'Under Repairs', repairExpectedReturn: day(-3) });
  await assertBookable(asset, false);
  await ok('PATCH', `/assets/${asset._id}`, {
    agreementStatus: 'Under Repairs', repairExpectedReturn: day(-3), custody: 'Client / Rented',
  });
  assert.equal((await reload(asset)).custody, 'Client / Rented');
  await assertBookable(asset, false);
});

test('Request One: hidden when raised, still hidden after Assign, earlier status back when repaired', async () => {
  const { asset } = await signedMachine();
  const raised = await raise(asset);
  assert.equal(raised.status, 201, JSON.stringify(raised.body));
  const id = raised.body.data._id;
  const out = await reload(asset);
  assert.equal(out.agreementStatus, 'Under Repairs');
  assert.equal(out.repairExpectedReturn, day(7));
  assert.equal((await DeviceMaster.findById(asset.deviceMasterId)).agreementStatus, 'Under Repairs');
  await assertBookable(asset, false);

  await ok('POST', `/asset-requests/${id}/approve`);
  await assertBookable(asset, false);

  const assigned = await ok('POST', `/asset-requests/${id}/process`, { assigneeName: 'Ravi', assigneeContact: '9876500011' });
  assert.equal(assigned.status, 'APPROVED');
  assert.equal(assigned.assigneeName, 'Ravi');
  await assertBookable(asset, false);

  const done = await ok('POST', `/asset-requests/${id}/complete`);
  assert.equal(done.status, 'COMPLETED');
  const back = await reload(asset);
  assert.equal(back.agreementStatus, 'Agreement Signed');
  assert.equal(back.status, 'Available');
  assert.equal(back.repairRequestId, null);
  assert.equal((await DeviceMaster.findById(asset.deviceMasterId)).agreementStatus, 'Agreement Signed');
  await assertBookable(asset, true);
  const events = await AssetEvent.find({ assetId: asset._id });
  assert.ok(events.some((e) => e.toStatus === 'Under Repairs'));
  assert.ok(events.some((e) => e.fromStatus === 'Under Repairs' && e.toStatus === 'Agreement Signed'));
});

for (const [name, approve, close] of [
  ['refused', false, (id) => ok('POST', `/asset-requests/${id}/reject`, { reason: 'Works fine' })],
  ['cancelled', false, (id) => ok('POST', `/asset-requests/${id}/cancel`, { reason: 'Works fine' })],
  ['cancelled after approval', true, (id) => ok('POST', `/asset-requests/${id}/cancel`, { reason: 'Works fine' })],
  ['deleted', false, (id) => ok('POST', `/asset-requests/${id}/delete`, { deletionReason: 'Raised by mistake' })],
]) {
  test(`a repair request that is ${name} gives the machine back`, async () => {
    const asset = await machine();
    const id = (await raise(asset)).body.data._id;
    if (approve) await ok('POST', `/asset-requests/${id}/approve`);
    await assertBookable(asset, false);
    await close(id);
    assert.equal((await reload(asset)).agreementStatus, 'Not Initiated');
    await assertBookable(asset, true);
  });
}

test('a delete that is refused for having no remark leaves the repair in place', async () => {
  const asset = await machine();
  const id = (await raise(asset)).body.data._id;
  await ok('POST', `/asset-requests/${id}/approve`);
  assert.equal((await call('POST', `/asset-requests/${id}/delete`)).status, 400);
  const after = await reload(asset);
  assert.equal(after.status, 'Repair');
  assert.equal(after.agreementStatus, 'Under Repairs');
});

test('refusing a request leaves a repair that Asset One had already started', async () => {
  const asset = await machine();
  await ok('PATCH', `/assets/${asset._id}`, { agreementStatus: 'Under Repairs', repairExpectedReturn: day(5) });
  const id = (await raise(asset)).body.data._id;
  await ok('POST', `/asset-requests/${id}/reject`, { reason: 'Duplicate' });
  assert.equal((await reload(asset)).agreementStatus, 'Under Repairs');
  await assertBookable(asset, false);
});

test('one open repair request per machine, and Asset One cannot end it early', async () => {
  const asset = await machine();
  const id = (await raise(asset)).body.data._id;
  assert.equal((await raise(asset)).status, 400);
  const early = await call('PATCH', `/assets/${asset._id}`, { agreementStatus: 'Not Initiated' });
  assert.equal(early.status, 409);
  await assertBookable(asset, false);
  await ok('PATCH', `/assets/${asset._id}`, { agreementStatus: 'Under Repairs', repairExpectedReturn: day(12) });
  assert.equal((await AssetRequest.findById(id)).expectedDate, day(12));
});

test('signing an agreement during a repair does not make the machine bookable', async () => {
  const { asset, agreement } = await signedMachine();
  await Asset.updateOne({ _id: asset._id }, { $set: { agreementStatus: 'Not Initiated' } });
  const id = (await raise(asset)).body.data._id;
  await lockAssetsForSignedAgreement(agreement);
  assert.equal((await reload(asset)).agreementStatus, 'Under Repairs');
  await assertBookable(asset, false);
  await ok('POST', `/asset-requests/${id}/approve`);
  await ok('POST', `/asset-requests/${id}/complete`);
  assert.equal((await reload(asset)).agreementStatus, 'Agreement Signed');
});

test('bookings before the return date are listed and never cancelled', async () => {
  const asset = await machine();
  const camp = await CampOpsCamp.create({ campId: 'CAMP-1', clientName: 'Demo Pharma', city: 'Pune' });
  const book = (offset, extra = {}) => DeviceBookingReservation.create({
    assetId: asset._id, campDate: day(offset), startTime: '10:00', endTime: '12:00', status: 'confirmed', ...extra,
  });
  const inside = await book(3, { campId: camp._id });
  await book(20);
  await book(-2);
  await book(4, { status: 'cancelled' });
  await raise(asset);
  const list = await ok('GET', `/assets/${asset._id}/repair-bookings?returnDate=${day(7)}`);
  assert.deepEqual(list.map((b) => [b.campDate, b.clientName, b.campId]), [[day(3), 'Demo Pharma', 'CAMP-1']]);
  assert.equal((await DeviceBookingReservation.findById(inside._id)).status, 'confirmed');
});

test('a booking still being filled in cannot be confirmed once the machine goes for repair', async () => {
  const asset = await machine();
  await assertHeldDevicesNotInRepair([{ assetId: asset._id }]);
  await raise(asset);
  await assert.rejects(assertHeldDevicesNotInRepair([{ assetId: asset._id }]), { code: 'DEVICE_UNDER_REPAIR' });
});
