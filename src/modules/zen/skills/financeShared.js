/** Shared vocabulary and formatting for the Finance One skills. */
import { zenAccess } from './readOnlyData.js';

export const PAYOUT_STATUS_LABELS = { not_paid: 'Not Paid', under_review: 'Under Review', paid: 'Payment Completed' };
export const PAYOUT_VALIDATION_LABELS = {
  payment_not_checked: 'Validation Pending',
  payment_confirmed: 'Validation Completed',
  payment_hold: 'Payment On Hold',
};
export const VENDOR_BILL_LABELS = {
  draft: 'Draft',
  submitted: 'Submitted',
  under_verification: 'Under verification',
  verified: 'Verified',
  approved: 'Approved',
  rejected: 'Rejected',
  partially_paid: 'Partially paid',
  paid: 'Paid',
  cancelled: 'Cancelled',
};
export const COMMERCIAL_TYPE_LABELS = {
  client_invoice: 'Client invoice',
  bill_of_supply: 'Bill of supply',
  proforma: 'Proforma',
  purchase_order: 'Purchase order',
  credit_note: 'Credit note',
  debit_note: 'Debit note',
  delivery_challan: 'Delivery challan',
  quotation: 'Quotation',
};
/** Client billing documents that carry money owed to Tylo. */
export const RECEIVABLE_TYPES = ['client_invoice', 'bill_of_supply'];
export const SETTLED_PAYMENT_STATUSES = new Set(['Paid', 'Adjusted', 'Refunded']);
export const ISSUED_STATUSES = new Set(['Issued', 'Uploaded']);

/** ₹1,23,456 (Indian grouping, no paise unless needed). */
export function inr(value) {
  const n = Math.round((Number(value) || 0) * 100) / 100;
  return `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

export function todayIso(now = new Date()) {
  const pad = (x) => String(x).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Date-ish value → YYYY-MM-DD for comparison, or '' if unknown. */
export function isoDay(value) {
  if (!value) return '';
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '' : todayIso(d);
}

/** Mirrors Finance One's canRead: finance:read or finance:write. */
export function canReadFinance({ permissions }) {
  const { PERMISSIONS, hasPermission } = zenAccess;
  return hasPermission(permissions, PERMISSIONS.FINANCE_READ) || hasPermission(permissions, PERMISSIONS.FINANCE_WRITE);
}

export const FINANCE_FORBIDDEN_TEXT =
  'You don’t have access to Finance One, so I can’t look up invoices or payouts for you. Ask your admin if you need it.';
