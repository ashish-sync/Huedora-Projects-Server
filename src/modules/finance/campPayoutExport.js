import { formatDate } from '../../utils/dateFormat.js';
import { AppError } from '../../utils/helpers.js';
import { MAX_EXPORT_ROWS } from '../../utils/spreadsheetLimits.js';

/** The Excel writer drops rows past its limit without a word, so refuse the file instead. */
export function assertPayoutsFitOneFile(count) {
  if (count <= MAX_EXPORT_ROWS) return;
  const inr = (n) => n.toLocaleString('en-IN');
  throw new AppError(
    `This list has ${inr(count)} payouts, but one file holds ${inr(MAX_EXPORT_ROWS)}. Choose shorter From / To dates, or a type or status, and download again.`,
    400,
    'EXPORT_TOO_LARGE',
  );
}

/**
 * Finance One > Payout queue download. Order here is the order in the file.
 * Camp payouts do not record TDS yet, so those two columns stay blank (never 0,
 * which would read as "no TDS applies") for Accounts to fill in.
 */
export const CAMP_PAYOUT_EXPORT_COLUMNS = [
  { label: 'Camp ID', value: (row) => row.campId },
  { label: 'Client Name', value: (row) => row.clientName },
  { label: 'Division / Therapy', value: (row) => row.campaignType },
  { label: 'Method', value: (row) => row.campaignName },
  { label: 'Camp Date', value: (row) => (row.campDate ? formatDate(row.campDate) : '') },
  { label: 'Payee Name', value: (row) => row.payeeName },
  { label: 'Payee Association', value: (row) => row.payeeAssociation },
  { label: 'PAN Card', value: (row) => row.panNumber },
  // Text, so Excel keeps leading zeros and long account numbers intact.
  { label: 'Bank Account Number', value: (row) => String(row.accountNumber ?? '') },
  { label: 'IFSC Code', value: (row) => row.ifscCode },
  { label: 'Net Amount', value: (row) => money(row.totalPayout) },
  { label: 'Paid Amount', value: (row) => money(row.paidAmount) },
  { label: 'Balance Amount', value: (row) => money(row.balance) },
  { label: 'TDS Rate %', value: () => '' },
  { label: 'TDS Amount', value: () => '' },
  { label: 'Accounts Comment', value: (row) => row.paymentRemark },
];

/** Same layout, with headings that fit each payout type. A label of null leaves the column out. */
const TYPE_LABELS = {
  camp: {},
  vendor_bill: {
    'Camp ID': 'Bill Number', 'Client Name': null, 'Division / Therapy': null, Method: 'Category',
    'Camp Date': 'Bill Date', 'Payee Name': 'Vendor Name',
  },
  reimbursement: { 'Camp ID': 'Request Number', Method: 'Category', 'Camp Date': 'Expense Date' },
  mixed: { 'Camp ID': 'Reference', Method: 'Method / Category', 'Camp Date': 'Date' },
};

/** Payout Queue download: camps keep these headers; a mixed list adds Type at the end. */
export function payoutQueueSheet(rows = [], typeFilter = '') {
  const types = new Set(rows.map((row) => row.payoutType));
  const type = types.size === 1 ? [...types][0] : types.size ? 'mixed' : typeFilter || 'camp';
  const labels = TYPE_LABELS[type];
  const columns = CAMP_PAYOUT_EXPORT_COLUMNS
    .filter((column) => labels[column.label] !== null)
    .map((column) => ({
      label: labels[column.label] || column.label,
      value: column.label === 'Method' ? (row) => row.campaignName || row.description : column.value,
    }));
  if (type === 'mixed') columns.push({ label: 'Type', value: (row) => row.payoutTypeLabel });
  return {
    headers: columns.map((column) => column.label),
    rows: rows.map((row) => columns.map((column) => column.value(row) ?? '')),
  };
}

function money(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

export function campPayoutExportHeaders() {
  return CAMP_PAYOUT_EXPORT_COLUMNS.map((column) => column.label);
}

/** @param {object[]} payouts payout summaries already enriched with payee bank details, association and PAN */
export function campPayoutExportRows(payouts = []) {
  return payouts.map((row) => CAMP_PAYOUT_EXPORT_COLUMNS.map((column) => column.value(row) ?? ''));
}
