import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configurePersistence } from '../../store/persistence.js';
import { LogisticsInOutEntry, LogisticsLedgerEntry, LogisticsStockItem } from './logistics.model.js';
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

test('a partly issued receipt can be reduced, but not below what has already gone out', async () => {
  for (const lot of [{ trackingKind: 'None' }, { trackingKind: 'Batch', batchNumber: 'B-7', expiryDate: '2028-01-31' }]) {
    tempPersist();
    const receipt = await LogisticsInOutEntry.create({ ...base, ...lot, entryType: 'Inward', qty: 1000, perUnitCost: 2, uniqueKey: 'IN-2' });
    await applyInventoryUpdate(receipt, actor);
    const issue = await LogisticsInOutEntry.create({ ...base, ...lot, entryType: 'Outward', qty: 100, uniqueKey: 'OUT-2' });
    await applyInventoryUpdate(issue, actor);
    assert.equal(await onHand(), 900);

    // The reported case: 1000 received, 100 issued, receipt corrected to 950
    await editQty(receipt, 950);
    assert.equal(await onHand(), 850);

    await editQty(receipt, 1200);
    assert.equal(await onHand(), 1100, 'increase still works');

    // Cost-only edit leaves the quantity alone
    const before = receipt.toObject ? receipt.toObject() : { ...receipt };
    receipt.perUnitCost = 3;
    await reapplyInventoryAfterEdit(receipt, before, actor);
    await receipt.save();
    assert.equal(await onHand(), 1100);

    const ledger = await LogisticsLedgerEntry.find({ referenceId: String(receipt._id) });
    assert.equal(ledger.reduce((sum, r) => sum + r.quantityDelta, 0), 1200, 'ledger nets to the edited receipt');

    // Exactly what was issued is the floor
    const tooLow = await LogisticsInOutEntry.findOne({ _id: receipt._id });
    await assert.rejects(() => editQty(tooLow, 99), /100 of the 1200 received have already left stock, so the quantity must be at least 100/);
    assert.equal(await onHand(), 1100, 'refused edit changes no stock');
    assert.equal((await LogisticsInOutEntry.findOne({ _id: receipt._id })).qty, 1200, 'refused edit is not saved');

    await editQty(receipt, 100);
    assert.equal(await onHand(), 0);

    // Deleting a partly issued receipt is still refused until the issue is removed
    await assert.rejects(() => reverseInventoryUpdate(receipt, actor), /Insufficient available stock/);
    await reverseInventoryUpdate(issue, actor);
    await issue.save({ clearKeys: ['inventoryAppliedAt'] });
    await reverseInventoryUpdate(receipt, actor);
    assert.equal(await onHand(), 0);
  }
});

test('moving a partly issued receipt to another batch is still refused', async () => {
  tempPersist();
  const lot = { trackingKind: 'Batch', batchNumber: 'B-1' };
  const receipt = await LogisticsInOutEntry.create({ ...base, ...lot, entryType: 'Inward', qty: 10, uniqueKey: 'IN-3' });
  await applyInventoryUpdate(receipt, actor);
  const issue = await LogisticsInOutEntry.create({ ...base, ...lot, entryType: 'Outward', qty: 4, uniqueKey: 'OUT-3' });
  await applyInventoryUpdate(issue, actor);

  const before = receipt.toObject ? receipt.toObject() : { ...receipt };
  receipt.batchNumber = 'B-2';
  await assert.rejects(() => reapplyInventoryAfterEdit(receipt, before, actor), /Insufficient available stock/);
  assert.equal(await onHand(), 6);
});
