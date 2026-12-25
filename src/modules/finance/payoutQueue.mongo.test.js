import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient, ObjectId } from 'mongodb';
import { configurePersistence } from '../../store/persistence.js';
import { PERMISSIONS } from '../../config/constants.js';
import { payoutQueuePage, reimbursementSource, vendorBillSource } from './payoutQueue.service.js';

let server;
let client;
let db;
const finds = [];
const actor = { user: { _id: 'accounts' }, permissions: new Set([PERMISSIONS.ALL]) };
const sources = (query = {}) => [vendorBillSource(query, actor), reimbursementSource(query, actor)];
const bill = (n, extra = {}) => ({
  _id: `bill-${n}`, billNumber: `B-${n}`, vendorName: 'A Traders', totalAmount: 100, paidAmount: 0, status: 'approved',
  approvedAt: `2026-12-0${n}T05:00:00.000Z`, contactId: 'vendor', isDeleted: false, ...extra,
});

test.before(async () => {
  server = await MongoMemoryServer.create();
  client = new MongoClient(server.getUri(), { monitorCommands: true });
  await client.connect();
  client.on('commandStarted', ({ commandName, command }) => {
    if (commandName === 'find') finds.push(command);
  });
});
test.after(async () => {
  await client?.close();
  await server?.stop();
});
test.beforeEach(async () => {
  db = client.db(`payout_queue_${new ObjectId()}`);
  configurePersistence({ backend: 'mongo', db });
  await db.collection('tylo_contacts').insertMany([
    { _id: 'vendor', name: 'A Traders', bankName: 'Vendor Bank', isDeleted: false },
    { _id: 'person', name: 'Live Name', bankName: 'Person Bank', isDeleted: false },
  ]);
  finds.length = 0;
});

test('a page reads full details only for its own rows, and totals still cover the whole queue', async () => {
  await db.collection('tylo_finance_invoices').insertMany([1, 2, 3, 4, 5].map((n) => bill(n, { paidAmount: n === 1 ? 30 : 0 })));
  const { rows, meta } = await payoutQueuePage(sources(), { page: 1, limit: 2 });
  assert.deepEqual(rows.map((row) => [row.campId, row.bankName]), [['B-5', 'Vendor Bank'], ['B-4', 'Vendor Bank']]);
  assert.deepEqual([meta.total, meta.pages, meta.totals], [5, 3, { campCount: 5, unpaidCount: 5, totalPayout: 500, unpaidPayout: 470 }]);

  const billReads = finds.filter((command) => command.find === 'tylo_finance_invoices');
  assert.equal(billReads.length, 2);
  const [whole, page] = billReads;
  assert.equal('billNumber' in whole.projection, false, 'the whole-queue read stays small');
  assert.deepEqual(page.filter.$and[1]._id.$in.filter((id) => typeof id === 'string').sort(), ['bill-4', 'bill-5']);
});

test('an older record whose id is stored as an ObjectId still shows', async () => {
  const id = new ObjectId();
  await db.collection('tylo_finance_invoices').insertMany([bill(1), bill(2, { _id: id, approvedAt: new Date('2026-12-02T05:00:00.000Z') })]);
  const { rows } = await payoutQueuePage(sources(), { page: 1, limit: 10 });
  assert.deepEqual(rows.map((row) => row._id), [String(id), 'bill-1']);
});

test('a record removed while the page loads is left out', async () => {
  await db.collection('tylo_finance_invoices').insertMany([bill(1), bill(2)]);
  const [bills, requests] = sources();
  const removing = {
    ...bills,
    toSummaries: async (docs) => {
      await db.collection('tylo_finance_invoices').updateOne({ _id: 'bill-2' }, { $set: { isDeleted: true } });
      return bills.toSummaries(docs);
    },
  };
  const { rows } = await payoutQueuePage([removing, requests], { page: 1, limit: 10 });
  assert.deepEqual(rows.map((row) => row.campId), ['B-1']);
});

test('payee groups use the live contact name and match the rows and the download', async () => {
  await db.collection('tylo_asset_requests').insertOne({
    _id: 'request-1', requestType: 'REIMBURSEMENT', requestNumber: 'F-1', status: 'APPROVED', amount: 50.5, raisedFor: 'OTHER',
    raisedForContactId: 'person', approvedAt: '2026-12-03T05:00:00.000Z', isDeleted: false,
  });
  await db.collection('tylo_finance_invoices').insertMany([bill(1), bill(2, { status: 'paid' })]);
  const { rows, meta } = await payoutQueuePage(sources(), { page: 1, limit: 10, groupBy: 'hcw' });
  assert.deepEqual(rows.map((row) => row.payeeName), ['A Traders', 'A Traders', 'Live Name']);
  assert.deepEqual(meta.groups['Live Name'], { campCount: 1, unpaidCount: 1, totalPayout: 50.5, unpaidPayout: 50.5 });
  assert.deepEqual(meta.groups['A Traders'], { campCount: 2, unpaidCount: 1, totalPayout: 200, unpaidPayout: 100 });

  const download = await payoutQueuePage(sources(), { groupBy: 'hcw' });
  assert.deepEqual(download.rows, rows);
  assert.deepEqual(download.meta.totals, meta.totals);
});
