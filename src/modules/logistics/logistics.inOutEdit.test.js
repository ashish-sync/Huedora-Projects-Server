import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configurePersistence } from '../../store/persistence.js';
import { LogisticsInOutEntry, LogisticsStockItem } from './logistics.model.js';
import { inOutInventoryForTests } from './logistics.routes.js';

const { applyInventoryUpdate, reverseInventoryUpdate, reapplyInventoryAfterEdit } = inOutInventoryForTests;
const actor = { _id: 'u1', email: 'ops@example.test' };

function tempPersist() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-inout-edit-'));
  configurePersistence({ backend: 'file', dataDirectory: dir });
}

async function onHand() {
  const rows = await LogisticsStockItem.find({ isDeleted: false, productId: 'p1', warehouseId: 'w1' });
  return rows.reduce((sum, r) => sum + (Number(r.quantity) || 0), 0);
}

const base = {
  productId: 'p1',
  productName: 'Glucose Strips',
  productType: 'Consumable',
  warehouseId: 'w1',
  sourceWarehouseId: 'w1',
  trackingKind: 'None',
  status: 'Available',
  isDeleted: false,
};

async function editQty(row, qty) {
  const before = row.toObject ? row.toObject() : { ...row };
  row.qty = qty;
  await reapplyInventoryAfterEdit(row, before, actor);
  await row.save();
}

test('editing goods receipt / issue quantity moves stock by the difference; delete reverses', async () => {
  tempPersist();
  const receipt = await LogisticsInOutEntry.create({ ...base, entryType: 'Inward', qty: 10, uniqueKey: 'IN-1' });
  await applyInventoryUpdate(receipt, actor);
  assert.equal(await onHand(), 10);

  await editQty(receipt, 6);
  assert.equal(await onHand(), 6, 'receipt edited 10 → 6');

  const issue = await LogisticsInOutEntry.create({ ...base, entryType: 'Outward', qty: 4, uniqueKey: 'OUT-1' });
  await applyInventoryUpdate(issue, actor);
  assert.equal(await onHand(), 2);

  await editQty(issue, 5);
  assert.equal(await onHand(), 1, 'issue edited 4 → 5');

  await assert.rejects(() => editQty(issue, 50), /Insufficient available stock/);
  assert.equal(await onHand(), 1, 'failed edit leaves stock unchanged');

  await reverseInventoryUpdate(issue, actor);
  assert.equal(await onHand(), 6, 'deleting the issue returns its 5 to stock');
});
