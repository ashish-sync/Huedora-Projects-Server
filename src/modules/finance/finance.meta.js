/**
 * Finance One meta builders (W2 FIN-01 / FIN-04).
 * Documents expense dual-boundary and exposes vendor-bill workflow for Client.
 */

import {
  EXPENSE_CATEGORIES,
  EXPENSE_STATUSES,
  INVOICE_STATUSES,
  PAYMENT_MODES,
} from './finance.constants.js';
import { DOCUMENT_NUMBER_STANDARDS } from './documentNumbering.js';
import {
  VENDOR_BILL_STATUSES,
  VENDOR_BILL_STATUS_LABELS,
  VENDOR_BILL_EDITABLE_STATUSES,
  VENDOR_BILL_PAYABLE_STATUSES,
  VENDOR_BILL_ACTIVE_STATUSES,
  VENDOR_BILL_ALLOWED_TRANSITIONS,
} from './vendorBill.constants.js';

/**
 * FIN-01 boundary:
 * - financeExpenseCategories → Finance One expense lines + picklist `finance.category`
 * - movementExpenseMaster → Logistics Expense Master (vendor bills, camps, asset requests)
 */
export const EXPENSE_SOURCE_OF_TRUTH = Object.freeze({
  financeExpenseCategories: {
    source: 'finance.constants.EXPENSE_CATEGORIES',
    endpoint: '/finance/meta',
    usedBy: ['Finance One expenses', 'picklist finance.category'],
  },
  movementExpenseMaster: {
    source: 'logistics_expense_categories / sub_categories (DB)',
    endpoint: '/logistics/expense-master',
    usedBy: ['Vendor bills', 'Camp finance', 'Request One reimbursement'],
    stableCodes: { campCategory: 'HCO', campSubCategory: 'COHV' },
  },
});

export function buildFinanceMeta() {
  return {
    version: 'finance-meta-w2',
    expenseCategories: EXPENSE_CATEGORIES,
    expenseStatuses: EXPENSE_STATUSES,
    invoiceStatuses: INVOICE_STATUSES,
    paymentModes: PAYMENT_MODES,
    documentNumberStandards: DOCUMENT_NUMBER_STANDARDS,
    documentNumberFormat: 'PREFIXFY/MM/SEQ',
    expenseSourceOfTruth: EXPENSE_SOURCE_OF_TRUTH,
    vendorBill: {
      statuses: VENDOR_BILL_STATUSES,
      statusLabels: VENDOR_BILL_STATUS_LABELS,
      editableStatuses: [...VENDOR_BILL_EDITABLE_STATUSES],
      payableStatuses: [...VENDOR_BILL_PAYABLE_STATUSES],
      activeStatuses: [...VENDOR_BILL_ACTIVE_STATUSES],
      allowedTransitions: VENDOR_BILL_ALLOWED_TRANSITIONS,
    },
  };
}
