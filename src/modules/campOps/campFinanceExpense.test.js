import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CAMP_FINANCE_EXPENSE_CATEGORY,
  CAMP_FINANCE_EXPENSE_CATEGORY_CODE,
  CAMP_FINANCE_EXPENSE_SUB_CATEGORY,
  CAMP_FINANCE_EXPENSE_SUB_CATEGORY_CODE,
  campFinanceExpenseDefaults,
  resolveCampFinanceExpenseMaster,
} from './campFinanceExpense.js';

describe('campFinanceExpense (FIN-15)', () => {
  it('exports stable codes and fallback display names', () => {
    assert.equal(CAMP_FINANCE_EXPENSE_CATEGORY_CODE, 'HCO');
    assert.equal(CAMP_FINANCE_EXPENSE_SUB_CATEGORY_CODE, 'COHV');
    const defaults = campFinanceExpenseDefaults();
    assert.equal(defaults.expenseCategoryCode, 'HCO');
    assert.equal(defaults.expenseSubCategoryCode, 'COHV');
    assert.equal(defaults.expenseCategory, CAMP_FINANCE_EXPENSE_CATEGORY);
    assert.equal(defaults.expenseSubCategory, CAMP_FINANCE_EXPENSE_SUB_CATEGORY);
  });

  it('resolves by stable codes and stamps live master names (rename-safe)', async () => {
    const resolved = await resolveCampFinanceExpenseMaster({
      findCategory: async ({ code }) => {
        assert.equal(code, 'HCO');
        return { _id: 'cat1', code: 'HCO', name: 'HCO Renamed Ops' };
      },
      findSubCategory: async ({ code, categoryId }) => {
        assert.equal(code, 'COHV');
        assert.equal(categoryId, 'cat1');
        return { _id: 'sub1', code: 'COHV', name: 'Camp Visits Renamed' };
      },
    });
    assert.equal(resolved.expenseCategory, 'HCO Renamed Ops');
    assert.equal(resolved.expenseSubCategory, 'Camp Visits Renamed');
    assert.equal(resolved.expenseSubCategoryId, 'sub1');
    assert.equal(resolved.expenseCategoryCode, 'HCO');
    assert.equal(resolved.expenseSubCategoryCode, 'COHV');
    assert.equal(resolved.resolvedByCode, true);
  });

  it('falls back to legacy names when master missing', async () => {
    const resolved = await resolveCampFinanceExpenseMaster({
      findCategory: async () => null,
      findSubCategory: async () => null,
    });
    assert.equal(resolved.expenseCategory, CAMP_FINANCE_EXPENSE_CATEGORY);
    assert.equal(resolved.expenseSubCategory, CAMP_FINANCE_EXPENSE_SUB_CATEGORY);
    assert.equal(resolved.expenseSubCategoryId, null);
  });
});
