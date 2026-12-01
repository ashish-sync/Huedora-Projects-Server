import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildFinanceMeta, EXPENSE_SOURCE_OF_TRUTH } from './finance.meta.js';
import { EXPENSE_CATEGORIES } from './finance.constants.js';
import {
  VENDOR_BILL_STATUSES,
  VENDOR_BILL_ALLOWED_TRANSITIONS,
  assertVendorBillTransition,
} from './vendorBill.constants.js';
import {
  buildCommercialMeta,
  ageingLabelForDays,
  COMMERCIAL_AGEING_POLICY,
} from './financeCommercial.meta.js';
import { COMMERCIAL_STATUS_BY_TYPE } from './financeCommercial.service.js';

describe('finance.meta (W2 FIN-01 / FIN-04)', () => {
  it('documents dual expense SoT and exposes Finance categories', () => {
    const meta = buildFinanceMeta();
    assert.deepEqual(meta.expenseCategories, EXPENSE_CATEGORIES);
    assert.equal(
      meta.expenseSourceOfTruth.movementExpenseMaster.stableCodes.campCategory,
      'HCO'
    );
    assert.ok(EXPENSE_SOURCE_OF_TRUTH.financeExpenseCategories.endpoint);
  });

  it('exposes vendor bill statuses and transitions matching assertVendorBillTransition', () => {
    const meta = buildFinanceMeta();
    assert.deepEqual(meta.vendorBill.statuses, VENDOR_BILL_STATUSES);
    assert.deepEqual(meta.vendorBill.allowedTransitions, VENDOR_BILL_ALLOWED_TRANSITIONS);
    assert.doesNotThrow(() => assertVendorBillTransition('draft', 'submitted'));
    assert.throws(() => assertVendorBillTransition('paid', 'draft'));
  });
});

describe('financeCommercial.meta (W2 FIN-02)', () => {
  it('exposes commercialStatusByType and 30D ageing policy', () => {
    const meta = buildCommercialMeta();
    assert.deepEqual(meta.commercialStatusByType, COMMERCIAL_STATUS_BY_TYPE);
    assert.equal(meta.ageing.unpaidUnderMaxDays, 30);
    assert.equal(ageingLabelForDays(0), COMMERCIAL_AGEING_POLICY.underLabel);
    assert.equal(ageingLabelForDays(30), COMMERCIAL_AGEING_POLICY.underLabel);
    assert.equal(ageingLabelForDays(31), COMMERCIAL_AGEING_POLICY.overLabel);
  });
});
