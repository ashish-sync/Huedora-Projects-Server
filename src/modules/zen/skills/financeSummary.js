/**
 * Skill: Finance One totals ("How many payouts are pending?", "What's our outstanding on client invoices?",
 * "Vendor bills awaiting payment").
 * Privacy: ai_context. Only counts and rupee totals by status go to the AI; no payee, HCW, vendor or
 * client names, bank details or UTRs.
 * Access: finance:read or finance:write, the same as Finance One.
 * Range: all dates, or the dates in the question (camp date, invoice date, bill date).
 */
import { inRange, istDay, parseDateRange } from './askShared.js';
import { zenData, zenLoaders } from './readOnlyData.js';
import {
  ISSUED_STATUSES,
  PAYOUT_STATUS_LABELS,
  PAYOUT_VALIDATION_LABELS,
  RECEIVABLE_TYPES,
  SETTLED_PAYMENT_STATUSES,
  VENDOR_BILL_LABELS,
  canReadFinance,
  inr,
  isoDay,
  todayIso,
} from './financeShared.js';

const PAYOUT_RE = /\b(payouts?|hcw payments?|camp payments?)\b/i;
const CLIENT_INVOICE_RE = /\b(client invoices?|client bills?|billing|receivables?|bills? of supply|invoices? raised|tax invoices?)\b/i;
const VENDOR_RE = /\b(vendor(?:s)?(?: bills?| invoices?| payments?)?|payables?|purchase bills?)\b/i;
const INVOICE_RE = /\b(invoices?|bills?)\b/i;
const GENERAL_FIN_RE = /\b(outstanding|dues?|finance summary|finance one)\b/i;
const COUNT_RE =
  /\b(how many|count|number of|total|summary|summari[sz]e|breakdown|how much|amount|value|outstanding|pending|overdue|unpaid|due|status|paid|hold|review|awaiting|to pay|to be paid|payable)\b/i;

/** No particular kind of record named, e.g. "what is outstanding?". */
export const isGeneralFinance = (text) => ![PAYOUT_RE, CLIENT_INVOICE_RE, VENDOR_RE, INVOICE_RE].some((re) => re.test(String(text || '')));

/** Which sections a question needs, so the AI request stays small. */
export function financeSections(text) {
  const t = String(text || '');
  const sections = new Set();
  if (PAYOUT_RE.test(t)) sections.add('payouts');
  if (CLIENT_INVOICE_RE.test(t)) sections.add('client');
  if (VENDOR_RE.test(t)) sections.add('vendor');
  if (!sections.size && INVOICE_RE.test(t)) {
    sections.add('client');
    sections.add('vendor');
  }
  if (!sections.size && GENERAL_FIN_RE.test(t)) ['payouts', 'client', 'vendor'].forEach((s) => sections.add(s));
  return [...sections];
}

function line(label, groups, labels = {}) {
  const parts = [...groups.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .map(([k, g]) => `${labels[k] || k} ${g.count} (${inr(g.amount)})`);
  return `- ${label}: ${parts.join(', ') || 'none'}`;
}

function add(groups, key, amount) {
  const g = groups.get(key) || { count: 0, amount: 0 };
  g.count += 1;
  g.amount += Number(amount) || 0;
  groups.set(key, g);
}

export function summarizePayouts(camps) {
  if (!camps.length) return 'Camp payouts (Finance One > Camp Payouts): none submitted to finance yet.';
  const byPayment = new Map();
  const byValidation = new Map();
  let total = 0;
  let paid = 0;
  let balance = 0;
  for (const camp of camps) {
    const f = zenLoaders.campPayoutFigures(camp);
    total += f.totalPayout;
    paid += f.paidAmount;
    balance += f.balance;
    add(byPayment, f.financePaymentStatus, f.totalPayout);
    add(byValidation, f.paymentSubmitStatus, f.totalPayout);
  }
  return [
    `Camp payouts (Finance One > Camp Payouts, all camps submitted to finance): ${camps.length} camps, total payout ${inr(total)}, paid ${inr(paid)}, balance ${inr(balance)}.`,
    line('Payment status', byPayment, PAYOUT_STATUS_LABELS),
    line('Validation', byValidation, PAYOUT_VALIDATION_LABELS),
  ].join('\n');
}

export function summarizeClientInvoices(docs, now = new Date()) {
  if (!docs.length) return 'Client invoices (Finance One > Billing): none yet.';
  const today = todayIso(now);
  const byStage = new Map();
  const byPayment = new Map();
  let outstanding = 0;
  let overdueCount = 0;
  let overdueAmount = 0;
  for (const d of docs) {
    const total = Number(d.grandTotal) || 0;
    add(byStage, d.status || 'Draft', total);
    if (!ISSUED_STATUSES.has(d.status)) continue;
    add(byPayment, d.paymentStatus || 'Unpaid', total);
    if (SETTLED_PAYMENT_STATUSES.has(d.paymentStatus)) continue;
    const due = Math.max(0, total - (Number(d.paidAmount) || 0) - (Number(d.tdsAmount) || 0));
    outstanding += due;
    const dueDay = isoDay(d.dueDate);
    if (dueDay && dueDay < today && due > 0) {
      overdueCount += 1;
      overdueAmount += due;
    }
  }
  return [
    `Client invoices and bills of supply (Finance One > Billing): ${docs.length} documents.`,
    line('Stage', byStage),
    line('Payment (issued only)', byPayment),
    `- Outstanding on issued documents: ${inr(outstanding)}; overdue past due date: ${overdueCount} (${inr(overdueAmount)})`,
  ].join('\n');
}

export function summarizeVendorBills(bills, now = new Date()) {
  if (!bills.length) return 'Vendor bills (Finance One > Vendor Bills): none yet.';
  const today = todayIso(now);
  const byStatus = new Map();
  let payable = 0;
  let overdueCount = 0;
  let overdueAmount = 0;
  for (const b of bills) {
    const status = zenLoaders.normalizeVendorBillStatus(b.status);
    const total = Number(b.totalAmount) || Number(b.amount) || 0;
    add(byStatus, status, total);
    if (status !== 'approved' && status !== 'partially_paid') continue;
    const due = Math.max(0, total - (Number(b.paidAmount) || 0));
    payable += due;
    const dueDay = isoDay(b.dueDate);
    if (dueDay && dueDay < today && due > 0) {
      overdueCount += 1;
      overdueAmount += due;
    }
  }
  return [
    `Vendor bills (Finance One > Vendor Bills): ${bills.length} bills.`,
    line('Status', byStatus, VENDOR_BILL_LABELS),
    `- Approved and awaiting payment: ${inr(payable)}; overdue past due date: ${overdueCount} (${inr(overdueAmount)})`,
  ].join('\n');
}

export default {
  id: 'finance_summary',
  title: 'Finance One totals: camp payouts, client invoices, vendor bills',
  privacy: 'ai_context',

  match(text) {
    if (!COUNT_RE.test(String(text || ''))) return null;
    const sections = financeSections(text);
    return sections.length ? { sections, question: String(text) } : null;
  },

  canUse: canReadFinance,

  async run({ params, now = new Date() }) {
    const range = parseDateRange(params.question, now);
    const parts = [];
    let results = 0;
    if (params.sections.includes('payouts')) {
      const camps = (await zenData.camps.find({ isDeleted: false, submittedToFinanceAt: { $ne: null } })).filter((c) =>
        inRange(c.campDate, range),
      );
      results += camps.length;
      parts.push(summarizePayouts(camps));
    }
    if (params.sections.includes('client')) {
      const docs = (
        await zenData.commercialDocs.find({ isDeleted: false, documentType: { $in: RECEIVABLE_TYPES } })
      ).filter((d) => inRange(d.documentDate, range));
      results += docs.length;
      parts.push(summarizeClientInvoices(docs, now));
    }
    if (params.sections.includes('vendor')) {
      const bills = (await zenData.vendorBills.find({ isDeleted: false })).filter((b) =>
        inRange(b.billDate || b.invoiceDate, range),
      );
      results += bills.length;
      parts.push(summarizeVendorBills(bills, now));
    }
    const scope = range
      ? `Only records dated ${range.label} (by camp date, invoice date or bill date, not by payment date).`
      : 'All dates.';
    return { context: `Finance One as of ${istDay(now)}. ${scope}\n${parts.join('\n')}`, resultCount: results };
  },

  forbiddenContext:
    'This user does not have access to Finance One. Say so politely and do not guess any amounts or counts.',
};
