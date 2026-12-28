import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import XLSX from 'xlsx';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import { clearPersistenceCache } from '../../store/persistence.js';
import { User } from '../users/user.model.js';
import { Contact } from '../contacts/contact.model.js';
import { LogisticsSupplier } from '../logistics/logistics.model.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { AssetRequest } from '../assetRequests/assetRequest.model.js';
import assetRequestRoutes from '../assetRequests/assetRequest.routes.js';
import { FinanceInvoice, FinancePayment } from './finance.model.js';
import financeRoutes from './finance.routes.js';
import { currentFinancialYear, financialYearOf, maskPan, normalizePan } from './paymentLedger.service.js';
import { toPaymentDay } from './paymentDate.js';

/** Ledger route tests, run on both storage backends (see paymentLedger.*.test.js). */
export function runPaymentLedgerSuite({ connect }) {
  const PAN_A = 'ABCDE1234F';
  const PAN_B = 'PQRSX5678K';
  const FY = currentFinancialYear();
  const TODAY = toPaymentDay(new Date().toISOString());

  let server = null;
  let base = '';
  const tokens = {};

  async function token(name, grantedPermissions) {
    const email = `${name}@tylo.local`;
    const user = await User.create({
      email, username: email, fullName: name, passwordHash: 'x', isActive: true, tokenVersion: 0, roleIds: [], grantedPermissions,
    });
    tokens[name] = jwt.sign({ sub: String(user._id), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
    return user;
  }

  async function call(method, url, body, as = 'accounts') {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { authorization: `Bearer ${tokens[as]}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, ...(await res.json()) };
  }

  async function makeCamp(campId, hcwContactId, total, extra = {}) {
    return CampOpsCamp.create({
      campId, clientName: 'Demo Pharma', campaignName: 'ECG', campDate: TODAY, hcwContactId: String(hcwContactId),
      campAmount: total, totalPayout: total, paymentSubmitStatus: 'payment_confirmed', submittedToFinanceAt: new Date().toISOString(), isDeleted: false, ...extra,
    });
  }

  const payCamp = (camp, paidAmount, transactionId, extra = {}) =>
    call('PATCH', `/finance/camp-payouts/${camp._id}`, { paidAmount, transactionId, paymentDate: TODAY, ...extra });
  const entriesFor = async (doc) =>
    (await FinancePayment.find({ sourceId: String(doc._id) })).sort((a, b) => a.sequence - b.sequence);
  const payeeOf = async (pan, as) => (await call('GET', `/finance/payment-ledger?fy=${FY}`, null, as)).data.payees.find((p) => p.pan === pan);

  test.beforeEach(async () => {
    clearPersistenceCache();
    await connect();
    await token('accounts', ['finance:read', 'finance:write', 'finance:pay']);
    await token('viewer', ['finance:read']);
    await token('outsider', ['contacts:read']);
    await token('requestmanager', ['asset-requests:read', 'asset-requests:approve', 'asset-requests:finance:manage']);
    const app = express();
    app.use(express.json());
    app.use('/finance', financeRoutes);
    app.use('/requests', assetRequestRoutes);
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  test.afterEach(() => {
    server?.close();
    clearPersistenceCache();
  });

  test('financial year runs April to March on the IST date', () => {
    assert.equal(financialYearOf('2026-03-31'), '2025-26');
    assert.equal(financialYearOf('2026-04-01'), '2026-27');
    assert.equal(financialYearOf('2099-12-01'), '2099-00');
    assert.equal(toPaymentDay('2026-03-31T20:00:00.000Z'), '2026-04-01');
    assert.equal(normalizePan(' abcde-1234 f '), PAN_A);
    assert.equal(maskPan(PAN_A), 'XXXXXX234F');
  });

  test('each camp part payment keeps its own UTR, and a lower total becomes a correction', async () => {
    const worker = await Contact.create({ name: 'Worker A', panNumber: 'abcde1234f', isDeleted: false });
    const camp = await makeCamp('C-1', worker._id, 8000);
    assert.equal((await payCamp(camp, 5000, 'UTR-1')).status, 200);
    assert.equal((await payCamp(camp, 8000, 'UTR-2')).status, 200);
    // Saving a fully paid camp again records nothing more.
    assert.equal((await payCamp(camp, 8000, 'UTR-2')).status, 200);
    let rows = await entriesFor(camp);
    assert.deepEqual(rows.map((r) => [r.amount, r.transactionId, r.pan, r.kind, r.origin]), [
      [5000, 'UTR-1', PAN_A, 'payment', 'live'],
      [3000, 'UTR-2', PAN_A, 'payment', 'live'],
    ]);

    const other = await makeCamp('C-2', worker._id, 1000);
    await payCamp(other, 600, 'UTR-3');
    await payCamp(other, 600, 'UTR-3B');
    await payCamp(other, 400, 'UTR-3B');
    rows = await entriesFor(other);
    assert.deepEqual(rows.map((r) => [r.amount, r.transactionId, r.kind]), [[600, 'UTR-3B', 'payment'], [-200, 'UTR-3B', 'correction']]);
    const payee = await payeeOf(PAN_A);
    assert.equal(payee.total, 8400);
    assert.equal(payee.payments.length, 4);
  });

  test('only an Admin or Super Admin can correct or reverse a finished camp payment', async () => {
    for (const [name, systemRole] of [['admin', 'Admin'], ['superadmin', 'Super Admin']]) {
      const user = await token(name, ['finance:read', 'finance:write']);
      user.systemRole = systemRole;
      await user.save();
    }
    const edit = (camp, body, as) => call('PATCH', `/finance/camp-payouts/${camp._id}`, body, as);
    const worker = await Contact.create({ name: 'Worker A', panNumber: PAN_A, isDeleted: false });
    const camp = await makeCamp('C-1', worker._id, 1000);
    await payCamp(camp, 1000, 'UTR-1', { paymentRemark: 'Wrong note' });

    const refused = await edit(camp, { paidAmount: 800, transactionId: 'UTR-1', paymentDate: TODAY });
    assert.equal(refused.status, 403);
    const access = async (as) => (await call('GET', '/finance/payout-queue?type=camp', null, as)).data.map((row) => row.canPay);
    assert.deepEqual([await access('accounts'), await access('admin'), await access('superadmin')], [[false], [true], [true]]);

    // Narration, UTR and date, with the amount unchanged
    let saved = await edit(camp, { paidAmount: 1000, transactionId: 'UTR-2', paymentRemark: '', paymentDate: '2026-04-05' }, 'admin');
    assert.equal(saved.status, 200);
    let stored = await CampOpsCamp.findOne({ _id: camp._id });
    assert.deepEqual([stored.transactionId, stored.paymentRemark, stored.financeProcessedAt], ['UTR-2', '', '2026-04-05']);
    assert.deepEqual((await entriesFor(camp)).map((r) => [r.amount, r.transactionId, r.remark, r.paidOn]), [[1000, 'UTR-2', '', '2026-04-05']]);

    assert.equal((await edit(camp, { paidAmount: 800, transactionId: 'UTR-2', paymentDate: '' }, 'admin')).status, 400);
    saved = await edit(camp, { paidAmount: 800, transactionId: 'UTR-3', paymentDate: '2026-04-06' }, 'superadmin');
    assert.equal(saved.data.financePaymentStatus, 'under_review');
    assert.deepEqual((await entriesFor(camp)).map((r) => [r.amount, r.transactionId, r.paidOn]), [[1000, 'UTR-3', '2026-04-06'], [-200, 'UTR-3', '2026-04-06']]);

    await edit(camp, { paidAmount: 1000, transactionId: 'UTR-4', paymentDate: '2026-04-07' });
    saved = await edit(camp, { paidAmount: 0, transactionId: 'UTR-4' }, 'admin');
    assert.equal(saved.data.financePaymentStatus, 'not_paid');
    stored = await CampOpsCamp.findOne({ _id: camp._id });
    assert.deepEqual([stored.paidAmount, stored.transactionId], [0, '']);
    assert.equal((await entriesFor(camp)).reduce((sum, r) => sum + r.amount, 0), 0);
  });

  test('the status filter goes by the money paid, on the page, in a search, in a group and in the Excel', async () => {
    const worker = await Contact.create({ name: 'Worker A', panNumber: PAN_A, isDeleted: false });
    // Sent to Finance: stored as under_review although nothing is paid
    const sent = { financePaymentStatus: 'under_review' };
    await makeCamp('NEW', worker._id, 1000, sent);
    await makeCamp('BLANK', worker._id, 1000, { financePaymentStatus: '' });
    await makeCamp('PART', worker._id, 1000, { ...sent, paidAmount: 400, transactionId: 'U-1' });
    await makeCamp('FULL', worker._id, 1000, { financePaymentStatus: 'paid', paidAmount: 1000, transactionId: 'U-2' });
    await makeCamp('OLD', worker._id, 1000, { financePaymentStatus: 'paid', paidAmount: 0 });
    const raised = await makeCamp('RAISED', worker._id, 1000, sent);
    await payCamp(raised, 800, 'U-3');
    await payCamp(raised, 1000, 'U-4');
    const stored = await CampOpsCamp.findOne({ _id: raised._id });
    stored.campAmount = 1200;
    await stored.save();

    const expected = { not_paid: ['BLANK', 'NEW'], under_review: ['PART', 'RAISED'], paid: ['FULL', 'OLD'] };
    for (const [status, ids] of Object.entries(expected)) {
      for (const extra of ['&limit=50', '&limit=50&q=worker', '&limit=50&groupBy=hcw', '&limit=50&type=camp']) {
        const { data, meta } = await call('GET', `/finance/payout-queue?status=${status}${extra}`);
        assert.deepEqual(data.map((row) => row.campId).sort(), ids, status + extra);
        assert.ok(data.every((row) => row.financePaymentStatus === status));
        assert.deepEqual([meta.total, meta.totals.unpaidCount], [2, status === 'paid' ? 0 : 2]);
      }
      const file = await fetch(`${base}/finance/payout-queue/export?type=camp&status=${status}`, { headers: { authorization: `Bearer ${tokens.accounts}` } });
      const sheet = XLSX.read(Buffer.from(await file.arrayBuffer()), { type: 'buffer' }).Sheets['Payout Queue'];
      assert.deepEqual(XLSX.utils.sheet_to_json(sheet).map((row) => row['Camp ID']).sort(), ids);
      assert.deepEqual((await call('GET', `/finance/camp-payouts?status=${status}`)).data.map((row) => row.campId).sort(), ids);
    }

    // The raised camp has 200 left: Finance pays it as a new payment, but cannot take back the first 1000
    assert.equal((await payCamp(raised, 500, 'U-5')).status, 403);
    assert.equal((await payCamp(raised, 1200, 'U-5')).status, 200);
    assert.deepEqual((await entriesFor(raised)).map((r) => [r.amount, r.transactionId]), [[800, 'U-3'], [200, 'U-4'], [200, 'U-5']]);
  });

  test('TDS is saved with a camp payment, counts as paid, and shows in the Excel', async () => {
    const admin = await token('admin', ['finance:read', 'finance:write']);
    admin.systemRole = 'Admin';
    await admin.save();
    const worker = await Contact.create({ name: 'Worker A', panNumber: PAN_A, isDeleted: false });
    const camp = await makeCamp('C-1', worker._id, 900);
    const tds = async (doc = camp) => {
      const row = await CampOpsCamp.findOne({ _id: doc._id });
      return [row.paidAmount, row.payoutTdsRate ?? null, row.payoutTdsAmount ?? null];
    };
    const excel = async () => {
      const res = await fetch(`${base}/finance/payout-queue/export?type=camp`, { headers: { authorization: `Bearer ${tokens.accounts}` } });
      const sheet = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' }).Sheets['Payout Queue'];
      return XLSX.utils.sheet_to_json(sheet, { defval: '' }).map((row) => [row['TDS Rate %'], row['TDS Amount']]);
    };

    assert.equal((await payCamp(camp, 900, 'U-1', { tdsRate: 7 })).status, 400);
    // Part payment, then the rest: the amount follows everything paid so far, the rate stays unless changed
    await payCamp(camp, 400, 'U-1', { tdsRate: '10' });
    assert.deepEqual(await tds(), [400, 10, 40]);
    const full = await payCamp(camp, 900, 'U-2');
    assert.deepEqual([full.data.financePaymentStatus, full.data.balance, full.data.payoutTdsAmount], ['paid', 0, 90]);
    assert.deepEqual(await tds(), [900, 10, 90]);
    assert.deepEqual(await excel(), [[10, 90]]);
    assert.equal((await entriesFor(camp)).reduce((sum, r) => sum + r.amount, 0), 900);

    // Finished: only an Admin changes it. 0% is an answer, blank is not entered
    assert.equal((await payCamp(camp, 900, 'U-2', { tdsRate: '2' })).status, 403);
    const edit = (body) => call('PATCH', `/finance/camp-payouts/${camp._id}`, { paidAmount: 900, transactionId: 'U-2', paymentDate: TODAY, ...body }, 'admin');
    await edit({ tdsRate: '0' });
    assert.deepEqual(await excel(), [[0, 0]]);
    await edit({ tdsRate: '' });
    assert.deepEqual(await excel(), [['', '']]);
    await edit({ tdsRate: '1' });
    await edit({ paidAmount: 0 });
    assert.deepEqual(await tds(), [0, null, null]);

    const [a, b] = [await makeCamp('C-2', worker._id, 1000), await makeCamp('C-3', worker._id, 333)];
    const bulk = await call('POST', '/finance/camp-payouts/bulk', { ids: [a._id, b._id], paidAmount: 1333, transactionId: 'U-3', paymentDate: TODAY, tdsRate: '1' });
    assert.equal(bulk.status, 200);
    assert.deepEqual([await tds(a), await tds(b)], [[1000, 1, 10], [333, 1, 3.33]]);
  });

  test('bulk payment writes one row per camp', async () => {
    const worker = await Contact.create({ name: 'Worker A', panNumber: PAN_A, isDeleted: false });
    const camps = [await makeCamp('C-1', worker._id, 1000), await makeCamp('C-2', worker._id, 500)];
    const res = await call('POST', '/finance/camp-payouts/bulk', {
      ids: camps.map((c) => c._id), paidAmount: 1500, transactionId: 'BULK-1', paymentDate: TODAY,
    });
    assert.equal(res.status, 200);
    const rows = await FinancePayment.find({});
    assert.deepEqual(rows.map((r) => r.amount).sort((a, b) => b - a), [1000, 500]);
    assert.ok(rows.every((r) => r.transactionId === 'BULK-1'));
  });

  test('a payment stays with the PAN it was paid to after the payee changes', async () => {
    const provider = await Contact.create({ name: 'Agency B', resourceType: 'Service Provider', panNumber: PAN_B, isDeleted: false });
    const worker = await Contact.create({ name: 'Worker A', panNumber: PAN_A, isDeleted: false });
    const camp = await makeCamp('C-1', worker._id, 1000);
    await payCamp(camp, 400, 'UTR-1');
    worker.serviceProviderContactId = String(provider._id);
    await worker.save();
    await payCamp(camp, 1000, 'UTR-2');
    assert.equal((await payeeOf(PAN_A)).total, 400);
    const agency = await payeeOf(PAN_B);
    assert.equal(agency.total, 600);
    assert.equal(agency.payeeName, 'Agency B');
  });

  test('vendor bills and camps paid to one PAN share a total', async () => {
    const worker = await Contact.create({ name: 'Worker A', panNumber: PAN_A, isDeleted: false });
    const supplier = await LogisticsSupplier.create({ name: 'A Traders', panCard: PAN_A, isDeleted: false });
    await payCamp(await makeCamp('C-1', worker._id, 1000), 1000, 'UTR-1');
    const bill = await FinanceInvoice.create({
      billNumber: 'B-7', vendorName: 'A Traders', vendorMasterId: String(supplier._id), totalAmount: 2000, status: 'approved', isDeleted: false,
    });
    for (const [paidAmount, transactionId] of [[500, 'V-1'], [1500, 'V-2']]) {
      const res = await call('POST', `/finance/vendor-bills/${bill._id}/pay`, { paidAmount, transactionId });
      assert.equal(res.status, 200);
    }
    // A repeated click with the same UTR is not a second payment.
    await call('POST', `/finance/vendor-bills/${bill._id}/pay`, { paidAmount: 1500, transactionId: 'V-2' });
    const payee = await payeeOf(PAN_A);
    assert.equal(payee.total, 3000);
    assert.deepEqual(payee.byType, { camp: 1000, vendor_bill: 2000, reimbursement: 0 });
    assert.equal(payee.otherNames.length, 1);

    const { data } = await call('GET', `/finance/payment-ledger/payee-totals?contactIds=${worker._id}`);
    assert.deepEqual(data, { financialYear: FY, payees: [{ payeeName: 'Worker A', pan: PAN_A, panMissing: false, total: 3000 }] });
  });

  test('processing a reimbursement records the payment', async () => {
    const contact = await Contact.create({ name: 'Field Staff', panNumber: PAN_B, isDeleted: false });
    const requestor = await token('employee', []);
    const common = { requestType: 'REIMBURSEMENT', status: 'APPROVED', amount: 700, requestorId: String(requestor._id), isDeleted: false };
    const forOther = await AssetRequest.create({ ...common, requestNumber: 'F-1', raisedFor: 'OTHER', raisedForContactId: String(contact._id), payeeName: 'Field Staff' });
    const forSelf = await AssetRequest.create({ ...common, requestNumber: 'F-2', raisedFor: 'SELF', payeeName: 'Self' });
    for (const row of [forOther, forSelf]) {
      const res = await call('POST', `/requests/${row._id}/process`, { processReference: `R-${row.requestNumber}`, processAmount: 650 }, 'requestmanager');
      assert.equal(res.status, 200, JSON.stringify(res));
    }
    assert.equal((await payeeOf(PAN_B)).byType.reimbursement, 650);
    const [self] = await entriesFor(forSelf);
    assert.equal(self.payeeName, 'employee');
    assert.equal(self.pan, '');
  });

  test('past payments import once, and PANs added later are filled in', async () => {
    const worker = await Contact.create({ name: 'Worker A', panNumber: '', isDeleted: false });
    const past = { transactionId: 'OLD-1', financeProcessedAt: TODAY };
    const partPaid = await makeCamp('C-1', worker._id, 1000, { ...past, paidAmount: 300, financePaymentStatus: 'under_review' });
    await makeCamp('C-2', worker._id, 900, { ...past, paidAmount: 0, totalPayout: 900, financePaymentStatus: 'paid' });
    await makeCamp('C-3', worker._id, 500);

    let pending = (await call('GET', '/finance/payment-ledger/pending')).data;
    assert.deepEqual(pending, { payments: 2, amount: 1200, pans: 0 });

    // Paying before the import still captures the earlier amount first.
    await payCamp(partPaid, 1000, 'NEW-1');
    assert.deepEqual((await entriesFor(partPaid)).map((r) => [r.amount, r.transactionId, r.origin]), [
      [300, 'OLD-1', 'import'], [700, 'NEW-1', 'live'],
    ]);

    const recent = async () => (await call('GET', '/finance/payment-ledger/pending?recent=1')).data.payments;
    assert.equal(await recent(), 1);
    assert.deepEqual((await call('POST', '/finance/payment-ledger/sync')).data, { payments: 1, amount: 900, pans: 0 });
    // The reminder clears as soon as the payments are added.
    assert.equal(await recent(), 0);
    assert.deepEqual((await call('POST', '/finance/payment-ledger/sync')).data, { payments: 0, amount: 0, pans: 0 });

    let { data } = await call('GET', '/finance/payment-ledger');
    assert.equal(data.totals.panMissing, 1);
    assert.equal(data.payees[0].total, 1900);

    worker.panNumber = PAN_A;
    await worker.save();
    pending = (await call('GET', '/finance/payment-ledger/pending')).data;
    assert.deepEqual(pending, { payments: 0, amount: 0, pans: 3 });
    // The queue total already counts them.
    data = (await call('GET', `/finance/payment-ledger/payee-totals?contactIds=${worker._id}`)).data;
    assert.equal(data.payees[0].total, 1900);
    await call('POST', '/finance/payment-ledger/sync');
    assert.equal((await payeeOf(PAN_A)).total, 1900);
  });

  test('the check counts exactly what adding past payments then adds, for every payment type', async () => {
    const worker = await Contact.create({ name: 'Worker A', panNumber: PAN_A, isDeleted: false });
    const supplier = await LogisticsSupplier.create({ name: 'Supplier', panCard: 'pqrsx 5678 k', isDeleted: false });
    const lowered = await makeCamp('C-1', worker._id, 1000);
    await payCamp(lowered, 1000, 'UTR-1');
    lowered.paidAmount = 400.25;
    lowered.financePaymentStatus = 'under_review';
    await lowered.save();
    await makeCamp('C-2', worker._id, 500);
    await makeCamp('C-3', worker._id, 250, { paidAmount: 250, financePaymentStatus: 'paid', isDeleted: true });
    const bill = { vendorName: 'Supplier', vendorMasterId: String(supplier._id), isDeleted: false };
    // Older bills were marked paid without an amount, and use the older status names
    await FinanceInvoice.create({ ...bill, billNumber: 'B-1', totalAmount: 2000, status: 'Paid' });
    await FinanceInvoice.create({ ...bill, billNumber: 'B-2', totalAmount: 800, paidAmount: 300.5, status: 'partially_paid' });
    await FinanceInvoice.create({ ...bill, billNumber: 'B-3', totalAmount: 900, status: 'approved' });
    const request = { requestType: 'REIMBURSEMENT', raisedFor: 'OTHER', raisedForContactId: String(worker._id), payeeName: 'Worker A', isDeleted: false };
    await AssetRequest.create({ ...request, requestNumber: 'F-1', amount: 700, processAmount: 650, status: 'COMPLETED' });
    await AssetRequest.create({ ...request, requestNumber: 'F-2', amount: 700, status: 'APPROVED' });
    // Paid to the supplier before their PAN was known
    await FinancePayment.create({ sourceType: 'vendor_bill', sourceId: 'old', amount: 10, payeeSupplierId: String(supplier._id), pan: '', isDeleted: false });

    const check = async () => (await call('GET', '/finance/payment-ledger/pending')).data;
    const counted = await check();
    assert.deepEqual(counted, { payments: 4, amount: 2350.75, pans: 1 });
    assert.deepEqual((await call('POST', '/finance/payment-ledger/sync')).data, counted);
    assert.deepEqual(await check(), { payments: 0, amount: 0, pans: 0 });
    assert.deepEqual((await entriesFor(lowered)).map((row) => row.amount), [1000, -599.75]);
  });

  test('view-only users see a masked PAN, cannot sync, and outsiders see nothing', async () => {
    const worker = await Contact.create({ name: 'Worker A', panNumber: PAN_A, isDeleted: false });
    await payCamp(await makeCamp('C-1', worker._id, 1000), 1000, 'UTR-1');
    const res = await call('GET', `/finance/payment-ledger?fy=${FY}`, null, 'viewer');
    assert.ok(!JSON.stringify(res).includes(PAN_A));
    assert.equal(res.data.payees[0].pan, 'XXXXXX234F');
    assert.equal((await call('POST', '/finance/payment-ledger/sync', null, 'viewer')).status, 403);
    assert.equal((await call('GET', '/finance/payment-ledger', null, 'outsider')).status, 403);
    assert.equal((await call('GET', '/finance/payment-ledger?fy=abc')).status, 400);
  });

  test('Excel has totals by PAN and every payment', async () => {
    const worker = await Contact.create({ name: 'Worker A', panNumber: PAN_A, isDeleted: false });
    const camp = await makeCamp('C-1', worker._id, 1000);
    await payCamp(camp, 400, 'UTR-1');
    await payCamp(camp, 1000, 'UTR-2');
    const res = await fetch(`${base}/finance/payment-ledger/export?fy=${FY}`, { headers: { authorization: `Bearer ${tokens.accounts}` } });
    const book = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' });
    const [totals, payments] = ['Totals by PAN', 'All payments'].map((name) => XLSX.utils.sheet_to_json(book.Sheets[name]));
    assert.equal(totals[0].PAN, PAN_A);
    assert.equal(totals[0]['Total Paid'], 1000);
    assert.deepEqual(payments.map((r) => [r.Amount, r['Transaction ID / UTR'], r.Reference]), [[600, 'UTR-2', 'C-1'], [400, 'UTR-1', 'C-1']]);
  });

  test('the queue lists camps, payable bills and approved reimbursements, with who may pay', async () => {
    const worker = await Contact.create({ name: 'Worker A', panNumber: PAN_A, bankName: 'Camp Bank', isDeleted: false });
    const supplier = await LogisticsSupplier.create({ name: 'A Traders', panCard: PAN_B, bankName: 'Vendor Bank', accountNumber: '0099', isDeleted: false });
    const accounts = await User.findOne({ email: 'accounts@tylo.local' });
    await makeCamp('C-1', worker._id, 1000);
    const bill = { vendorName: 'A Traders', vendorMasterId: String(supplier._id), totalAmount: 2000, isDeleted: false };
    const payable = await FinanceInvoice.create({ ...bill, billNumber: 'B-1', status: 'approved' });
    await FinanceInvoice.create({ ...bill, billNumber: 'B-2', status: 'partially_paid', paidAmount: 500, approvedById: String(accounts._id) });
    await FinanceInvoice.create({ ...bill, billNumber: 'B-3', status: 'submitted' });
    const request = { requestType: 'REIMBURSEMENT', amount: 700, raisedFor: 'SELF', payeeName: 'Self', requestorId: String(accounts._id), isDeleted: false };
    const approved = await AssetRequest.create({ ...request, requestNumber: 'F-1', status: 'APPROVED' });
    await AssetRequest.create({ ...request, requestNumber: 'F-2', status: 'REQUESTED' });
    await AssetRequest.create({ ...request, requestType: 'TRAINING', requestNumber: 'T-1', status: 'APPROVED' });

    const { data } = await call('GET', '/finance/payout-queue');
    const byRef = Object.fromEntries(data.map((row) => [row.campId, row]));
    assert.deepEqual(Object.keys(byRef).sort(), ['B-1', 'B-2', 'C-1', 'F-1']);
    assert.deepEqual([byRef['C-1'].canPay, byRef['B-1'].canPay, byRef['B-2'].canPay, byRef['F-1'].canPay], [true, true, false, false]);
    assert.match(byRef['B-2'].payBlockedReason, /someone else must pay/);
    assert.equal(byRef['B-2'].balance, 1500);
    assert.equal(byRef['B-1'].accountNumber, '0099');
    assert.equal(byRef['F-1'].payeeName, 'accounts');

    const only = async (query) => (await call('GET', `/finance/payout-queue?${query}`)).data.map((row) => row.campId).sort();
    assert.deepEqual(await only('type=vendor_bill'), ['B-1', 'B-2']);
    assert.deepEqual(await only('type=vendor_bill&status=under_review'), ['B-2']);
    assert.deepEqual(await only('q=f-1'), ['F-1']);
    assert.equal((await call('GET', '/finance/payout-queue?type=salary')).status, 400);
    assert.equal((await call('GET', '/finance/payout-queue', null, 'outsider')).status, 403);
    assert.equal((await call('GET', '/finance/payout-queue', null, 'viewer')).data.some((row) => row.canPay), false);

    // The payment date given in the queue decides the ledger date and year.
    const tomorrow = toPaymentDay(new Date(Date.now() + 2 * 86400000).toISOString());
    const pay = (paymentDate) => call('POST', `/finance/vendor-bills/${payable._id}/pay`, { paidAmount: 2000, transactionId: 'V-1', paymentDate });
    assert.equal((await pay(tomorrow)).status, 400);
    assert.equal((await pay('2026-03-30')).status, 200);
    const processed = await call('POST', `/requests/${approved._id}/process`, { processReference: 'R-1', processAmount: 700, paymentDate: '2026-04-02' }, 'requestmanager');
    assert.equal(processed.status, 200);
    assert.deepEqual((await FinancePayment.find({})).map((r) => [r.paidOn, r.financialYear]).sort(), [['2026-03-30', '2025-26'], ['2026-04-02', '2026-27']]);
    assert.deepEqual(await only('status=paid'), ['B-1', 'F-1']);

    const totals = await call('GET', `/finance/payment-ledger/payee-totals?supplierIds=${supplier._id}`);
    assert.equal(totals.data.payees[0].pan, PAN_B);

    const download = async (query = '') => {
      const res = await fetch(`${base}/finance/payout-queue/export${query}`, { headers: { authorization: `Bearer ${tokens.accounts}` } });
      const sheet = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' }).Sheets['Payout Queue'];
      return XLSX.utils.sheet_to_json(sheet, { defval: '' });
    };
    const money = ['Payee Association', 'PAN Card', 'Bank Account Number', 'IFSC Code', 'Net Amount', 'Paid Amount', 'Balance Amount', 'TDS Rate %', 'TDS Amount', 'Accounts Comment'];
    const headers = async (query) => Object.keys((await download(query))[0]);
    assert.deepEqual(await headers('?type=camp'), ['Camp ID', 'Client Name', 'Division / Therapy', 'Method', 'Camp Date', 'Payee Name', ...money]);
    assert.deepEqual(await headers('?type=vendor_bill'), ['Bill Number', 'Category', 'Bill Date', 'Vendor Name', ...money]);
    assert.deepEqual(await headers('?type=reimbursement'), ['Request Number', 'Client Name', 'Division / Therapy', 'Category', 'Expense Date', 'Payee Name', ...money]);
    const rows = await download();
    assert.deepEqual(Object.keys(rows[0]), ['Reference', 'Client Name', 'Division / Therapy', 'Method / Category', 'Date', 'Payee Name', ...money, 'Type']);
    assert.deepEqual(rows.map((r) => r.Type).sort(), ['Camp', 'Reimbursement', 'Vendor Bill', 'Vendor Bill']);
  });

  test('the queue is paged with whole-queue totals, and the Excel has every row for the dates picked', async () => {
    const worker = await Contact.create({ name: 'Worker A', panNumber: PAN_A, bankName: 'Camp Bank', isDeleted: false });
    const accounts = await User.findOne({ email: 'accounts@tylo.local' });
    // 105 camps: more than the 100 the queue used to stop at, all submitted at the same moment
    await CampOpsCamp.insertMany(Array.from({ length: 105 }, (_, i) => ({
      campId: `C-${i}`, clientName: i % 2 ? 'Beta' : 'Alpha', campaignName: 'ECG', campDate: i < 60 ? '2026-11-30' : '2026-12-01',
      hcwContactId: String(worker._id), campAmount: 100, paidAmount: i === 0 ? 40 : 0, financePaymentStatus: i === 0 ? 'under_review' : 'not_paid',
      submittedToFinanceAt: '2026-12-02T05:00:00.000Z', isDeleted: false,
    })));
    const bill = { vendorName: 'A Traders', totalAmount: 1000, status: 'approved', approvedAt: '2026-12-03T05:00:00.000Z', isDeleted: false };
    await FinanceInvoice.create({ ...bill, billNumber: 'B-1', billDate: '2026-12-15' });
    await FinanceInvoice.create({ ...bill, billNumber: 'B-OLD', billDate: '', invoiceDate: '2026-12-15' });
    await AssetRequest.create({
      requestType: 'REIMBURSEMENT', requestNumber: 'F-1', status: 'APPROVED', amount: 50, raisedFor: 'SELF', payeeName: 'Self',
      requestorId: String(accounts._id), expenseDate: '2026-12-16', approvedAt: '2026-12-03T06:00:00.000Z', isDeleted: false,
    });
    const queue = (query) => call('GET', `/finance/payout-queue?${query}`);

    const seen = [];
    for (const page of [1, 2, 3]) {
      const { data, meta } = await queue(`limit=50&page=${page}`);
      assert.deepEqual([meta.total, meta.pages, meta.page, data.length], [108, 3, page, page === 3 ? 8 : 50]);
      assert.deepEqual(meta.totals, { campCount: 108, unpaidCount: 108, totalPayout: 12550, unpaidPayout: 12510 });
      assert.ok(data.filter((row) => row.payoutType === 'camp').every((row) => row.bankName === 'Camp Bank' && row.payeeName === 'Worker A'));
      seen.push(...data.map((row) => row.campId));
    }
    assert.equal(new Set(seen).size, 108, 'no row repeats or goes missing');
    assert.equal(seen[0], 'F-1');
    assert.equal((await queue('limit=50&page=9')).meta.page, 3);

    const grouped = await queue('type=camp&groupBy=client&limit=50&page=2');
    assert.deepEqual([...new Set(grouped.data.map((row) => row.clientName))], ['Alpha', 'Beta']);
    assert.equal(grouped.meta.groups.Alpha.campCount, 53);
    assert.equal(grouped.meta.groups.Beta.totalPayout, 5200);
    assert.equal((await queue('groupBy=hcw')).meta.groups['A Traders'].campCount, 2);
    assert.equal((await queue('groupBy=constructor')).status, 400);

    const inRange = async (query) => (await queue(query)).meta.total;
    assert.equal(await inRange('dateFrom=2026-12-01'), 48);
    assert.equal(await inRange('dateTo=2026-11-30'), 60);
    assert.equal(await inRange('dateFrom=2026-12-15&dateTo=2026-12-15'), 2);
    assert.equal(await inRange('dateFrom=2026-12-01&dateTo=2026-12-15&q=traders'), 2);
    assert.equal((await queue('dateFrom=15-12-2026')).status, 400);

    const excelRows = async (query) => {
      const res = await fetch(`${base}/finance/payout-queue/export?${query}`, { headers: { authorization: `Bearer ${tokens.accounts}` } });
      return XLSX.utils.sheet_to_json(XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' }).Sheets['Payout Queue'], { defval: '' });
    };
    assert.equal((await excelRows('')).length, 108);
    assert.equal((await excelRows('page=1&limit=10')).length, 108, 'a page never shortens the file');
    const december = await excelRows('dateFrom=2026-12-01&dateTo=2026-12-15');
    assert.equal(december.length, 47);
    assert.ok(december.every((row) => /-12-2026$/.test(row.Date)));
  });

  test('the search finds every row by the names the list shows', async () => {
    const contact = (name, extra = {}) => Contact.create({ name, contactCategory: 'Healthcare Worker', isDeleted: false, ...extra });
    const agency = await contact('Sunrise Care', { resourceType: 'Service Provider', bankName: 'Agency Bank' });
    // 15 camps paid to one agency; only one was saved with the agency's name
    for (let n = 1; n <= 15; n += 1) {
      const worker = await contact(`Staff ${n}`, { serviceProviderContactId: String(agency._id) });
      await makeCamp(`S-${n}`, worker._id, 100, { hcwName: n === 1 ? 'Sunrise Care' : `Staff ${n}` });
    }
    const renamed = await contact('Asha Patil');
    await makeCamp('R-1', renamed._id, 100, { hcwName: 'Asha Old', campaignName: 'ECG', transactionId: 'UTR77' });
    await FinanceInvoice.create({ billNumber: 'B-1', invoiceNumber: 'INV-9', vendorName: 'A Traders', totalAmount: 10, status: 'approved', isDeleted: false });
    await AssetRequest.create({
      requestType: 'REIMBURSEMENT', requestNumber: 'F-1', status: 'APPROVED', amount: 50, raisedFor: 'OTHER', raisedForContactId: String(renamed._id), isDeleted: false,
    });
    const search = (q, more = '') => call('GET', `/finance/payout-queue?q=${encodeURIComponent(q)}${more}`);
    const refs = async (q, more) => (await search(q, more)).data.map((row) => row.campId).sort();

    const agencyRows = await search('sunrise');
    assert.equal(agencyRows.meta.total, 15);
    assert.deepEqual([agencyRows.meta.totals.campCount, agencyRows.meta.totals.totalPayout], [15, 1500]);
    assert.ok(agencyRows.data.every((row) => row.payeeName === 'Sunrise Care' && row.bankName === 'Agency Bank'));
    const second = await search('care  SUNRISE', '&limit=10&page=2&groupBy=hcw');
    assert.deepEqual([second.meta.total, second.data.length, second.meta.groups['Sunrise Care'].campCount], [15, 5, 15]);

    assert.deepEqual(await refs('asha patil'), ['F-1', 'R-1'], 'the live name, on camps and reimbursements');
    assert.deepEqual(await refs('asha old'), ['R-1'], 'the name saved on the camp still works');
    assert.deepEqual(await refs('patil ecg'), ['R-1'], 'words from different columns');
    assert.deepEqual(await refs('utr77'), ['R-1']);
    assert.deepEqual(await refs('inv-9'), ['B-1']);
    assert.deepEqual(await refs('asha', '&type=reimbursement'), ['F-1']);
    assert.deepEqual(await refs('sunrise (x'), []);

    const res = await fetch(`${base}/finance/payout-queue/export?q=sunrise`, { headers: { authorization: `Bearer ${tokens.accounts}` } });
    const sheet = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' }).Sheets['Payout Queue'];
    assert.equal(XLSX.utils.sheet_to_json(sheet).length, 15, 'the download matches the search');
  });

  test('the download shows who each payee is and their PAN, masked for view-only users', async () => {
    const contact = (name, resourceType, extra = {}) => Contact.create({ name, resourceType, contactCategory: 'Healthcare Worker', panNumber: PAN_A, isDeleted: false, ...extra });
    const agency = await contact('Agency', 'Service Provider', { panNumber: 'pqrsx 5678 k' });
    await makeCamp('FULL', (await contact('Full', 'Full-Time'))._id, 1);
    await makeCamp('SOLO', (await contact('Solo', 'Individual'))._id, 1);
    await makeCamp('AGENCY', (await contact('Staff', 'Individual', { serviceProviderContactId: String(agency._id) }))._id, 1);
    await makeCamp('OTHER', (await contact('Other', 'Consultant', { panNumber: '' }))._id, 1);
    await makeCamp('UNKNOWN', '', 1, { hcwName: 'Not in directory' });
    const supplier = await LogisticsSupplier.create({ name: 'Supplier', panCard: PAN_B, isDeleted: false });
    await FinanceInvoice.create({ billNumber: 'BILL', vendorName: 'Supplier', vendorMasterId: String(supplier._id), totalAmount: 1, status: 'approved', isDeleted: false });

    const sheet = async (as) => {
      const res = await fetch(`${base}/finance/payout-queue/export`, { headers: { authorization: `Bearer ${tokens[as]}` } });
      const rows = XLSX.utils.sheet_to_json(XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' }).Sheets['Payout Queue'], { defval: '' });
      return Object.fromEntries(rows.map((row) => [row.Reference, [row['Payee Association'], row['PAN Card']]]));
    };
    assert.deepEqual(await sheet('accounts'), {
      FULL: ['Full Timer', PAN_A], SOLO: ['Individual', PAN_A], AGENCY: ['Service Provider', PAN_B],
      OTHER: ['Others', ''], UNKNOWN: ['', ''], BILL: ['Others', PAN_B],
    });
    assert.deepEqual((await sheet('viewer')).FULL, ['Full Timer', 'XXXXXX234F']);
    const { data } = await call('GET', '/finance/payout-queue');
    assert.equal(data.some((row) => 'panNumber' in row), false, 'the page itself never sends a PAN');
  });

  test('the older invoice payment address also needs the Pay permission', async () => {
    await token('editor', ['finance:read', 'finance:write']);
    const bill = await FinanceInvoice.create({ billNumber: 'B-1', vendorName: 'A', totalAmount: 100, status: 'approved', isDeleted: false });
    const body = { paidAmount: 100, transactionId: 'V-1' };
    assert.equal((await call('POST', `/finance/invoices/${bill._id}/pay`, body, 'editor')).status, 403);
    assert.equal((await call('POST', `/finance/invoices/${bill._id}/pay`, body)).status, 200);
  });
}
