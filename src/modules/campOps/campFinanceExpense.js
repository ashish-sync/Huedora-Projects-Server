/**
 * Camp Financial-tab → Expense Master mapping (FIN-15).
 * Resolve by stable codes so renaming Expense Master display names does not break submit.
 * Live master names are stamped onto the camp for reporting; codes are the lookup key.
 */

import {
  LogisticsExpenseCategory,
  LogisticsExpenseSubCategory,
} from '../logistics/logistics.model.js';

/** Stable Expense Category code (seed: Healthcare Operations). */
export const CAMP_FINANCE_EXPENSE_CATEGORY_CODE = 'HCO';

/** Stable Expense Sub-Category code (Camp Operations & Home Visits). */
export const CAMP_FINANCE_EXPENSE_SUB_CATEGORY_CODE = 'COHV';

/** Fallback display names when master rows are missing (empty / unseeded DB). */
export const CAMP_FINANCE_EXPENSE_CATEGORY = 'Healthcare Operations';
export const CAMP_FINANCE_EXPENSE_SUB_CATEGORY = 'Camp Operations & Home Visits';

export function campFinanceExpenseDefaults() {
  return {
    expenseCategoryCode: CAMP_FINANCE_EXPENSE_CATEGORY_CODE,
    expenseSubCategoryCode: CAMP_FINANCE_EXPENSE_SUB_CATEGORY_CODE,
    expenseCategory: CAMP_FINANCE_EXPENSE_CATEGORY,
    expenseSubCategory: CAMP_FINANCE_EXPENSE_SUB_CATEGORY,
  };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolve Camp finance Expense Master pair by stable codes (name fallback for legacy rows).
 * Does not mutate master records. Returns live names when found.
 *
 * @param {object} [deps] - optional injectable finders for unit tests
 */
export async function resolveCampFinanceExpenseMaster(deps = {}) {
  const findCategory =
    deps.findCategory ||
    (async ({ code, name }) => {
      const byCode = await LogisticsExpenseCategory.findOne({
        isDeleted: false,
        isActive: true,
        code: String(code || '').toUpperCase(),
      });
      if (byCode) return byCode;
      if (!name) return null;
      return LogisticsExpenseCategory.findOne({
        isDeleted: false,
        isActive: true,
        name: new RegExp(`^${escapeRegExp(name)}$`, 'i'),
      });
    });

  const findSubCategory =
    deps.findSubCategory ||
    (async ({ categoryId, code, name, categoryName }) => {
      if (categoryId && code) {
        const byCode = await LogisticsExpenseSubCategory.findOne({
          isDeleted: false,
          isActive: true,
          categoryId,
          code: String(code || '').toUpperCase(),
        });
        if (byCode) return byCode;
      }
      if (code) {
        const byCodeAny = await LogisticsExpenseSubCategory.findOne({
          isDeleted: false,
          isActive: true,
          code: String(code || '').toUpperCase(),
        });
        if (byCodeAny) return byCodeAny;
      }
      if (!name) return null;
      const filter = {
        isDeleted: false,
        isActive: true,
        name: new RegExp(`^${escapeRegExp(name)}$`, 'i'),
      };
      if (categoryId) filter.categoryId = categoryId;
      else if (categoryName) filter.categoryName = new RegExp(`^${escapeRegExp(categoryName)}$`, 'i');
      return LogisticsExpenseSubCategory.findOne(filter);
    });

  const category = await findCategory({
    code: CAMP_FINANCE_EXPENSE_CATEGORY_CODE,
    name: CAMP_FINANCE_EXPENSE_CATEGORY,
  });

  let sub = await findSubCategory({
    categoryId: category?._id || null,
    code: CAMP_FINANCE_EXPENSE_SUB_CATEGORY_CODE,
    name: CAMP_FINANCE_EXPENSE_SUB_CATEGORY,
    categoryName: category?.name || CAMP_FINANCE_EXPENSE_CATEGORY,
  });

  // Legacy rows: backfill COHV code only — never rename user-configured master text
  const backfill =
    deps.backfillSubCode ||
    (async (row) => {
      if (!row || row.code) return row;
      row.code = CAMP_FINANCE_EXPENSE_SUB_CATEGORY_CODE;
      if (typeof row.save === 'function') await row.save();
      return row;
    });
  if (sub && !String(sub.code || '').trim()) {
    sub = (await backfill(sub)) || sub;
  }

  return {
    expenseCategoryCode: CAMP_FINANCE_EXPENSE_CATEGORY_CODE,
    expenseSubCategoryCode: CAMP_FINANCE_EXPENSE_SUB_CATEGORY_CODE,
    expenseCategory: category?.name || CAMP_FINANCE_EXPENSE_CATEGORY,
    expenseSubCategory: sub?.name || CAMP_FINANCE_EXPENSE_SUB_CATEGORY,
    expenseSubCategoryId: sub?._id || null,
    categoryId: category?._id || null,
    resolvedByCode: Boolean(
      category &&
        sub &&
        String(category.code || '').toUpperCase() === CAMP_FINANCE_EXPENSE_CATEGORY_CODE
    ),
  };
}
