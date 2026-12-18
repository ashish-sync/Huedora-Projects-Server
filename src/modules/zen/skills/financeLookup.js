/**
 * Skill: one finance record ("Status of invoice TYLO/25-26/0012?", "Is vendor bill VB-104 paid?",
 * "Payout for camp CAMP-2026-0031").
 * Privacy: server_only. Cards show party names, so they go straight to the user's browser and are
 * never sent to the AI. Bank details, UTRs and HCW contact numbers are never included.
 * Access: finance:read or finance:write, the same as Finance One.
 */
import { escapeRegex } from '../../../utils/escapeRegex.js';
import { zenData, zenLoaders } from './readOnlyData.js';
import {
  COMMERCIAL_TYPE_LABELS,
  FINANCE_FORBIDDEN_TEXT,
  PAYOUT_STATUS_LABELS,
  PAYOUT_VALIDATION_LABELS,
  VENDOR_BILL_LABELS,
  canReadFinance,
  inr,
} from './financeShared.js';

const DOC_WORDS_RE =
  /\b(invoices?|bills?|payouts?|credit notes?|debit notes?|proformas?|purchase orders?|po|quotations?|challans?)\b/i;
const COUNT_WORDS_RE = /\b(how many|count|number of|total|summary|summari[sz]e|breakdown|all)\b/i;
/** Document numbers often contain slashes, e.g. TYLO/25-26/0012 */
const IDENT_RE = /(?:^|[\s:#"“(])([A-Za-z0-9][A-Za-z0-9\-/_.]*\d[A-Za-z0-9\-/_.]*)(?=$|[\s?!,;)"”])/g;
const MAX_ITEMS = 5;

export function extractFinanceIdentifier(text) {
  for (const m of String(text || '').matchAll(IDENT_RE)) {
    const id = m[1].replace(/[.\-/_]+$/, '');
    if (id.length >= 3 && id.length <= 60) return id;
  }
  return '';
}

export function commercialItem(d) {
  const total = Number(d.grandTotal) || 0;
  const paid = Number(d.paidAmount) || 0;
  return {
    kind: 'commercial',
    docType: d.documentType || '',
    id: String(d._id || ''),
    typeLabel: COMMERCIAL_TYPE_LABELS[d.documentType] || 'Document',
    number: d.documentNumber || '',
    party: d.recipientName || '',
    date: d.documentDate || '',
    dueDate: d.dueDate || '',
    total: inr(total),
    paid: paid ? inr(paid) : '',
    status: d.status || '',
    paymentStatus: d.paymentStatus || '',
  };
}

export function vendorBillItem(b) {
  const status = zenLoaders.normalizeVendorBillStatus(b.status);
  const total = Number(b.totalAmount) || Number(b.amount) || 0;
  const paid = Number(b.paidAmount) || 0;
  return {
    kind: 'vendor_bill',
    docType: 'vendor_bill',
    id: String(b._id || ''),
    typeLabel: 'Vendor bill',
    number: b.billNumber || b.invoiceNumber || '',
    party: b.vendorName || '',
    date: b.billDate || b.invoiceDate || '',
    dueDate: b.dueDate || '',
    total: inr(total),
    paid: paid ? inr(paid) : '',
    status: VENDOR_BILL_LABELS[status] || status,
    paymentStatus: '',
  };
}

export function payoutItem(camp) {
  const submitted = Boolean(camp.submittedToFinanceAt);
  const f = zenLoaders.campPayoutFigures(camp);
  return {
    kind: 'camp_payout',
    docType: 'camp_payout',
    id: String(camp._id || ''),
    typeLabel: 'Camp payout',
    number: camp.campId || '',
    party: camp.clientName || '',
    date: camp.campDate || '',
    dueDate: '',
    total: submitted ? inr(f.totalPayout) : '',
    paid: submitted && f.paidAmount ? inr(f.paidAmount) : '',
    status: submitted ? PAYOUT_STATUS_LABELS[f.financePaymentStatus] || f.financePaymentStatus : 'Not yet submitted to Finance',
    paymentStatus: submitted ? PAYOUT_VALIDATION_LABELS[f.paymentSubmitStatus] || '' : '',
  };
}

function sentence(item) {
  const bits = [`${item.typeLabel} ${item.number}`];
  if (item.party) bits[0] += ` (${item.party})`;
  let s = `${bits[0]} is ${item.status || 'not set'}`;
  if (item.paymentStatus) s += `, ${item.paymentStatus}`;
  if (item.total) s += `, total ${item.total}`;
  if (item.paid) s += `, paid ${item.paid}`;
  return `${s}.`;
}

export default {
  id: 'finance_lookup',
  title: 'Status of a specific invoice, bill or camp payout',
  privacy: 'server_only',

  match(text) {
    const t = String(text || '');
    if (!DOC_WORDS_RE.test(t) || COUNT_WORDS_RE.test(t)) return null;
    const identifier = extractFinanceIdentifier(t);
    return identifier ? { identifier } : null;
  },

  canUse: canReadFinance,

  async run({ params }) {
    const exact = new RegExp(`^${escapeRegex(params.identifier)}$`, 'i');
    const [docs, bills, camps] = await Promise.all([
      zenData.commercialDocs.find({ isDeleted: false, documentNumber: exact }).limit(MAX_ITEMS),
      zenData.vendorBills.find({ isDeleted: false, $or: [{ billNumber: exact }, { invoiceNumber: exact }] }).limit(MAX_ITEMS),
      zenData.camps.find({ isDeleted: false, campId: exact }).limit(MAX_ITEMS),
    ]);
    const all = [...docs.map(commercialItem), ...bills.map(vendorBillItem), ...camps.map(payoutItem)];
    const items = all.slice(0, MAX_ITEMS);
    let text;
    if (!items.length) {
      text = `I couldn’t find an invoice, vendor bill or camp with the number “${params.identifier}”. Check it, or search in Finance One.`;
    } else if (items.length === 1) {
      text = sentence(items[0]);
    } else {
      text = `I found ${all.length} records numbered “${params.identifier}”.`;
    }
    return {
      text,
      card: items.length ? { kind: 'finance_docs', query: params.identifier, items, more: Math.max(0, all.length - MAX_ITEMS) } : null,
      resultCount: all.length,
    };
  },

  forbiddenText: FINANCE_FORBIDDEN_TEXT,
};
