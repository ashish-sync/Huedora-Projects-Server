/**
 * Request One, walked as each kind of person: who may raise, see, decide, process and close a
 * request, and who hears about it. Runs the real routes on a temporary data folder.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-roles-'));
process.env.UPLOADS_DIR = path.join(tempDir, 'uploads');
process.env.SMTP_ENABLED = 'false';
fs.mkdirSync(path.join(tempDir, 'uploads', 'asset-requests'), { recursive: true });

// Loaded after the folder is set, so uploads never reach the real one
const { default: express } = await import('express');
const { default: jwt } = await import('jsonwebtoken');
const { env } = await import('../../config/env.js');
const { errorHandler } = await import('../../middleware/error.js');
const { clearPersistenceCache, configurePersistence, hydratePersistence } = await import('../../store/persistence.js');
const { User } = await import('../users/user.model.js');
const { Notification } = await import('../notifications/notification.model.js');
const { CampOpsCamp } = await import('../campOps/campOps.model.js');
const { Contact } = await import('../contacts/contact.model.js');
const { Asset } = await import('../assets/asset.model.js');
const { LogisticsExpenseCategory, LogisticsExpenseSubCategory, LogisticsUom } = await import('../logistics/logistics.model.js');
const { GeoState, GeoDistrict } = await import('../geo/geo.model.js');
const { MASTER_ENTITY_IDS } = await import('../masters/masterCatalog.js');
const { default: JSZip } = await import('jszip');
const { AssetRequest } = await import('./assetRequest.model.js');
const { default: assetRequestRoutes } = await import('./assetRequest.routes.js');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const BASIC = ['asset-requests:read', 'asset-requests:request'];
const LEAD = [...BASIC, 'asset-requests:approve'];

let server;
let base = '';
const people = {};
const tokens = {};
let serial = 0;

async function person(key, fields) {
  const user = await User.create({
    email: `${key}@tylo.local`, username: `${key}@tylo.local`, fullName: key, passwordHash: 'x', isActive: true,
    tokenVersion: 0, roleIds: [], systemRole: 'User', designation: '', grantedPermissions: BASIC, ...fields,
  });
  people[key] = String(user._id);
  tokens[key] = jwt.sign({ sub: people[key], email: user.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '10m' });
}

async function call(who, method, route, body) {
  const form = body instanceof FormData;
  const res = await fetch(`${base}${route}`, {
    method,
    headers: { authorization: `Bearer ${tokens[who]}`, connection: 'close', ...(form ? {} : { 'content-type': 'application/json' }) },
    body: form ? body : body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, body: type.includes('json') ? await res.json() : await res.arrayBuffer() };
}

const other = { requestType: 'OTHER', otherCategory: '', otherSubcategory: '', reason: 'Need this' };
const hiring = {
  requestType: 'HIRING', hiringState: 'Maharashtra', hiringCity: 'Pune', budgetMin: 500, budgetMax: 900, reason: 'Need a nurse',
};

async function raise(who, body = other) {
  const res = await call(who, 'POST', '/asset-requests', body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
}

/** A stored request of any type, where only what happens after raising it matters. */
function stored(who, requestType, fields = {}) {
  serial += 1;
  return AssetRequest.create({
    requestNumber: `T-${serial}`, requestType, status: 'REQUESTED', requestorId: people[who], reason: 'x', hiringProgress: 'OPEN', hiringUpdates: [], ...fields,
  });
}

const act = async (who, id, action, body = {}) => (await call(who, 'POST', `/asset-requests/${id}/${action}`, body)).status;
const reload = (id) => AssetRequest.findOne({ _id: id });
async function told(id, match = /./) {
  const rows = await Notification.find({ entityId: String(id) });
  const names = new Map(Object.entries(people).map(([k, v]) => [v, k]));
  return [...new Set(rows.filter((n) => match.test(n.title)).map((n) => names.get(String(n.userId))))].sort();
}

test.before(async () => {
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  await person('super', { systemRole: 'Super Admin', grantedPermissions: BASIC });
  await person('admin', { systemRole: 'Admin', grantedPermissions: ['*'] });
  await person('opsManager', { systemRole: 'Admin', designation: 'Ops. Manager', grantedPermissions: LEAD });
  await person('teamLeader', { systemRole: 'Admin', designation: 'Team Leader', grantedPermissions: LEAD, reportingManagerId: people.opsManager });
  await person('requester', { designation: 'Camp Coordinator', reportingManagerId: people.teamLeader });
  await person('support', { designation: 'Ops. Support Team', grantedPermissions: LEAD, reportingManagerId: people.opsManager });
  await person('outsider', { reportingManagerId: people.opsManager });
  await person('director', { designation: 'Director' });
  await person('businessHead', { designation: 'Business Head' });
  await person('recruiter', { grantedPermissions: [...BASIC, 'asset-requests:hiring:manage'] });
  await person('office', { grantedPermissions: [...BASIC, 'asset-requests:other:manage'] });
  await person('service', { grantedPermissions: [...BASIC, 'asset-requests:service:manage'] });
  await person('stores', { grantedPermissions: [...BASIC, 'asset-requests:logistics:manage'] });
  await person('trainer', { grantedPermissions: [...BASIC, 'asset-requests:training:manage'] });
  await person('accounts', { grantedPermissions: [...BASIC, 'asset-requests:finance:manage'] });

  const model = await import('./assetRequest.model.js');
  [other.otherCategory] = Object.keys(model.OTHER_REQUEST_OPTIONS);
  [other.otherSubcategory] = model.OTHER_REQUEST_OPTIONS[other.otherCategory];
  Object.assign(hiring, {
    hiringType: model.HIRING_TYPES[0], hcwType: model.HIRING_HCW_TYPES[0], campType: model.HIRING_CAMP_TYPES[0], hiringMethod: model.HIRING_METHODS[0],
  });

  const app = express();
  app.use(express.json());
  app.use('/asset-requests', assetRequestRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server?.closeAllConnections();
  server?.close();
  clearPersistenceCache();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('only a manager above the requester, an Admin or a Super Admin approves or refuses', async () => {
  for (const action of ['approve', 'reject']) {
    const row = await raise('requester');
    for (const who of ['requester', 'outsider', 'support', 'office']) {
      assert.equal(await act(who, row._id, action, { reason: 'no' }), 403, `${who} ${action}`);
    }
    assert.equal(await act('teamLeader', row._id, action, { reason: 'no' }), 200);
    assert.equal(await act('teamLeader', row._id, action, { reason: 'no' }), 400, 'a second decision');
  }
  assert.equal(await act('opsManager', (await raise('requester'))._id, 'approve'), 200, 'their manager’s manager');
  for (const who of ['admin', 'super']) {
    assert.equal(await act(who, (await raise('requester'))._id, 'approve'), 200, `${who} approves someone else's`);
    assert.equal(await act(who, (await raise(who))._id, 'approve'), 200, `${who} approves their own`);
    assert.equal(await act(who, (await raise('requester'))._id, 'reject', { reason: 'no' }), 200, `${who} refuses`);
  }
});

test('each person lists only the requests that concern them', async () => {
  const row = await raise('requester');
  const sees = async (who) => (await call(who, 'GET', '/asset-requests?limit=200')).body.data.some((r) => r._id === row._id);
  for (const who of ['requester', 'teamLeader', 'office', 'admin', 'super']) assert.equal(await sees(who), true, who);
  for (const who of ['outsider', 'support', 'recruiter', 'accounts']) assert.equal(await sees(who), false, who);
  for (const who of ['outsider', 'support', 'recruiter']) assert.equal((await call(who, 'GET', `/asset-requests/${row._id}`)).status, 403, who);
});

test('a Director or Business Head sees every request and may decide on it, but does not process it', async () => {
  for (const who of ['director', 'businessHead']) {
    const [approved, refused] = [await raise('requester'), await raise('outsider')];
    const listed = (await call(who, 'GET', '/asset-requests?limit=200')).body.data.map((r) => r._id);
    for (const row of [approved, refused]) {
      assert.ok(listed.includes(row._id), who);
      assert.equal((await call(who, 'GET', `/asset-requests/${row._id}`)).status, 200, who);
    }
    assert.equal(await act(who, approved._id, 'approve'), 200, who);
    assert.equal(await act(who, refused._id, 'reject', { reason: 'no' }), 200, who);
    assert.equal(await act(who, approved._id, 'process', { processRemark: 'Done' }), 403, who);
  }
});

test('every type goes from raised to done, each step by the right person only', async () => {
  const asset = () => { serial += 1; return Asset.create({ assetTag: `A-${serial}`, name: 'BMD', deviceNameSnapshot: 'BMD', status: 'Purchased', isDeleted: false }); };
  const category = await LogisticsExpenseCategory.create({ code: 'TRA', name: 'Trips', isActive: true, isDeleted: false });
  await LogisticsExpenseSubCategory.create({ categoryId: category._id, name: 'Cab', isActive: true, isDeleted: false });
  const uom = await LogisticsUom.create({ name: 'Piece', isActive: true, isDeleted: false });
  const done = { processRemark: 'Done' };
  const [repairAsset, serviceAsset] = [await asset(), await asset()];
  const journeys = [
    { team: 'service', wrongTeam: 'accounts', body: { requestType: 'REPAIR', assetId: repairAsset._id, issueCategory: 'Hardware', expectedDate: '2099-01-10' }, work: { assigneeName: 'Ravi', assigneeContact: '9876543210', ...done }, then: 'complete' },
    { team: 'service', wrongTeam: 'stores', body: { requestType: 'MAINTENANCE', assetId: serviceAsset._id, maintenanceKind: 'Preventive' }, work: { assigneeName: 'Ravi', assigneeContact: '9876543210', ...done } },
    { team: 'trainer', wrongTeam: 'service', body: { requestType: 'TRAINING', trainingTopic: 'Non Device', trainingName: 'Basics', trainingMode: 'Virtual' }, work: { scheduledAt: '2099-01-10T10:00', scheduleVenue: 'Online', ...done } },
    { team: 'accounts', wrongTeam: 'recruiter', body: { requestType: 'REIMBURSEMENT', amount: 500, expenseCategory: 'Trips', expenseSubCategory: 'Cab', expenseDate: '2026-12-01' }, bill: true, work: { processReference: 'UTR1', processAmount: 500 } },
    { team: 'stores', wrongTeam: 'trainer', body: { requestType: 'LOGISTICS', logisticsKind: 'Fresh Dispatch', transportMode: 'Courier', priority: 'Medium', clientName: 'Acme', divisionTherapy: 'Cardio', hiringMethod: 'Outright', toName: 'Asha', logisticsProducts: [{ productType: 'Consumable', productName: 'Gel', qty: 2, uomId: uom._id }] }, issued: true, work: { transportMode: 'Courier', awbNumber: 'AWB1', issueNote: 'Sent' } },
  ];
  for (const { team, wrongTeam, body, bill, issued, work, then } of journeys) {
    const row = await raise('requester', { reason: 'Needed', ...body });
    const type = body.requestType;
    assert.equal(await act(team, row._id, 'process', work), 400, `${type}: not before approval`);
    if (bill) {
      assert.equal(await act('teamLeader', row._id, 'approve'), 409, 'no bill yet');
      const form = new FormData();
      form.append('bill', new Blob([PNG], { type: 'image/png' }), 'bill.png');
      assert.equal((await call('requester', 'POST', `/asset-requests/${row._id}/bill`, form)).status, 200);
    }
    assert.equal(await act('requester', row._id, 'approve'), 403, type);
    assert.equal(await act(team, row._id, 'approve'), 403, `${type}: the team does not approve`);
    assert.equal(await act('teamLeader', row._id, 'approve'), 200, type);
    for (const who of ['requester', 'teamLeader', wrongTeam]) assert.equal(await act(who, row._id, 'process', work), 403, `${type}: ${who}`);
    if (issued) {
      assert.equal(await act(team, row._id, 'process', work), 409, 'goods not issued yet');
      await AssetRequest.updateOne({ _id: row._id }, { $set: { fulfilledLineIds: row.logisticsProducts.map((p) => p.lineId) } });
    }
    const worked = await call(team, 'POST', `/asset-requests/${row._id}/process`, work);
    assert.equal(worked.status, 200, `${type}: ${JSON.stringify(worked.body)}`);
    if (then) {
      assert.equal((await Asset.findOne({ _id: repairAsset._id })).status, 'Repair');
      assert.equal(await act(team, row._id, then), 200, type);
    }
    assert.equal((await reload(row._id)).status, 'COMPLETED', type);
    if (type === 'TRAINING') assert.equal((await reload(row._id)).scheduledAt, '2099-01-10T04:30:00.000Z', '10:00 in India');
    assert.ok((await told(row._id)).includes('requester'), type);
  }
  for (const { _id } of [repairAsset, serviceAsset]) assert.equal((await Asset.findOne({ _id })).status, 'Purchased', 'the asset is free again');
});

test('each training type needs its training details', async () => {
  const post = async (fields) => (await call('requester', 'POST', '/asset-requests', { requestType: 'TRAINING', reason: 'x', ...fields })).status;
  assert.equal(await post({ trainingTopic: 'Device' }), 400);
  assert.equal(await post({ trainingTopic: 'Non Device' }), 400);
  assert.equal(await post({ trainingTopic: 'Client Product' }), 400);
  assert.equal(await post({ trainingTopic: 'Client Product', trainingName: 'Acme pump' }), 201);
  assert.equal(await post({ trainingTopic: 'FTE Onboarding' }), 400);
  assert.equal(await post({ trainingTopic: 'FTE Onboarding', trainingName: 'Asha Rao' }), 201);
  assert.equal(await post({ trainingTopic: 'Non Device Refresher', trainingName: 'Basics' }), 201, 'an older name');
});

test('a manager opens the files of a request they must decide on', async () => {
  const bill = await stored('support', 'REIMBURSEMENT');
  const form = new FormData();
  form.append('bill', new Blob([PNG], { type: 'image/png' }), 'bill.png');
  assert.equal((await call('support', 'POST', `/asset-requests/${bill._id}/bill`, form)).status, 200);
  assert.equal((await call('opsManager', 'GET', `/asset-requests/${bill._id}/bill`)).status, 200);
  assert.equal((await call('outsider', 'GET', `/asset-requests/${bill._id}/bill`)).status, 403);
});

test('the people told about a new request are the ones who can act on it', async () => {
  const row = await raise('requester');
  assert.deepEqual(await told(row._id), ['teamLeader'], 'only the direct manager');
  const unmanaged = await raise('office');
  assert.ok((await told(unmanaged._id)).includes('admin'), 'an admin where there is no manager');
  const hire = await raise('requester', hiring);
  assert.deepEqual(await told(hire._id), ['admin', 'recruiter', 'super', 'teamLeader'], 'the manager may still refuse it');
});

test('once approved, the team that does the work is told, and only that team', async () => {
  const row = await raise('requester');
  assert.equal(await act('teamLeader', row._id, 'approve'), 200);
  const ready = await told(row._id, /ready/);
  assert.ok(ready.includes('office'), String(ready));
  assert.ok(!ready.includes('accounts') && !ready.includes('recruiter'), String(ready));
  assert.ok((await told(row._id, /approved/)).includes('requester'));
});

test('the requester hears when someone else cancels or closes the request', async () => {
  const row = await raise('requester');
  assert.equal(await act('office', row._id, 'cancel', { reason: 'Duplicate' }), 200);
  assert.ok((await told(row._id, /cancelled/)).includes('requester'));

  const own = await raise('requester');
  assert.equal(await act('requester', own._id, 'cancel', { reason: 'Not needed' }), 200);
  assert.ok(!(await told(own._id, /cancelled/)).includes('requester'));

  const repair = await stored('requester', 'REPAIR', { status: 'APPROVED' });
  assert.equal(await act('admin', repair._id, 'process', { assigneeName: 'Ravi', assigneeContact: '9876543210', processRemark: 'Sent' }), 200);
  assert.ok((await told(repair._id, /Assign/)).includes('requester'));
  assert.equal(await act('admin', repair._id, 'complete'), 200);
  assert.ok((await told(repair._id, /repaired/)).includes('requester'));
});

test('cancelling without a remark says it is about cancelling', async () => {
  const row = await raise('requester');
  const res = await call('requester', 'POST', `/asset-requests/${row._id}/cancel`, {});
  assert.equal(res.status, 400);
  assert.match(JSON.stringify(res.body), /cancelling/);
});

test('a question answered before approval leaves the request waiting for approval', async () => {
  const row = await raise('requester');
  const post = (who, body) => call(who, 'POST', `/asset-requests/${row._id}/hiring-updates`, body);
  assert.equal((await post('office', { kind: 'STATUS', progress: 'IN_PROGRESS', message: 'ok' })).status, 409, 'not accepted before approval');
  assert.equal((await post('office', { kind: 'CLARIFICATION', message: 'Which one?' })).status, 201);
  assert.equal((await post('requester', { kind: 'REPLY', message: 'The blue one' })).status, 201);
  assert.equal((await reload(row._id)).hiringProgress, 'OPEN');
  assert.equal((await reload(row._id)).status, 'REQUESTED');
});

test('Master One: no record without a remark, and one record when it is added', async () => {
  const row = await stored('requester', 'MASTER_ADD', { masterModule: 'movement', masterEntity: 'expense-categories', masterPayload: { code: 'FUEL', name: 'Fuel' } });
  const count = async () => (await LogisticsExpenseCategory.find({ name: 'Fuel', isDeleted: false })).length;
  assert.equal(await act('admin', row._id, 'approve'), 400);
  assert.equal(await count(), 0, 'nothing is created when the remark is missing');
  const both = await Promise.all([act('admin', row._id, 'approve', { processRemark: 'ok' }), act('super', row._id, 'approve', { processRemark: 'ok' })]);
  assert.equal(both.filter((s) => s === 200).length, 1, String(both));
  assert.equal(await count(), 1);
});

test('Master One: a refused record leaves the request open to try again', async () => {
  const row = await stored('requester', 'MASTER_ADD', { masterModule: 'movement', masterEntity: 'expense-categories', masterPayload: { name: '' } });
  assert.notEqual(await act('admin', row._id, 'approve', { processRemark: 'ok' }), 200);
  assert.equal((await reload(row._id)).status, 'REQUESTED');
});

test('Master One: every record the form offers can be raised and then added', async () => {
  const state = await GeoState.create({ name: 'Maharashtra', code: 'MH', isDeleted: false });
  const district = await GeoDistrict.create({ name: 'Pune', stateId: state._id, isDeleted: false });
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>');
  const attach = async (id, name, type, content) => {
    const form = new FormData();
    form.append('attachment', new Blob([content], { type }), name);
    return (await call('requester', 'POST', `/asset-requests/${id}/attachment`, form)).status;
  };
  const records = {
    products: { productType: 'Medical Device', brand: 'Acme', model: 'X1', uomId: '', unitsPerPack: '1', gstRate: '18', inventoryType: 'Asset' },
    vendors: { name: 'Vendor A', supplyCategory: 'Courier & Logistics' },
    parties: { partyType: 'Supplier', name: 'Supplier A' },
    'expense-categories': { code: 'TRV', name: 'Travel' },
    contacts: { name: 'Asha', contact: '9876543210', email: '', contactCategory: 'Healthcare Worker', resourceType: 'Individual', profession: 'Nurse', providerEmployees: [], aadhaarNumber: '123456789012', upiId: 'asha@upi', dateOfBirth: '1990-05-01' },
    signatures: { name: 'Asha', roleLabel: 'HR', typedName: 'Asha' },
    'pin-codes': { pinCode: '411001', state: 'Maharashtra', district: 'Pune', stateId: state._id, districtId: district._id },
    templates: { name: 'Lease', documentType: 'LEASE', signingType: 'SIGNING' },
  };
  assert.deepEqual(Object.keys(records).sort(), [...MASTER_ENTITY_IDS].sort());
  for (const [masterEntity, masterPayload] of Object.entries(records)) {
    // Suppliers & Vendors can no longer be raised, but one already waiting can still be approved.
    const waiting = masterEntity === 'parties';
    const row = await raise('requester', {
      requestType: 'MASTER_ADD',
      masterEntity: waiting ? 'vendors' : masterEntity,
      masterPayload: waiting ? records.vendors : masterPayload,
      reason: 'Needed',
    });
    if (waiting) await AssetRequest.updateOne({ _id: row._id }, { $set: { masterEntity, masterPayload } });
    if (masterEntity === 'templates') {
      assert.equal(await act('admin', row._id, 'approve', { processRemark: 'ok' }), 409, 'no template yet');
      assert.equal(await attach(row._id, 'template.png', 'image/png', PNG), 400, 'a picture is not a template');
      assert.equal(await attach(row._id, 'template.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', await zip.generateAsync({ type: 'nodebuffer' })), 200);
    }
    const added = await call('admin', 'POST', `/asset-requests/${row._id}/approve`, { processRemark: 'ok' });
    assert.equal(added.status, 200, `${masterEntity}: ${JSON.stringify(added.body)}`);
    assert.ok(added.body.data.createdMasterId, masterEntity);
    if (masterEntity === 'contacts') {
      const contact = await Contact.findOne({ _id: added.body.data.createdMasterId });
      for (const key of ['aadhaarNumber', 'upiId', 'dateOfBirth']) assert.equal(contact[key], masterPayload[key], key);
    }
  }
  const vendor = { requestType: 'MASTER_ADD', masterEntity: 'parties', masterPayload: records.parties, reason: 'x' };
  assert.equal((await call('requester', 'POST', '/asset-requests', vendor)).status, 400, 'vendors go through Vendor Master');

  // What the Contact Directory would refuse on saving is refused when raised, not when approved.
  for (const wrong of [{ dateOfBirth: '2999-01-01' }, { resourceType: '' }, { contactCategory: 'Client', organization: '' }]) {
    const contact = { requestType: 'MASTER_ADD', masterEntity: 'contacts', masterPayload: { ...records.contacts, ...wrong }, reason: 'x' };
    assert.equal((await call('requester', 'POST', '/asset-requests', contact)).status, 400, JSON.stringify(wrong));
  }
});

test('a camp stops waiting for hiring once its hiring request is closed', async () => {
  const closings = {
    refused: (id) => act('admin', id, 'reject', { reason: 'no' }),
    cancelled: (id) => act('requester', id, 'cancel', { reason: 'no' }),
    deleted: (id) => act('super', id, 'delete', { deletionReason: 'Raised twice' }),
    assigned: (id) => act('recruiter', id, 'fulfill', { name: 'Asha', contact: '9876543210' }),
    exists: async (id) => ((await call('recruiter', 'POST', `/asset-requests/${id}/hiring-updates`, { kind: 'STATUS', progress: 'HCW_EXISTS', message: 'Have one' })).status === 201 ? 200 : 0),
  };
  for (const [name, close] of Object.entries(closings)) {
    const camp = await CampOpsCamp.create({ campId: `C-${name}`, status: 'approved', lifecycleStage: 'assignment', assignmentStatus: 'Unassigned', isDeleted: false });
    const row = await raise('requester', { ...hiring, campRecordId: camp._id });
    assert.equal((await CampOpsCamp.findOne({ _id: camp._id })).assignmentStatus, 'Hiring Requested');
    assert.equal(await close(row._id), 200, name);
    assert.equal((await CampOpsCamp.findOne({ _id: camp._id })).assignmentStatus, 'Unassigned', name);
  }
});

test('a camp keeps waiting when an older hiring request is closed', async () => {
  const camp = await CampOpsCamp.create({ campId: 'C-two', status: 'approved', lifecycleStage: 'assignment', assignmentStatus: 'Unassigned', isDeleted: false });
  const first = await raise('requester', { ...hiring, campRecordId: camp._id });
  await raise('requester', { ...hiring, campRecordId: camp._id });
  assert.equal(await act('requester', first._id, 'cancel', { reason: 'Twice' }), 200);
  assert.equal((await CampOpsCamp.findOne({ _id: camp._id })).assignmentStatus, 'Hiring Requested');
});

test('date filters follow the Indian day, and one request can be opened by its id', async () => {
  const row = await stored('requester', 'OTHER', { createdAt: '2026-03-09T20:00:00.000Z' }); // 01:30 on 10 March in India
  const ids = async (query) => (await call('admin', 'GET', `/asset-requests?limit=200&${query}`)).body.data.map((r) => r._id);
  assert.ok((await ids('dateFrom=2026-03-10&dateTo=2026-03-10')).includes(row._id));
  assert.ok(!(await ids('dateFrom=2026-03-09&dateTo=2026-03-09')).includes(row._id));
  assert.deepEqual(await ids(`requestId=${row._id}`), [row._id]);
  assert.deepEqual((await call('outsider', 'GET', `/asset-requests?requestId=${row._id}`)).body.data, []);
});
