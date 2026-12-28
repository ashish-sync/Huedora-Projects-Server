/**
 * Vendor bills and reimbursements shown beside camps in the Payout Queue.
 * Rows use the camp payout field names so one table, panel and download fit all types.
 * Paying still goes through each source's own route, so its rules always apply.
 */
import { ObjectId } from 'mongodb';
import { PERMISSIONS } from '../../config/constants.js';
import { readFields } from '../../store/readFields.js';
import { AppError } from '../../utils/helpers.js';
import { AssetRequest } from '../assetRequests/assetRequest.model.js';
import { canProcessRequestType } from '../assetRequests/requestAccess.js';
import { payeeBankFieldsFromContact } from '../contacts/campPayoutPayee.js';
import { Contact } from '../contacts/contact.model.js';
import { LogisticsSupplier } from '../logistics/logistics.model.js';
import { User } from '../users/user.model.js';
import { commercialDocumentDateRange } from './commercialDocumentDateRange.js';
import { FinanceInvoice } from './finance.model.js';
import { PAYMENT_SOURCE_LABELS, loadByIds, maskPan, normalizePan, paidTotalOf } from './paymentLedger.service.js';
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
/** Enough to order the queue, add up its totals and name the groups. */
const BILL_SUMMARY_FIELDS = 'totalAmount paidAmount status approvedAt createdAt vendorName';
const REIMBURSEMENT_SUMMARY_FIELDS = 'amount status processAmount approvedAt createdAt associateWithClient clientName '
  + 'divisionTherapy payeeName raisedFor raisedForContactId requestorId';

const REQUEST_STATUSES = { not_paid: ['APPROVED'], under_review: [], paid: ['COMPLETED'] };

function statusFilter(map, status) {
  return { $in: map[status] || Object.values(map).flat() };
}

/** What the search looks in. Rows carry the live names shown in the list; the record adds older names and numbers it was saved with. */
const SEARCH_ROW_KEYS = ['campId', 'clientName', 'campaignName', 'campaignType', 'hcwCategory', 'hcwName', 'hcwContact', 'payeeName', 'description', 'transactionId'];
const SEARCH_RECORD_KEYS = ['clientName', 'hcwName', 'payeeName', 'vendorName', 'invoiceNumber', 'invoiceKey'];

/** True when every word typed is somewhere on the row, in any order. */
function searchMatcher(q) {
  const words = str(q).toLowerCase().split(/\s+/).filter(Boolean);
  return (row, record) => {
    const text = [...SEARCH_ROW_KEYS.map((key) => row[key]), ...SEARCH_RECORD_KEYS.map((key) => record[key])].map(str).join('\n').toLowerCase();
    return words.every((word) => text.includes(word));
  };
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

export function vendorBillSource({ status, range }, actor) {
  return {
    model: FinanceInvoice,
    filter: {
      isDeleted: false,
      status: statusFilter(BILL_STATUSES, status),
      ...billDateFilter(range),
    },
    fields: BILL_FIELDS,
    toRows: (docs) => vendorBillPayouts(docs, { actor }),
    searchFields: BILL_FIELDS,
    summaryFields: () => BILL_SUMMARY_FIELDS,
    toSummaries: (docs) => vendorBillPayouts(docs, { actor, details: false }),
  };
}

/** `details: false` skips the payee lookups. */
async function vendorBillPayouts(bills, { actor, details = true }) {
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

export function reimbursementSource({ status, range }, actor) {
  return {
    model: AssetRequest,
    filter: {
      isDeleted: false,
      requestType: 'REIMBURSEMENT',
      status: statusFilter(REQUEST_STATUSES, status),
      ...(range ? { expenseDate: range } : {}),
    },
    fields: REIMBURSEMENT_FIELDS,
    toRows: (docs) => reimbursementPayouts(docs, { actor }),
    searchFields: REIMBURSEMENT_FIELDS,
    summaryFields: () => REIMBURSEMENT_SUMMARY_FIELDS,
    // The payee's name comes from their live record
    toSummaries: (docs, groupBy, named = false) => reimbursementPayouts(docs, { actor, details: named || groupBy === 'hcw' }),
  };
}

async function reimbursementPayouts(requests, { actor, details = true }) {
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

/** Contact Directory associations as Accounts names them. Anything else is Others. */
const ASSOCIATION_LABELS = {
  'full-time': 'Full Timer',
  'full timer': 'Full Timer',
  individual: 'Individual',
  'service provider': 'Service Provider',
};

function associationOf(row, contact) {
  if (row.payeeIsServiceProvider) return 'Service Provider';
  // A camp worker with no directory record: unknown, so left blank
  if ((row.payoutType || 'camp') === 'camp' && !contact) return '';
  return ASSOCIATION_LABELS[str(contact?.resourceType).toLowerCase()] || 'Others';
}

/** Adds the payee's association and PAN, for the downloads only: the page never sends a PAN. */
export async function withPayeeTaxDetails(rows, { showPan = false } = {}) {
  const [contacts, suppliers] = await Promise.all([
    loadByIds(Contact, rows.map((row) => row.payeeContactId), 'resourceType panNumber'),
    loadByIds(LogisticsSupplier, rows.map((row) => row.payeeSupplierId), 'panCard'),
  ]);
  return rows.map((row) => {
    const contact = contacts.get(str(row.payeeContactId));
    const pan = normalizePan(contact?.panNumber) || normalizePan(suppliers.get(str(row.payeeSupplierId))?.panCard);
    return { ...row, payeeAssociation: associationOf(row, contact), panNumber: showPan ? pan : maskPan(pan) };
  });
}

/** Made once: passing these options to localeCompare sets them up again on every comparison. */
const GROUP_ORDER = new Intl.Collator(undefined, { sensitivity: 'base' });
const GROUP_KEYS = {
  type: (row) => row.payoutTypeLabel,
  client: (row) => row.clientName,
  method: (row) => row.campaignName,
  role: (row) => row.hcwCategory,
  hcw: (row) => row.payeeName || row.hcwName,
  division: (row) => row.campaignType,
};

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

/** Full details for the rows on the page. Older records can hold their id as an ObjectId. */
async function loadPageRows(source, ids) {
  if (!ids.length) return new Map();
  const either = ids.flatMap((id) => (/^[0-9a-f]{24}$/i.test(id) ? [id, new ObjectId(id)] : [id]));
  const docs = await readFields(source.model, { $and: [source.filter, { _id: { $in: either } }] }, source.fields);
  const rows = (await source.toRows(docs)).filter(source.keep || Boolean);
  return new Map(rows.map((row) => [str(row._id), row]));
}

/**
 * One page of the queue, plus totals for everything that matches the filters.
 * Only a few fields are read for the whole queue; the rest is loaded for the rows sent.
 * Without `limit` (the download) every row is loaded in full.
 *
 * `sources`, one per payout type: `filter` on `model`; `fields` and `toRows(docs)` make the rows sent;
 * `summaryFields(groupBy)` and `toSummaries(docs, groupBy, named)` give the amounts, date and group name.
 * `keep(row)`, when set, drops rows the database filter could not rule out, such as a camp's paid status.
 * `q` searches what the list shows, such as the agency paid for a worker, so names are looked up first:
 * it reads `searchFields` and asks for `named` summaries. `checkTotal` can refuse a download that is too long.
 */
export async function payoutQueuePage(sources, { page = 1, limit = 0, groupBy = '', q = '', checkTotal = () => {} } = {}) {
  if (groupBy && !Object.hasOwn(GROUP_KEYS, groupBy)) throw new AppError('Select a valid group', 400, 'VALIDATION_ERROR');
  const searching = Boolean(str(q));
  const matches = searchMatcher(q);
  const readRows = async (source) => {
    if (searching) {
      const docs = await readFields(source.model, source.filter, source.searchFields);
      return (await source.toSummaries(docs, groupBy, true)).filter((row, i) => matches(row, docs[i]) && (!source.keep || source.keep(row)));
    }
    return limit || source.keep
      ? (await source.toSummaries(await readFields(source.model, source.filter, source.summaryFields(groupBy)), groupBy)).filter(source.keep || Boolean)
      : source.toRows(await readFields(source.model, source.filter, source.fields));
  };
  const entries = (await Promise.all(sources.map(async (source) => {
    const rows = await readRows(source);
    return rows.map((row) => ({
      row, source, id: str(row._id), sentAt: str(row.submittedToFinanceAt), key: str(GROUP_KEYS[groupBy]?.(row)) || '—',
    }));
  }))).flat();
  // The id settles ties, so a row never repeats or goes missing between pages.
  entries.sort((a, b) =>
    (groupBy ? GROUP_ORDER.compare(a.key, b.key) || a.key.localeCompare(b.key) : 0)
    || b.sentAt.localeCompare(a.sentAt)
    || a.id.localeCompare(b.id));

  const total = entries.length;
  checkTotal(total);
  const pages = limit ? Math.ceil(total / limit) : Math.min(1, total);
  const current = Math.min(Math.max(1, page), pages || 1);
  const shown = limit ? entries.slice((current - 1) * limit, current * limit) : entries;
  let rows = shown.map((entry) => entry.row);
  if (limit || searching || sources.some((source) => source.keep)) {
    const loaded = new Map(await Promise.all(sources.map(async (source) =>
      [source, await loadPageRows(source, shown.filter((entry) => entry.source === source).map((entry) => entry.id))])));
    // A record deleted, returned or paid between the two reads may no longer match, so it is left out
    rows = shown.map((entry) => loaded.get(entry.source).get(entry.id)).filter(Boolean);
  }
  let groups;
  if (groupBy) {
    groups = Object.fromEntries([...new Set(shown.map((entry) => entry.key))].map((key) =>
      [key, totalsOf(entries.filter((entry) => entry.key === key).map((entry) => entry.row))]));
  }
  return {
    rows,
    meta: { page: current, limit: limit || total, total, pages, totals: totalsOf(entries.map((entry) => entry.row)), groups },
  };
}
