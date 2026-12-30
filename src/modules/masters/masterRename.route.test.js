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
import { clearPersistenceCache, configurePersistence, hydratePersistence, queryCollection } from '../../store/persistence.js';
import { User } from '../users/user.model.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { ClientOneAccess } from '../clientOne/clientOne.model.js';
import { Contact } from '../contacts/contact.model.js';
import { Asset } from '../assets/asset.model.js';
import { Agreement } from '../agreements/agreement.model.js';
import { FinanceCommercialDocument, FinanceInvoice } from '../finance/finance.model.js';
import { LogisticsInOutEntry, LogisticsProduct, LogisticsSupplier } from '../logistics/logistics.model.js';
import { AuditLog } from '../audit/audit.model.js';
import { buildCampDuplicateKey } from '../campOps/campDuplicate.js';
import { looksSame } from '../campOps/campRemap.js';
import campOpsRoutes from '../campOps/campOps.routes.js';
import contactRoutes from '../contacts/contact.routes.js';
import logisticsRoutes from '../logistics/logistics.routes.js';
import { MasterRenameJob, resumePendingRenameJobs, startRenameJob } from './masterRename.js';

let tempDir = '';
let server = null;
let base = '';
let token = '';

async function call(method, route, body) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'master-rename-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  const user = await User.create({
    email: 'admin@tylo.local', username: 'admin@tylo.local', fullName: 'Admin', passwordHash: 'x',
    isActive: true, tokenVersion: 0, roleIds: [], systemRole: 'Super Admin', grantedPermissions: ['*'],
  });
  token = jwt.sign({ sub: String(user._id), email: user.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  const app = express();
  app.use(express.json());
  app.use('/camp-ops', campOpsRoutes);
  app.use('/contacts', contactRoutes);
  app.use('/logistics', logisticsRoutes);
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

const unique = (rows, field) => [...new Set(rows.map((r) => r[field]))];

async function setUp(name, code, { programName = 'CARDIO CARE', camps = 5 } = {}) {
  const { status, body } = await call('POST', '/camp-ops/client-masters', {
    clientName: name, clientCode: code, programName, campName: 'ECG Screening', campType: 'HCW + Device',
    campDuration: '4:00', healthcareWorker: ['Nurse'], requestTimeline: 'Minimum 18 working hours', executedCampUnit: 5000,
  });
  assert.equal(status, 201, JSON.stringify(body));
  const master = body.data;
  for (let i = 0; i < camps; i += 1) {
    await CampOpsCamp.create({
      campId: `${code}-${i}`, campDate: '2026-12-20', startTime: `1${i}:00`, clientId: master.clientId, clientName: name,
      campaignType: programName, campaignName: 'ECG Screening', doctorName: `Rao ${i}`, status: 'approved', isDeleted: false,
    });
  }
  return master;
}

const campsOf = async (code) => (await call('GET', '/camp-ops/camps?limit=100')).body.data.filter((c) => c.campId.startsWith(`${code}-`));
const storedCamps = async (code) => (await CampOpsCamp.find({})).filter((c) => c.campId.startsWith(`${code}-`));

test('case-only client rename reaches every linked record, shows the count, and leaves issued documents alone', async () => {
  const master = await setUp('PARLE CO', 'PCO');
  await ClientOneAccess.create({ clientMasterId: master._id, clientId: master.clientId, clientName: 'PARLE CO', programName: 'CARDIO CARE', campName: 'ECG Screening', accessId: 'A1' });
  const invoice = await FinanceCommercialDocument.create({ clientId: master.clientId, recipientName: 'PARLE CO', status: 'Issued', documentType: 'tax_invoice' });

  const { status, body } = await call('PUT', `/camp-ops/client-masters/${master._id}`, { clientId: master.clientId, clientName: 'Parle Co', clientCode: 'PCO' });
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(body.data.renamePropagation.total >= 6, JSON.stringify(body.data.renamePropagation));
  assert.match(body.data.renamePropagation.message, /Camps 5/);

  assert.deepEqual(unique(await storedCamps('PCO'), 'clientName'), ['Parle Co']);
  assert.deepEqual(unique(await campsOf('PCO'), 'clientName'), ['Parle Co']);
  assert.equal((await ClientOneAccess.findOne({ accessId: 'A1' })).clientName, 'Parle Co');
  assert.equal((await FinanceCommercialDocument.findById(invoice._id)).recipientName, 'PARLE CO', 'issued invoice keeps its name');

  const { data: jobs } = await queryCollection('master_rename_jobs', { filter: { masterId: master.clientId } });
  assert.equal(jobs.at(-1).status, 'done');
  const { data: audits } = await queryCollection('audit_logs', { filter: { action: 'MASTER_RENAME.CLIENT', entityId: master.clientId } });
  assert.equal(audits.at(-1).after.counts.camps, 5);
});

test('spelling correction reaches old camps that hold only the name, and links them', async () => {
  const master = await setUp('OLDNAME CO', 'ONC');
  for (const camp of await storedCamps('ONC')) {
    camp.clientId = null;
    await camp.save({ clearKeys: ['clientId'] });
  }
  await call('PUT', `/camp-ops/clients/${master.clientId}`, { name: 'Oldname Company', code: 'ONC' });
  const rows = await storedCamps('ONC');
  assert.deepEqual(unique(rows, 'clientName'), ['Oldname Company']);
  assert.deepEqual(unique(rows, 'clientId'), [master.clientId]);
});

test('division and method corrections reach camps and Client One, keeping camps priced', async () => {
  const master = await setUp('DIV CO', 'DVC');
  await ClientOneAccess.create({ clientMasterId: master._id, clientId: master.clientId, clientName: 'DIV CO', programName: 'CARDIO CARE', campName: 'ECG Screening', accessId: 'A2' });
  const { status, body } = await call('PUT', `/camp-ops/client-masters/${master._id}`, { clientId: master.clientId, programName: 'Cardiac Care', campName: 'ECG screening test' });
  assert.equal(status, 200, JSON.stringify(body));
  const rows = await storedCamps('DVC');
  assert.deepEqual(unique(rows, 'campaignType'), ['Cardiac Care']);
  assert.deepEqual(unique(rows, 'campaignName'), ['ECG screening test']);
  assert.ok(rows.every((c) => c.duplicateKey.includes('cardiac care')));
  const access = await ClientOneAccess.findOne({ accessId: 'A2' });
  assert.equal(access.programName, 'Cardiac Care');
  const view = (await call('GET', `/camp-ops/camps/${rows[0]._id}`)).body.data;
  assert.equal(view.campaignType, 'Cardiac Care');
});

test('a division correction leaves camps of another programme with the same division alone', async () => {
  const master = await setUp('SPLIT CO', 'SPC');
  const other = await call('POST', '/camp-ops/client-masters', {
    clientId: master.clientId, clientName: 'SPLIT CO', programName: 'CARDIO CARE', campName: 'BMD', campType: 'HCW + Device',
    campDuration: '4:00', healthcareWorker: ['Nurse'], requestTimeline: 'Minimum 18 working hours',
  });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  await CampOpsCamp.create({ campId: 'SPC-B', campDate: '2026-12-21', startTime: '10:00', clientId: master.clientId, clientName: 'SPLIT CO', campaignType: 'CARDIO CARE', campaignName: 'BMD', doctorName: 'Iyer', isDeleted: false });
  await call('PUT', `/camp-ops/client-masters/${master._id}`, { clientId: master.clientId, programName: 'Cardio Plus' });
  const rows = await storedCamps('SPC');
  assert.equal(rows.find((c) => c.campId === 'SPC-B').campaignType, 'CARDIO CARE');
  assert.deepEqual(unique(rows.filter((c) => c.campId !== 'SPC-B'), 'campaignType'), ['Cardio Plus']);
});

test('a correction that stopped part-way is finished on restart and by saving again', async () => {
  const master = await setUp('HALF CO', 'HLF');
  const client = await CampOpsClient.findById(master.clientId);
  const job = await startRenameJob('client', client._id, { id: String(client._id), from: 'HALF CO', to: 'Half Co' });
  client.name = 'Half Co'; // saved, then the server stopped before the camps
  await client.save();
  assert.deepEqual(unique(await storedCamps('HLF'), 'clientName'), ['HALF CO']);
  await resumePendingRenameJobs();
  assert.deepEqual(unique(await storedCamps('HLF'), 'clientName'), ['Half Co']);
  assert.equal((await MasterRenameJob.findById(job._id)).status, 'done');

  const again = await setUp('AGAIN CO', 'AGN');
  const c2 = await CampOpsClient.findById(again.clientId);
  c2.name = 'Again Co';
  await c2.save();
  await call('PUT', `/camp-ops/clients/${again.clientId}`, { name: 'Again Co', code: 'AGN' });
  assert.deepEqual(unique(await storedCamps('AGN'), 'clientName'), ['Again Co']);
});

test('a second client that differs only in capitals is refused, and a programme with camps cannot move', async () => {
  const master = await setUp('TWIN CO', 'TWC');
  const twin = await call('POST', '/camp-ops/clients', { name: 'Twin  co', code: 'TWX' });
  assert.equal(twin.status, 409);
  const other = await call('POST', '/camp-ops/clients', { name: 'Elsewhere Co', code: 'ELS' });
  assert.equal(other.status, 201);
  const moved = await call('PUT', `/camp-ops/client-masters/${master._id}`, { clientId: other.body.data._id, clientName: 'Elsewhere Co', clientCode: 'ELS' });
  assert.equal(moved.status, 409);
  assert.equal(moved.body.error.code, 'PROGRAM_HAS_CAMPS');
  assert.equal((await CampOpsClientMaster.findById(master._id)).clientId, master.clientId);
});

test('Fix old records previews, then fixes name-only camps and joins a second copy of the client', async () => {
  const master = await setUp('Acme Labs', 'ACM');
  // Left behind earlier: name-only camps in other capitals, and a second copy holding camps.
  await CampOpsCamp.create({ campId: 'ACM-N1', campDate: '2026-12-22', startTime: '09:00', clientName: 'ACME LABS', campaignType: 'CARDIO CARE', campaignName: 'ECG Screening', doctorName: 'Bose', isDeleted: false });
  const copy = await CampOpsClient.create({ name: 'ACME LABS', code: 'ACX', isDeleted: false, isActive: true });
  await CampOpsCamp.create({ campId: 'ACM-C1', campDate: '2026-12-23', startTime: '09:00', clientId: copy._id, clientName: 'ACME LABS', campaignType: 'Cardio care', campaignName: 'ECG Screening', doctorName: 'Sen', isDeleted: false });
  const agreement = await Agreement.create({ partyName: 'ACME LABS', clientId: copy._id, status: 'COMPLETED' });

  const preview = await call('GET', `/camp-ops/clients/${master.clientId}/fix-old-records`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const p = preview.body.data;
  assert.equal(p.dryRun, true);
  assert.equal(p.copies.length, 1);
  assert.equal(p.copies[0].moves.find((m) => m.label === 'Camps').count, 1);
  assert.deepEqual(p.copies[0].conflicts, []);
  assert.equal((await CampOpsCamp.findOne({ campId: 'ACM-N1' })).clientName, 'ACME LABS', 'preview changes nothing');

  const applied = await call('POST', `/camp-ops/clients/${master.clientId}/fix-old-records`, { joinClientIds: [String(copy._id)] });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  const n1 = await CampOpsCamp.findOne({ campId: 'ACM-N1' });
  const c1 = await CampOpsCamp.findOne({ campId: 'ACM-C1' });
  assert.equal(n1.clientName, 'Acme Labs');
  assert.equal(n1.clientId, master.clientId);
  assert.equal(c1.clientId, master.clientId);
  assert.equal(c1.clientName, 'Acme Labs');
  assert.equal(c1.campaignType, 'CARDIO CARE');
  assert.equal((await CampOpsClient.findOne({ _id: copy._id })).isDeleted, true);
  assert.equal((await Agreement.findById(agreement._id)).clientId, String(copy._id), 'signed agreement stays as issued');

  const after = (await call('GET', `/camp-ops/clients/${master.clientId}/fix-old-records`)).body.data;
  assert.equal(after.total, 0);
});

test('camps with misspelled or swapped names are connected to the corrected programme', async () => {
  const master = await setUp('Zenith Co', 'ZTH', { programName: 'Cardio Care', camps: 1 });
  await call('POST', '/camp-ops/client-masters', {
    clientId: master.clientId, clientName: 'Zenith Co', clientCode: 'ZTH', programName: 'Nutrition', campName: 'ECG Screening', campType: 'HCW + Device',
    campDuration: '4:00', healthcareWorker: ['Nurse'], requestTimeline: 'Minimum 18 working hours', executedCampUnit: 5000,
  });
  const camp = (campId, day, names) => CampOpsCamp.create({ campId, campDate: `2026-12-${day}`, startTime: '09:00', doctorName: 'Rao', isDeleted: false, clientInvoiceAmount: 5000, ...names });
  const own = { clientId: master.clientId, clientName: 'Zenith Co' };
  await camp('PRL-S1', 10, { ...own, campaignType: 'Cadrio Care', campaignName: 'ECG Screening' });
  await camp('PRL-S2', 11, { ...own, campaignType: 'cadrio care', campaignName: 'ECG Screening' });
  await camp('PRL-O1', 12, { clientName: 'Cardio Care', campaignType: 'ECG Screening', campaignName: 'Zentih Co' });
  await camp('PRL-X1', 13, { ...own, campaignType: 'Wellness', campaignName: 'ECG Screening' });
  await camp('ZZZ-1', 14, { clientName: 'Someone Else', campaignType: 'Cardio Care', campaignName: 'ECG Screening' });
  // The same camp typed twice: connecting the second would make a duplicate.
  await camp('PRL-D1', 15, { ...own, campaignType: 'Cardio Care', campaignName: 'ECG Screening', duplicateKey: buildCampDuplicateKey({ ...own, doctorName: 'Rao', campaignType: 'Cardio Care', campaignName: 'ECG Screening', campDate: '2026-12-15', startTime: '09:00' }) });
  await camp('PRL-D2', 15, { ...own, campaignType: 'Cardio Caer', campaignName: 'ECG Screening' });

  const route = `/camp-ops/clients/${master.clientId}/fix-old-records`;
  const { groups, programs } = (await call('GET', route)).body.data.unmapped;
  assert.equal(programs.length, 2);
  const group = (campId) => groups.find((g) => g.campIds.includes(campId));
  assert.deepEqual(group('PRL-S1').suggestion, { programId: String(master._id), reason: 'spelling' });
  assert.equal(group('PRL-S1').count, 2);
  assert.deepEqual(group('PRL-O1').suggestion, { programId: String(master._id), reason: 'order' });
  assert.equal(group('PRL-X1').suggestion, null, 'an unknown division is left for a person');
  assert.equal(group('ZZZ-1'), undefined, 'another company is never offered');
  assert.equal(group('PRL-D1'), undefined);
  assert.equal((await CampOpsCamp.findOne({ campId: 'PRL-S1' })).campaignType, 'Cadrio Care', 'preview changes nothing');

  const stale = await call('POST', route, { mappings: [{ key: 'gone', programId: String(master._id) }] });
  assert.equal(stale.status, 409);

  const mappings = ['PRL-S1', 'PRL-O1', 'PRL-D2'].map((id) => ({ key: group(id).key, programId: String(master._id) }));
  const done = (await call('POST', route, { mappings })).body.data;
  assert.equal(done.remapped, 3);
  assert.deepEqual(done.remapFailed.map((f) => f.campId), ['PRL-D2']);
  for (const campId of ['PRL-S1', 'PRL-S2', 'PRL-O1']) {
    const saved = await CampOpsCamp.findOne({ campId });
    assert.deepEqual([saved.clientId, saved.clientName, saved.campaignType, saved.campaignName, saved.clientInvoiceAmount], [master.clientId, 'Zenith Co', 'Cardio Care', 'ECG Screening', 5000]);
  }
  assert.equal((await CampOpsCamp.findOne({ campId: 'PRL-X1' })).campaignType, 'Wellness');

  // Corrected before renames reached camps: the old name is known only from the Activity Log.
  await AuditLog.create({ action: 'camp_ops.client_master_update', entityId: String(master._id), before: { programName: 'Wellness', campName: 'ECG Screening' } });
  const again = (await call('GET', route)).body.data.unmapped.groups.find((g) => g.campIds.includes('PRL-X1'));
  assert.deepEqual(again.suggestion, { programId: String(master._id), reason: 'former' });
});

test('names count as the same only for real slips', () => {
  for (const [a, b] of [['Parle Co', 'Parel Co'], ['Parle Co.', 'PARLE CO'], ['Care Cardio', 'Cardio Care']]) assert.ok(looksSame(a, b), `${a} = ${b}`);
  for (const [a, b] of [['ECG', 'EEG'], ['Phase 1 Care', 'Phase 2 Care'], ['Sun Pharma', 'Zen Pharmacy']]) assert.ok(!looksSame(a, b), `${a} ≠ ${b}`);
});

test('contact rename asks first, then updates assigned camps and custodian copies', async () => {
  const contact = await Contact.create({ name: 'Ravi Kumr', contactCategory: 'Healthcare Worker', resourceType: 'Individual', profession: 'Nurse', contact: '9876500001', isDeleted: false });
  const id = String(contact._id);
  await CampOpsCamp.create({ campId: 'HCW-1', campDate: '2026-12-20', startTime: '09:00', clientName: 'X', hcwContactId: id, hcwName: 'Ravi Kumr', doctorName: 'A', isDeleted: false });
  await CampOpsCamp.create({ campId: 'HCW-2', campDate: '2026-12-20', startTime: '10:00', clientName: 'X', hcwContactId: id, hcwName: 'Ravi Kumr', doctorName: 'B', financeProcessedAt: '2026-12-21T00:00:00.000Z', isDeleted: false });
  const asset = await Asset.create({ contactId: id, custodianName: 'Ravi Kumr', isDeleted: false });

  const ask = await call('PATCH', `/contacts/${id}`, { name: 'Ravi Kumar' });
  assert.equal(ask.status, 409, JSON.stringify(ask.body));
  assert.equal(ask.body.error.code, 'LINKED_RECORDS_CONFIRM');
  assert.equal(ask.body.error.details.linkedRecords.total, 2);
  assert.equal((await Contact.findById(id)).name, 'Ravi Kumr', 'nothing saved before the choice');

  const done = await call('PATCH', `/contacts/${id}`, { name: 'Ravi Kumar', updateLinkedRecords: true });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.meta.renamePropagation.total, 2);
  assert.equal((await CampOpsCamp.findOne({ campId: 'HCW-1' })).hcwName, 'Ravi Kumar');
  assert.equal((await CampOpsCamp.findOne({ campId: 'HCW-2' })).hcwName, 'Ravi Kumr', 'camp already with finance keeps its name');
  assert.equal((await Asset.findById(asset._id)).custodianName, 'Ravi Kumar');
});

test('product and vendor corrections reach transactions and draft bills only', async () => {
  const product = await LogisticsProduct.create({ name: 'Bmd Scaner', code: 'P1', isDeleted: false, isActive: true });
  const txn = await LogisticsInOutEntry.create({ productId: String(product._id), productName: 'Bmd Scaner', isDeleted: false });
  const res = await call('PATCH', `/logistics/products/${product._id}`, { name: 'BMD Scanner' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await LogisticsInOutEntry.findById(txn._id)).productName, 'BMD Scanner');

  const vendor = await LogisticsSupplier.create({ name: 'Acme Traders', code: 'V1', partyType: 'Vendor', supplyCategory: 'Medical Devices', isDeleted: false, isActive: true });
  const draft = await FinanceInvoice.create({ vendorMasterId: String(vendor._id), vendorName: 'Acme Traders', status: 'draft', isDeleted: false });
  const paid = await FinanceInvoice.create({ vendorMasterId: String(vendor._id), vendorName: 'Acme Traders', status: 'paid', isDeleted: false });
  const v = await call('PATCH', `/logistics/vendors/${vendor._id}`, { name: 'Acme Traders Pvt Ltd' });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal((await FinanceInvoice.findById(draft._id)).vendorName, 'Acme Traders Pvt Ltd');
  assert.equal((await FinanceInvoice.findById(paid._id)).vendorName, 'Acme Traders', 'paid bill keeps its name');
});
