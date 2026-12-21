/**
 * Vendor bills and reimbursements shown beside camps in the Payout Queue.
 * Rows use the camp payout field names so one table, panel and download fit all types.
 * Paying still goes through each source's own route, so its rules always apply.
 */
import { PERMISSIONS } from '../../config/constants.js';
import { AppError } from '../../utils/helpers.js';
import { escapeRegex } from '../../utils/escapeRegex.js';
import { AssetRequest } from '../assetRequests/assetRequest.model.js';
import { canProcessRequestType } from '../assetRequests/requestAccess.js';
import { payeeBankFieldsFromContact } from '../contacts/campPayoutPayee.js';
import { Contact } from '../contacts/contact.model.js';
import { LogisticsSupplier } from '../logistics/logistics.model.js';
import { User } from '../users/user.model.js';
import { commercialDocumentDateRange } from './commercialDocumentDateRange.js';
import { FinanceInvoice } from './finance.model.js';
import { PAYMENT_SOURCE_LABELS, loadByIds, paidTotalOf } from './paymentLedger.service.js';
import { assertVendorBillPaySegregationOfDuties } from './vendorBill.sod.js';
import { normalizeVendorBillStatus } from './vendorBill.constants.js';

const str = (value) => (value == null ? '' : String(value).trim());
const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;

const BILL_STATUSES = {
  not_paid: ['approved', 'Open'],
  under_review: ['partially_paid', 'Partially paid'],
  paid: ['paid', 'Paid'],
};
/** Everything the rows below read. Attachments and line items stay in the database. */
const BILL_FIELDS = 'billNumber invoiceNumber invoiceKey billDate invoiceDate vendorName contactId vendorMasterId '
  + 'expenseCategory expenseSubCategory totalAmount paidAmount status transactionId paymentRemark paidAt '
  + 'approvedAt createdAt updatedAt submittedById verifiedById approvedById createdById';
const REIMBURSEMENT_FIELDS = 'requestNumber expenseDate raisedFor raisedForContactId requestorId payeeName '
  + 'associateWithClient clientName divisionTherapy expenseCategory expenseSubCategory amount status processAmount '
  + 'processReference processRemark processPaidOn completedAt approvedAt createdAt updatedAt';

const REQUEST_STATUSES = { not_paid: ['APPROVED'], under_review: [], paid: ['COMPLETED'] };

function statusFilter(map, status) {
  return { $in: map[status] || Object.values(map).flat() };
}

function searchFilter(q, fields) {
  if (!str(q)) return {};
  const re = new RegExp(escapeRegex(str(q)), 'i');
  return { $or: fields.map((field) => ({ [field]: re })) };
}

/** The From / To picked on the page. They compare with the date shown in the list. */
export function payoutDateRange({ dateFrom, dateTo } = {}) {
  for (const value of [dateFrom, dateTo]) {
    if (str(value) && !/^\d{4}-\d{2}-\d{2}$/.test(str(value))) {
      throw new AppError('Select a valid date', 400, 'VALIDATION_ERROR');
    }
  }
  const range = commercialDocumentDateRange(dateFrom, dateTo);
  // With only a To date, a blank date would count as "earlier"
  return range && { $gte: '0', ...range };
}

function billDateFilter(range) {
  if (!range) return {};
  return { $or: [{ billDate: range }, { billDate: { $in: ['', null] }, invoiceDate: range }] };
}

function bankFields(contact, supplier) {
  const bank = payeeBankFieldsFromContact(contact, { signUrls: true });
  return {
    ...bank,
    bankName: bank.bankName || str(supplier?.bankName),
    accountNumber: bank.accountNumber || str(supplier?.accountNumber),
    ifscCode: bank.ifscCode || str(supplier?.ifscCode),
  };
}

function billPayBlock(bill, actor) {
  if (!actor.permissions.has(PERMISSIONS.ALL) && !actor.permissions.has(PERMISSIONS.FINANCE_PAY)) {
    return 'You need the Pay permission to pay vendor bills.';
  }
  try {
    assertVendorBillPaySegregationOfDuties(bill, actor.user._id);
    return '';
  } catch {
    return 'You submitted, verified or approved this bill, so someone else must pay it.';
  }
}

export async function findVendorBills({ q, status, range }) {
  return FinanceInvoice.find({
    isDeleted: false,
    status: statusFilter(BILL_STATUSES, status),
    $and: [
      searchFilter(q, ['billNumber', 'invoiceNumber', 'invoiceKey', 'vendorName', 'transactionId', 'expenseCategory']),
      billDateFilter(range),
    ],
  }).select(BILL_FIELDS);
}

/** `details: false` skips the payee lookups, for counting and sorting the whole queue. */
export async function vendorBillPayouts(bills, { actor, details = true }) {
  const [contacts, suppliers] = !details ? [new Map(), new Map()] : await Promise.all([
    loadByIds(Contact, bills.map((row) => row.contactId)),
    loadByIds(LogisticsSupplier, bills.map((row) => row.vendorMasterId)),
  ]);
  return bills.map((bill) => {
    const billStatus = normalizeVendorBillStatus(bill.status);
    const paidAmount = paidTotalOf('vendor_bill', bill);
    const total = round2(bill.totalAmount);
    const blocked = billStatus === 'paid' ? '' : billPayBlock(bill, actor);
    return {
      _id: bill._id,
      payoutType: 'vendor_bill',
      payoutTypeLabel: PAYMENT_SOURCE_LABELS.vendor_bill,
      campId: str(bill.billNumber || bill.invoiceNumber || bill.invoiceKey),
      campDate: str(bill.billDate || bill.invoiceDate),
      clientName: '',
      campaignName: '',
      campaignType: '',
      description: [bill.expenseCategory, bill.expenseSubCategory].map(str).filter(Boolean).join(' · '),
      payeeName: str(bill.vendorName),
      payeeContactId: str(bill.contactId),
      payeeSupplierId: str(bill.vendorMasterId),
      totalPayout: total,
      paidAmount,
      balance: Math.max(0, round2(total - paidAmount)),
      financePaymentStatus: { paid: 'paid', partially_paid: 'under_review' }[billStatus] || 'not_paid',
      transactionId: str(bill.transactionId),
      paymentRemark: str(bill.paymentRemark),
      financeProcessedAt: bill.paidAt,
      submittedToFinanceAt: bill.approvedAt || bill.createdAt,
      updatedAt: bill.updatedAt,
      canPay: billStatus !== 'paid' && !blocked,
      payBlockedReason: blocked,
      ...bankFields(contacts.get(str(bill.contactId)), suppliers.get(str(bill.vendorMasterId))),
    };
  });
}

export async function findReimbursements({ q, status, range }) {
  return AssetRequest.find({
    isDeleted: false,
    requestType: 'REIMBURSEMENT',
    status: statusFilter(REQUEST_STATUSES, status),
    ...(range ? { expenseDate: range } : {}),
    ...searchFilter(q, ['requestNumber', 'payeeName', 'clientName', 'divisionTherapy', 'processReference', 'expenseCategory']),
  }).select(REIMBURSEMENT_FIELDS);
}

export async function reimbursementPayouts(requests, { actor, details = true }) {
  const [contacts, users] = !details ? [new Map(), new Map()] : await Promise.all([
    loadByIds(Contact, requests.map((row) => (row.raisedFor === 'OTHER' ? row.raisedForContactId : ''))),
    loadByIds(User, requests.map((row) => row.requestorId)),
  ]);
  const allowed = canProcessRequestType(actor.user, actor.permissions, 'REIMBURSEMENT');
  return requests.map((request) => {
    const contactId = request.raisedFor === 'OTHER' ? str(request.raisedForContactId) : '';
    const contact = contacts.get(contactId);
    const requestor = users.get(str(request.requestorId));
    const paid = request.status === 'COMPLETED';
    const total = round2(request.amount);
    const namedPayee = str(request.payeeName) === 'Self' ? '' : str(request.payeeName);
    return {
      _id: request._id,
      payoutType: 'reimbursement',
      payoutTypeLabel: PAYMENT_SOURCE_LABELS.reimbursement,
      campId: str(request.requestNumber),
      campDate: str(request.expenseDate),
      clientName: request.associateWithClient ? str(request.clientName) : '',
      campaignName: '',
      campaignType: request.associateWithClient ? str(request.divisionTherapy) : '',
      description: [request.expenseCategory, request.expenseSubCategory].map(str).filter(Boolean).join(' · '),
      payeeName: namedPayee || str(contact?.name) || str(requestor?.fullName) || str(requestor?.email),
      payeeContactId: contactId,
      payeeSupplierId: '',
      totalPayout: total,
      paidAmount: paidTotalOf('reimbursement', request),
      balance: paid ? 0 : total,
      financePaymentStatus: paid ? 'paid' : 'not_paid',
      transactionId: str(request.processReference),
      paymentRemark: str(request.processRemark),
      financeProcessedAt: request.processPaidOn || request.completedAt,
      submittedToFinanceAt: request.approvedAt || request.createdAt,
      updatedAt: request.updatedAt,
      canPay: !paid && allowed,
      payBlockedReason: paid || allowed ? '' : 'You need the Finance One Request permission in Request One to pay reimbursements.',
      ...bankFields(contact, null),
    };
  });
}

const GROUP_KEYS = {
  type: (row) => row.payoutTypeLabel,
  client: (row) => row.clientName,
  method: (row) => row.campaignName,
  role: (row) => row.hcwCategory,
  hcw: (row) => row.payeeName || row.hcwName,
  division: (row) => row.campaignType,
};
/** These names come from the live client and contact records, so every row needs its details first. */
const GROUPS_NEEDING_DETAILS = new Set(['client', 'hcw']);

/** Same rules as the page: part payments already made are not counted as due. */
function totalsOf(rows) {
  const unpaid = rows.filter((row) => row.financePaymentStatus !== 'paid');
  const due = (row) => Math.max(0, row.balance == null ? (Number(row.totalPayout) || 0) - (Number(row.paidAmount) || 0) : Number(row.balance) || 0);
  return {
    campCount: rows.length,
    unpaidCount: unpaid.length,
    totalPayout: round2(rows.reduce((sum, row) => sum + (Number(row.totalPayout) || 0), 0)),
    unpaidPayout: round2(unpaid.reduce((sum, row) => sum + due(row), 0)),
  };
}

/**
 * One page of the queue, plus totals for everything that matches the filters.
 * Bank details are looked up only for the rows sent, unless `limit` is left out (the download).
 * `sources`: [{ docs, toRows(docs, { details }) }], one per payout type.
 */
export async function payoutQueuePage(sources, { page = 1, limit = 0, groupBy = '' } = {}) {
  if (groupBy && !Object.hasOwn(GROUP_KEYS, groupBy)) throw new AppError('Select a valid group', 400, 'VALIDATION_ERROR');
  const details = !limit || GROUPS_NEEDING_DETAILS.has(groupBy);
  const entries = (await Promise.all(sources.map(async (source) => {
    const rows = await source.toRows(source.docs, { details });
    return rows.map((row, i) => ({ row, source, doc: source.docs[i] }));
  }))).flat();
  const keyOf = (entry) => str(GROUP_KEYS[groupBy]?.(entry.row)) || '—';
  // The id settles ties, so a row never repeats or goes missing between pages.
  entries.sort((a, b) =>
    (groupBy ? keyOf(a).localeCompare(keyOf(b), undefined, { sensitivity: 'base' }) || keyOf(a).localeCompare(keyOf(b)) : 0)
    || str(b.row.submittedToFinanceAt).localeCompare(str(a.row.submittedToFinanceAt))
    || str(a.row._id).localeCompare(str(b.row._id)));

  const total = entries.length;
  const pages = limit ? Math.ceil(total / limit) : Math.min(1, total);
  const current = Math.min(Math.max(1, page), pages || 1);
  const shown = limit ? entries.slice((current - 1) * limit, current * limit) : entries;
  if (!details) {
    await Promise.all(sources.map(async (source) => {
      const mine = shown.filter((entry) => entry.source === source);
      const rows = await source.toRows(mine.map((entry) => entry.doc), { details: true });
      mine.forEach((entry, i) => { entry.row = rows[i]; });
    }));
  }
  let groups;
  if (groupBy) {
    groups = Object.fromEntries([...new Set(shown.map(keyOf))].map((key) =>
      [key, totalsOf(entries.filter((entry) => keyOf(entry) === key).map((entry) => entry.row))]));
  }
  return {
    rows: shown.map((entry) => entry.row),
    meta: { page: current, limit: limit || total, total, pages, totals: totalsOf(entries.map((entry) => entry.row)), groups },
  };
}
