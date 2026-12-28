import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { errorHandler } from '../middleware/error.js';
import { clearPersistenceCache } from '../store/persistence.js';
import { User } from '../modules/users/user.model.js';
import { Contact } from '../modules/contacts/contact.model.js';
import { Asset } from '../modules/assets/asset.model.js';
import { AssetRequest } from '../modules/assetRequests/assetRequest.model.js';
import { Agreement } from '../modules/agreements/agreement.model.js';
import { CampOpsClientMaster } from '../modules/campOps/campOps.model.js';
import { FinanceCommercialDocument, FinanceInvoice } from '../modules/finance/finance.model.js';
import {
  LogisticsExpenseCategory, LogisticsInOutEntry, LogisticsStockItem, LogisticsWarehouse,
} from '../modules/logistics/logistics.model.js';
import assetRoutes from '../modules/assets/asset.routes.js';
import assetRequestRoutes from '../modules/assetRequests/assetRequest.routes.js';
import agreementRoutes from '../modules/agreements/agreement.routes.js';
import campOpsRoutes from '../modules/campOps/campOps.routes.js';
import financeRoutes from '../modules/finance/finance.routes.js';
import logisticsRoutes from '../modules/logistics/logistics.routes.js';
import userRoutes from '../modules/users/user.routes.js';
import { applyTextSearch } from './textSearch.js';

/** Every list search, run on both storage backends (see textSearch.*.test.js). */
export function runTextSearchSuite({ connect }) {
  let server = null;
  let base = '';
  let token = '';
  let admin = null;

  async function list(url) {
    const res = await fetch(`${base}${url}`, { headers: { authorization: `Bearer ${token}` } });
    const body = await res.json();
    assert.equal(res.status, 200, `${url}: ${JSON.stringify(body)}`);
    return body;
  }
  const total = async (url, q) => (await list(`${url}${url.includes('?') ? '&' : '?'}q=${encodeURIComponent(q)}`)).meta.total;
  const many = (count, make) => Promise.all(Array.from({ length: count }, (_, i) => make(i)));

  test.before(async () => {
    clearPersistenceCache();
    await connect();
    admin = await User.create({
      email: 'admin@tylo.local', username: 'admin@tylo.local', fullName: 'Meera Rao', passwordHash: 'x',
      isActive: true, tokenVersion: 0, roleIds: [], systemRole: 'Super Admin', grantedPermissions: ['*'],
    });
    token = jwt.sign({ sub: String(admin._id), email: admin.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
    const app = express();
    app.use(express.json());
    app.use('/assets', assetRoutes);
    app.use('/asset-requests', assetRequestRoutes);
    app.use('/agreements', agreementRoutes);
    app.use('/camp-ops', campOpsRoutes);
    app.use('/finance', financeRoutes);
    app.use('/logistics', logisticsRoutes);
    app.use('/users', userRoutes);
    app.use(errorHandler);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  test.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    clearPersistenceCache();
  });

  test('a search never replaces the conditions already on the list', () => {
    const filter = { $or: [{ clientId: 'c1' }], $and: [{ archivedAt: null }] };
    applyTextSearch(filter, 'ravi (mumbai)', ['name', 'city']);
    assert.deepEqual(filter.$or, [{ clientId: 'c1' }]);
    assert.equal(filter.$and.length, 3);
    assert.equal(applyTextSearch({}, '  ', ['name']).$or, undefined);
  });

  test('goods in and out: product, recipient, vendor and city as the list shows them', async () => {
    await many(15, (i) => LogisticsInOutEntry.create({
      entryType: 'Outward', uniqueKey: `TXN-${i}`, productName: 'Glucose Strips', recipientName: 'Ravi Kumar',
      city: 'Nashik', awbNumber: `AWB${i}`, dispatchStatus: 'Open', transactionDate: '2026-12-01',
    }));
    await LogisticsInOutEntry.create({ entryType: 'Inward', uniqueKey: 'TXN-V', productName: 'Gloves', vendor: 'Medico Supplies' });
    for (const q of ['glucose', 'Ravi', 'nashik', 'kumar strips']) assert.equal(await total('/logistics/in-out?entryType=Outward', q), 15, q);
    assert.equal(await total('/logistics/in-out?entryType=Inward', 'medico'), 1);
    assert.equal(await total('/logistics/in-out', 'ravi medico'), 0);
    await list('/logistics/in-out/pods?q=ravi%20nashik');
  });

  test('requests: the requestor, people and products named on them', async () => {
    const contact = await Contact.create({ name: 'Sunita Patil', city: 'Pune' });
    await many(12, (i) => AssetRequest.create({
      requestNumber: `REQ-${i}`, requestType: 'LOGISTICS', status: 'APPROVED', requestorId: admin._id,
      toContactId: contact._id, logisticsProducts: [{ productName: 'ECG Machine', qty: 1 }],
    }));
    for (const q of ['Meera', 'sunita', 'pune ecg', 'goods issuance']) assert.equal(await total('/asset-requests', q), 12, q);
    assert.equal(await total('/asset-requests', 'training'), 0);
  });

  test('assets: custodian, custody and special characters', async () => {
    await many(3, (i) => Asset.create({ serialNumber: `SN(${i}`, deviceNameSnapshot: 'BMD Scanner', custodianName: 'Anil Joshi', custody: 'HCW' }));
    assert.equal(await total('/assets', 'anil'), 3);
    assert.equal(await total('/assets', 'joshi scanner'), 3);
    assert.equal(await total('/assets', 'SN(1'), 1);
  });

  test('stock is found by its warehouse', async () => {
    const warehouse = await LogisticsWarehouse.create({ name: 'Goregaon Store', code: 'WH1' });
    await many(4, (i) => LogisticsStockItem.create({ name: 'Lancets', sku: `L${i}`, warehouseId: warehouse._id }));
    assert.equal(await total('/logistics/inventory', 'goregaon lancets'), 4);
  });

  test('words from different columns find the row', async () => {
    await FinanceCommercialDocument.create({ documentType: 'proforma', documentNumber: 'PI-9', recipientName: 'Intas', projectName: 'Bone Health' });
    await FinanceInvoice.create({ invoiceKey: 'VB-1', billNumber: 'B77', vendorName: 'Medico Supplies', expenseCategory: 'Travel', status: 'submitted' });
    await Agreement.create({ agreementNumber: 'AG-5', title: 'Device Lease', partyName: 'Anil Joshi', status: 'DRAFT' });
    await CampOpsClientMaster.create({ clientId: 'c1', clientName: 'Intas', programName: 'Ortho', campName: 'BMD' });
    assert.equal(await total('/finance/proformas', 'intas bone'), 1);
    assert.equal(await total('/agreements', 'lease anil'), 1);
    assert.equal(await total('/camp-ops/client-masters', 'intas bmd'), 1);
  });

  test('lists searched on the page are loaded in full', async () => {
    await many(130, (i) => User.create({ email: `u${i}@tylo.local`, username: `u${i}`, fullName: `User ${i}`, isActive: true, roleIds: [] }));
    await many(130, (i) => LogisticsExpenseCategory.create({ name: `Category ${i}`, code: `EC${i}` }));
    assert.equal((await list('/users?limit=2000')).data.length, 131);
    const categories = await list('/logistics/expense-categories?limit=500');
    assert.equal(categories.data.length, categories.meta.total);
  });
}
