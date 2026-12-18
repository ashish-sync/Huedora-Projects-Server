/**
 * Vendor bills and reimbursements shown beside camps in the Payout Queue.
 * Rows use the camp payout field names so one table, panel and download fit all types.
 * Paying still goes through each source's own route, so its rules always apply.
 */
import { PERMISSIONS } from '../../config/constants.js';
import { escapeRegex } from '../../utils/escapeRegex.js';
import { AssetRequest } from '../assetRequests/assetRequest.model.js';
import { canProcessRequestType } from '../assetRequests/requestAccess.js';
import { payeeBankFieldsFromContact } from '../contacts/campPayoutPayee.js';
import { Contact } from '../contacts/contact.model.js';
import { LogisticsSupplier } from '../logistics/logistics.model.js';
import { User } from '../users/user.model.js';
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
const REQUEST_STATUSES = { not_paid: ['APPROVED'], under_review: [], paid: ['COMPLETED'] };

function statusFilter(map, status) {
  return { $in: map[status] || Object.values(map).flat() };
}

function searchFilter(q, fields) {
  if (!str(q)) return {};
  const re = new RegExp(escapeRegex(str(q)), 'i');
  return { $or: fields.map((field) => ({ [field]: re })) };
}

async function findLimited(model, filter, sort, limit) {
  const query = model.find(filter).sort(sort);
  return limit ? query.limit(limit) : query;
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

export async function vendorBillPayouts({ q, status, limit, actor }) {
  const bills = await findLimited(
    FinanceInvoice,
    {
      isDeleted: false,
      status: statusFilter(BILL_STATUSES, status),
      ...searchFilter(q, ['billNumber', 'invoiceNumber', 'invoiceKey', 'vendorName', 'transactionId', 'expenseCategory']),
    },
    '-updatedAt',
    limit,
  );
  const [contacts, suppliers] = await Promise.all([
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

export async function reimbursementPayouts({ q, status, limit, actor }) {
  const requests = await findLimited(
    AssetRequest,
    {
      isDeleted: false,
      requestType: 'REIMBURSEMENT',
      status: statusFilter(REQUEST_STATUSES, status),
      ...searchFilter(q, ['requestNumber', 'payeeName', 'clientName', 'divisionTherapy', 'processReference', 'expenseCategory']),
    },
    '-updatedAt',
    limit,
  );
  const [contacts, users] = await Promise.all([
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
