/**
 * Zen skills added for Request One, Notifications, Movement One, Document One, Verification One,
 * client summaries, filtered camp and finance lists, date ranges and the overall summary.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { User } from '../users/user.model.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { FinanceCommercialDocument, FinanceInvoice } from '../finance/finance.model.js';
import { AssetRequest } from '../assetRequests/assetRequest.model.js';
import { Notification } from '../notifications/notification.model.js';
import { Agreement } from '../agreements/agreement.model.js';
import { Asset } from '../assets/asset.model.js';
import { VerificationCampaign, VerificationRecord } from '../verifications/verification.model.js';
import { LogisticsInOutEntry, LogisticsStockItem, LogisticsWarehouse } from '../logistics/logistics.model.js';
import { matchZenSkill, planZenSkills, resolveQuestion, runZenSkill } from './skills/index.js';
import { extractNames, istDay, parseDateRange } from './skills/askShared.js';
import { extractStockProduct } from './skills/movement.js';
import { extractSummaryClient } from './skills/clientSummary.js';

const NOW = new Date('2026-12-18T06:30:00.000Z'); // 18-12-2026, 12:00 PM IST
/** Personal details seeded below. None may ever appear in text meant for the AI. */
const PRIVATE_RE =
  /Asha|Ravi|Meera|Sunil|98765|99887|91234|priya@|meera@|UTR123|Demo Pharma|Hold Pharma|Quick Couriers|AGR-0|TXN-0|REQ-|12 Hill Road/i;

let dir = '';
let admin;
let staff;
/** Signed in, but with no role or module of their own */
let outsider;
const ALL = new Set(['*']);

const ask = async (q, who = { user: admin, permissions: ALL }) => {
  const plan = planZenSkills(q);
  const planned = plan.serverOnly ? [plan.serverOnly] : plan.aiContext;
  assert.ok(planned.length, `no skill for: ${q}`);
  return { id: planned[0].skill.id, ...(await runZenSkill(planned[0], { ...who, now: NOW })) };
};
const field = (item, label) => item.fields.find((f) => f.label === label)?.value;

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-more-'));
  configurePersistence({ backend: 'file', dataDirectory: dir });
  await hydratePersistence();
  admin = await User.create({ email: 'admin@tylo.local', fullName: 'Admin', systemRole: 'Super Admin', isActive: true });
  staff = await User.create({ email: 'staff@tylo.local', fullName: 'Staff', systemRole: 'User', isActive: true });

  outsider = await User.create({ email: 'outsider@tylo.local', fullName: 'Outsider', isActive: true });

  const client = await CampOpsClient.create({ name: 'Demo Pharma Limited', code: 'DPL' });
  await CampOpsClientMaster.create({ clientId: String(client._id), clientName: 'Demo Pharma Limited', programName: 'Bone Health' });
  const camp = (campId, campDate, city, extra = {}) =>
    CampOpsCamp.create({
      campId, campDate, city, clientName: 'Demo Pharma Limited', startTime: '09:00', endTime: '13:00',
      status: 'approved', hcwName: 'Asha Patil', hcwContact: '9988776655', ...extra,
    });
  await camp('C-1001', '2026-12-20', 'Pune', { assignmentStatus: 'Assigned' });
  await camp('C-1002', '2026-12-21', 'Mumbai', { lifecycleStage: 'assignment', assignmentStatus: 'Unassigned', hcwName: '' });
  await camp('C-1003', '2026-11-10', 'Pune', { assignmentStatus: 'Assigned' });
  await camp('C-1004', '2026-12-22', 'Pune', { clientName: 'Hold Pharma', lifecycleStage: 'assignment', assignmentStatus: 'Unassigned', hcwName: '' });

  const invoice = (documentNumber, extra) =>
    FinanceCommercialDocument.create({
      documentType: 'client_invoice', documentNumber, recipientName: 'Demo Pharma Limited', status: 'Issued',
      paymentStatus: 'Unpaid', grandTotal: 1000, paidAmount: 0, documentDate: '2026-12-02', dueDate: '2027-01-02', ...extra,
    });
  await invoice('INV-OLD', { grandTotal: 50000, documentDate: '2026-10-01', dueDate: '2026-11-01' });
  await invoice('INV-NEW', { grandTotal: 20000 });
  await invoice('INV-PAID', { grandTotal: 7000, paymentStatus: 'Paid', paidAmount: 7000, dueDate: '2026-11-01' });
  await invoice('INV-HOLD', { recipientName: 'Hold Pharma', grandTotal: 900, dueDate: '2026-12-01' });
  await FinanceInvoice.create({ billNumber: 'VB-1', vendorName: 'Quick Couriers', status: 'approved', totalAmount: 5000, paidAmount: 1000, billDate: '2026-12-01', dueDate: '2026-12-10' });

  const request = (requestNumber, requestType, status, requestorId, extra = {}) =>
    AssetRequest.create({ requestNumber, requestType, status, requestorId, custodianName: 'Ravi Kumar', custodianContact: '9123456780', toAddress: '12 Hill Road', ...extra });
  await request('REQ-2612-0001', 'REPAIR', 'REQUESTED', admin._id, { assetName: 'BMD Scanner' });
  await request('REQ-2612-0002', 'HIRING', 'APPROVED', admin._id, { budgetMax: 45000 });
  await request('REQ-2612-0003', 'REPAIR', 'REQUESTED', staff._id);

  const note = (userId, title, extra = {}) =>
    Notification.create({ userId: String(userId), title, type: 'GENERIC', priority: 'important', ...extra });
  await note(staff._id, 'Asha Patil: payout needs approval', { kind: 'approval', type: 'COMMERCIAL_APPROVAL' });
  await note(staff._id, 'Stock received', { kind: 'update' });
  await note(staff._id, 'Already read', { kind: 'approval', readAt: '2026-12-01T00:00:00.000Z' });
  await note(admin._id, 'Only for the admin', { kind: 'approval' });

  const agreement = (agreementNumber, status, extra = {}) =>
    Agreement.create({ agreementNumber, status, title: 'Device lease', partyName: 'Meera Clinic', partyEmail: 'meera@clinic.example', partyMobile: '9876543210', recipientAccessToken: 'secret-token', ...extra });
  await agreement('AGR-000001', 'SENT');
  await agreement('AGR-000002', 'ACTIVE', { endDate: '2027-01-05' });
  await agreement('AGR-000003', 'ACTIVE', { endDate: '2026-12-01' });
  await agreement('AGR-000004', 'ACTIVE', { endDate: '2027-12-01' });
  await agreement('AGR-000005', 'SENT', { archivedAt: '2026-01-01T00:00:00.000Z' });

  const device = (serialNumber, extra = {}) =>
    Asset.create({ deviceNameSnapshot: 'BMD Scanner', serialNumber, productType: 'Medical Device', agreementStatus: 'Agreement Signed', custodianName: 'Ravi Kumar', custodianContact: '9123456780', ...extra });
  const safe = await device('SN-SAFE');
  const half = await device('SN-HALF');
  await device('SN-NONE');
  const campaign = await VerificationCampaign.create({ periodKey: '2026-12', label: '2026-12' });
  await VerificationRecord.create({ campaignId: campaign._id, assetId: safe._id, round1: { verifiedOn: '2026-12-02' }, round2: { verifiedOn: '2026-12-16' } });
  await VerificationRecord.create({ campaignId: campaign._id, assetId: half._id, round1: { verifiedOn: '2026-12-03' } });

  const wh = await LogisticsWarehouse.create({ name: 'Pune Warehouse' });
  const product = { productName: 'RGB — Round Lancets', warehouseId: wh._id };
  await LogisticsInOutEntry.create({ ...product, uniqueKey: 'TXN-00041', entryType: 'Inward', qty: 1000, transactionDate: '2026-12-05', vendor: 'Quick Couriers' });
  await LogisticsInOutEntry.create({ ...product, uniqueKey: 'TXN-00042', entryType: 'Outward', qty: 100, transactionDate: '2026-12-06', dispatchStatus: 'POD Booked', awbNumber: 'D12345678', recipientName: 'Sunil Rao', number: '9876500000', address: '12 Hill Road' });
  await LogisticsInOutEntry.create({ ...product, uniqueKey: 'TXN-00043', entryType: 'Outward', qty: 5, transactionDate: '2026-11-06', dispatchStatus: 'Delivered' });
  await LogisticsStockItem.create({ name: 'RGB — Round Lancets', warehouseId: wh._id, quantity: 600, batchNumber: 'B1', expiryDate: '2028-01-31', status: 'Available' });
  await LogisticsStockItem.create({ name: 'RGB — Round Lancets', warehouseId: wh._id, quantity: 300, batchNumber: 'B2', expiryDate: '2027-06-30', status: 'Available', lowStockThreshold: 500 });
  await LogisticsStockItem.create({ name: 'Glucose Strips', warehouseId: wh._id, quantity: 40, status: 'Available' });
});

test.after(() => {
  clearPersistenceCache();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('dates in questions are understood in Indian time', () => {
  const cases = {
    'camps last month': ['2026-11-01', '2026-11-30'],
    'next month': ['2027-01-01', '2027-01-31'],
    'this week': ['2026-12-14', '2026-12-20'],
    'last week': ['2026-12-07', '2026-12-13'],
    'last 7 days': ['2026-12-12', '2026-12-18'],
    'yesterday’s camps': ['2026-12-17', '2026-12-17'],
    'day after tomorrow': ['2026-12-20', '2026-12-20'],
    'this quarter': ['2026-10-01', '2026-12-31'],
    'last quarter': ['2026-07-01', '2026-09-30'],
    'this financial year': ['2026-04-01', '2027-03-31'],
    'last fy': ['2025-04-01', '2026-03-31'],
    'camps in November': ['2026-11-01', '2026-11-30'],
    'in March': ['2026-03-01', '2026-03-31'],
    'February 2028': ['2028-02-01', '2028-02-29'],
    'between 01-12-2026 and 10-12-2026': ['2026-12-01', '2026-12-10'],
    'camps on 20/12/2026': ['2026-12-20', '2026-12-20'],
  };
  for (const [q, [from, to]] of Object.entries(cases)) {
    const r = parseDateRange(q, NOW);
    assert.deepEqual([r?.from, r?.to], [from, to], q);
  }
  for (const q of ['how may I help', 'march ahead', 'status of camp 26-12-0012', 'pending approvals', 'on 45-13-2026']) {
    assert.equal(parseDateRange(q, NOW), null, q);
  }
  // Just after midnight in India is still the previous day in UTC
  assert.equal(istDay('2026-12-17T19:00:00.000Z'), '2026-12-18');
});

test('client, city and product names are picked out; ordinary words are not', () => {
  assert.deepEqual(extractNames('How many camps for Demo Pharma in Pune last month?'), { party: 'Demo Pharma', place: 'Pune' });
  assert.deepEqual(extractNames('camps in execution stage for this month'), { party: '', place: '' });
  assert.deepEqual(extractNames('How many camps were cancelled by the client?'), { party: '', place: '' });
  assert.equal(extractStockProduct('How many Round Lancets are in stock?'), 'Round Lancets');
  assert.equal(extractStockProduct('stock of RGB Round Lancets'), 'RGB Round Lancets');
  assert.equal(extractStockProduct('what is the total stock'), '');
  assert.equal(extractStockProduct('how many items are in stock'), '');
  assert.equal(extractSummaryClient('How is Demo Pharma doing this month?'), 'Demo Pharma');
  assert.equal(extractSummaryClient('Demo Pharma summary'), 'Demo Pharma');
  assert.equal(extractSummaryClient('summary of camp payouts'), '');
});

test('questions reach the right skill, and how-to questions stay with Zen’s guidance', () => {
  const cases = [
    ['What’s waiting for me?', 'my_inbox'],
    ['Any approvals pending for me?', 'my_inbox'],
    ['show my notifications', 'my_inbox'],
    ['Which requests are pending approval?', 'request_lookup'],
    ['status of request REQ-2612-0001', 'request_lookup'],
    ['How many repair requests are pending?', 'request_counts'],
    ['How many camp requests are pending review?', 'camp_pipeline_counts'],
    ['How many Round Lancets are in stock?', 'stock_lookup'],
    ['status of TXN-00042', 'stock_lookup'],
    ['track AWB D12345678', 'stock_lookup'],
    ['How many goods issues are still open?', 'movement_summary'],
    ['Which agreements expire soon?', 'document_lookup'],
    ['agreement with Meera Clinic', 'document_lookup'],
    ['How many agreements are pending signature?', 'document_counts'],
    ['Which devices are in Danger?', 'verification_list'],
    ['How many verifications are pending?', 'verification_counts'],
    ['Which client invoices are overdue?', 'finance_list'],
    ['How much is outstanding for Demo Pharma?', 'finance_list'],
    ['How many camps for Demo Pharma in Pune last month?', 'camp_search'],
    ['Which camps are unassigned this month?', 'camp_search'],
    ['Summary for Demo Pharma', 'client_summary'],
    ['Give me today’s operations summary', 'workspace_summary'],
    ['How are we doing this month?', 'workspace_summary'],
    ['Give me a summary', 'workspace_summary'],
        ['How many camps were cancelled last month?', 'camp_pipeline_counts'],
    ['How do I raise a repair request?', null],
    ['How do I record a goods receipt?', null],
    ['How do I issue goods to a location?', null],
    ['How do I send an agreement?', null],
    ['How do I verify a certificate?', null],
    ['How do I act on an approval?', null],
    ['Where do I find pending approvals?', null],
    ['What can I do here?', null],
    ['How can I see pending payouts?', null],
    ['Can I see how many payouts are pending?', 'finance_summary'],
  ];
  for (const [q, id] of cases) assert.equal(matchZenSkill(q)?.skill.id ?? null, id, q);
  assert.deepEqual(planZenSkills('Give me today’s operations summary').aiContext.length, 1);
});

test('“And last month?” is read with the question before it', () => {
  const u = (content) => ({ role: 'user', content });
  const a = { role: 'assistant', content: 'ok' };
  assert.equal(resolveQuestion([u('How many camps were cancelled this month?'), a, u('And last month?')]), 'How many camps were cancelled last month');
  assert.equal(resolveQuestion([u('Which invoices are overdue?'), a, u('what about in November')]), 'Which invoices are overdue in November');
  assert.equal(resolveQuestion([u('How many camps?'), a, u('How many payouts last month?')]), 'How many payouts last month?');
  assert.equal(resolveQuestion([u('today')]), 'today');
});

test('inbox: only the user’s own unread items', async () => {
  const mine = await ask('What’s waiting for me?', { user: staff, permissions: new Set(['notifications:read']) });
  assert.equal(mine.text, '1 approval is waiting for you. You also have 1 unread update.');
  assert.deepEqual(mine.card.items.map((i) => i.title), ['Asha Patil: payout needs approval']);
  assert.doesNotMatch(mine.text, PRIVATE_RE);
});

test('Request One: numbers, lists and counts follow the user’s own visibility', async () => {
  const one = await ask('status of request REQ-2612-0001');
  assert.match(one.text, /Request REQ-2612-0001 \(Repair & Service Request\) is Requested \(awaiting approval\)/);
  assert.equal(field(one.card.items[0], 'Item'), 'BMD Scanner');
  assert.doesNotMatch(JSON.stringify(one), /9123456780|Hill Road|45000/);

  const list = await ask('Which repair requests are pending?');
  assert.equal(list.card.items.length, 2);
  const counts = await ask('How many requests are pending approval?');
  assert.match(counts.context, /3 total/);
  assert.match(counts.context, /Awaiting approval by type: Repair & Service Request 2/);

  // An ordinary user sees only their own request, even by exact number
  const who = { user: staff, permissions: new Set(['asset-requests:read']) };
  assert.match((await ask('How many requests are pending approval?', who)).context, /1 total/);
  const hidden = await ask('status of request REQ-2612-0001', who);
  assert.equal(hidden.card, null);
  assert.match(hidden.text, /couldn’t find/);
});

test('Movement One: stock on hand, transactions and totals', async () => {
  const stock = await ask('How many lancets are in stock?');
  assert.equal(stock.text, 'RGB — Round Lancets: 900 available in stock.');
  assert.equal(field(stock.card.items[0], 'Warehouse'), 'Pune Warehouse');
  assert.equal(field(stock.card.items[0], 'Earliest expiry'), '30-06-2027');

  for (const q of ['status of TXN-00042', 'where is TXN 42', 'track AWB D12345678']) {
    const txn = await ask(q);
    assert.match(txn.text, /TXN-00042 is a goods issue of 100 × RGB — Round Lancets, status POD Booked/, q);
    assert.doesNotMatch(JSON.stringify(txn), /9876500000|Hill Road/);
  }
  const month = (await ask('How many goods issues this month?')).context;
  assert.match(month, /Goods receipts: 1 \(quantity 1000\)/);
  assert.match(month, /Goods issues: 1 \(quantity 100\)/);
  assert.match(month, /not yet closed, all dates: 1 \(POD Booked 1\)/);
  assert.match(month, /quantity 940; stock lines at or below their low-stock level: 1/);
  assert.match((await ask('How many goods issues last month?')).context, /01-11-2026 to 30-11-2026[\s\S]*Delivered 1/);
});

test('Document One: expiry, pending signatures, numbers and parties', async () => {
  const soon = await ask('Which agreements expire soon?');
  assert.deepEqual(soon.card.items.map((i) => i.title), ['AGR-000002']);
  assert.deepEqual((await ask('Which agreements have expired?')).card.items.map((i) => i.title), ['AGR-000003']);
  assert.deepEqual((await ask('list agreements pending signature')).card.items.map((i) => i.title), ['AGR-000001'], 'archived ones stay hidden');
  assert.match((await ask('status of AGR-000001')).text, /AGR-000001 is Pending signature/);
  const party = await ask('agreement with Meera Clinic');
  assert.equal(party.resultCount, 4);
  assert.doesNotMatch(JSON.stringify(party), /meera@|9876543210|secret-token/);
  assert.match((await ask('How many agreements are pending signature?')).context, /signature \(pending or partially signed\): 1[\s\S]*within 30 days: 1; already past their end date: 1/);
});

test('Verification One: counts and lists, without creating any records', async () => {
  const before = [await VerificationRecord.countDocuments({}), await VerificationCampaign.countDocuments({})];
  const counts = (await ask('How many verifications are pending?')).context;
  assert.match(counts, /12-2026 .*: 3 devices/);
  assert.match(counts, /Safe 1, Caution 1, Danger 1/);
  assert.match(counts, /Both verifications done: 1; second still due: 1; none done yet: 1/);
  const danger = await ask('Which devices are in Danger?');
  assert.deepEqual(danger.card.items.map((i) => i.sub), ['SN-NONE']);
  assert.doesNotMatch(JSON.stringify(danger), /9123456780/);
  assert.match((await ask('How many verifications were pending last month?')).context, /11-2026/);
  assert.deepEqual([await VerificationRecord.countDocuments({}), await VerificationCampaign.countDocuments({})], before);
});

test('Camp One: by client, city, status and dates', async () => {
  const ids = (r) => (r.card?.items || []).map((i) => i.campId);
  assert.deepEqual(ids(await ask('Show camps for Demo Pharma Ltd in Pune')), ['C-1001']);
  const last = await ask('How many camps for Demo Pharma in Pune last month?');
  assert.deepEqual(ids(last), ['C-1003']);
  assert.equal(last.text, 'I found 1 camp for Demo Pharma Limited in Pune, 01-11-2026 to 30-11-2026.');
  assert.deepEqual(ids(await ask('Which camps are unassigned this month?')), ['C-1002', 'C-1004']);
  // "Hold" here is part of the client's name, not the payment status
  assert.deepEqual(ids(await ask('camps for Hold Pharma')), ['C-1004']);
  const none = await ask('camps for Nobody Labs');
  assert.equal(none.card, null);
  assert.match(none.text, /couldn’t find any camps for “Nobody Labs”/);
  assert.doesNotMatch(JSON.stringify(last), /9988776655/);
  assert.match((await ask('How many camps were executed last month?')).context, /camp dates 01-11-2026 to 30-11-2026:[\s\S]*Total camps: 1/);
});

test('Finance One: overdue and party lists with correct totals, and date ranges', async () => {
  const overdue = await ask('Which client invoices are overdue?');
  assert.deepEqual(overdue.card.items.map((i) => i.number), ['INV-OLD', 'INV-HOLD']);
  assert.equal(overdue.text, 'I found 2 client invoices overdue: total ₹50,900, still to be paid ₹50,900.');
  const party = await ask('How much is outstanding for Demo Pharma?');
  assert.match(party.text, /2 invoices or bills not fully paid for “Demo Pharma”: total ₹70,000, still to be paid ₹70,000/);
  assert.match((await ask('Show unpaid vendor bills')).text, /1 vendor bill not fully paid: total ₹5,000, still to be paid ₹4,000/);
  assert.match((await ask('Show client invoices from this month')).text, /3 client invoices, dated 01-12-2026 to 31-12-2026/);
  const oct = (await ask('total client invoices in October')).context;
  assert.match(oct, /Only records dated 01-10-2026 to 31-10-2026[\s\S]*1 documents/);
});

test('client summary combines only what the user may see', async () => {
  const all = await ask('Summary for Demo Pharma');
  const item = all.card.items[0];
  assert.equal(all.text, 'Here’s Demo Pharma Limited at a glance.');
  assert.equal(field(item, 'Camps, 01-12-2026 to 31-12-2026'), '2');
  assert.equal(field(item, 'Billed so far'), '₹77,000');
  assert.equal(field(item, 'Outstanding now'), '₹70,000');
  const finance = await ask('Summary for Demo Pharma', { user: outsider, permissions: new Set(['finance:read']) });
  assert.equal(finance.card.items[0].fields.some((f) => /^Camps/.test(f.label)), false);
  const unknown = await ask('Summary for the Diwali festival');
  assert.equal(unknown.noMatch, true, 'not a client: another answer is tried');
  assert.equal(planZenSkills('Summary for the Diwali festival', undefined, ['client_summary']).serverOnly, null);
});

test('overall summary includes only permitted modules', async () => {
  const all = (await ask('Give me today’s operations summary')).context;
  for (const part of ['Camp Pipeline', 'Finance One', 'Request One', 'Movement One', 'Document One', 'Verification One', 'Asset One']) {
    assert.ok(all.includes(part), part);
  }
  const some = (await ask('Give me today’s operations summary', { user: outsider, permissions: new Set(['agreements:read']) })).context;
  assert.match(some, /Document One/);
  assert.doesNotMatch(some, /Finance One|Movement One|Camp Pipeline|Asset One/);
  assert.equal((await ask('Give me a summary', { user: outsider, permissions: new Set() })).status, 'forbidden');
});

test('privacy: nothing personal is in any text prepared for the AI', async () => {
  for (const q of [
    'Give me today’s operations summary',
    'How many requests are pending approval?',
    'How many goods issues this month?',
    'How many agreements are pending signature?',
    'How many verifications are pending?',
    'total outstanding on client invoices',
    'How many camps were cancelled last month?',
  ]) {
    const out = await ask(q);
    assert.equal(out.status, 'ok', q);
    assert.ok(out.context, q);
    assert.doesNotMatch(out.context, PRIVATE_RE, q);
  }
});
