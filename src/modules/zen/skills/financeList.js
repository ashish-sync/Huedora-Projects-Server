/**
 * Skill: lists of invoices, vendor bills and camp payouts ("Which invoices are overdue?",
 * "List unpaid vendor bills", "Outstanding for Demo Pharma").
 * Privacy: server_only. Cards show party names, so they never reach the AI. Bank details, UTRs, PAN
 * and HCW details are never included.
 * Access: finance:read or finance:write, the same as Finance One.
 */
import { escapeRegex } from '../../../utils/escapeRegex.js';
import { coreCompanyName, extractNames, inRange, isHowTo, istDay, parseDateRange, plural, wantsList } from './askShared.js';
import { commercialItem, payoutItem, vendorBillItem } from './financeLookup.js';
import { financeSections, isGeneralFinance } from './financeSummary.js';
import {
  FINANCE_FORBIDDEN_TEXT,
  ISSUED_STATUSES,
  RECEIVABLE_TYPES,
  SETTLED_PAYMENT_STATUSES,
  canReadFinance,
  inr,
} from './financeShared.js';
import { zenData, zenLoaders } from './readOnlyData.js';

const MAX_ITEMS = 8;

/** What the question asks for: [words, how Zen says it, key]. First match wins. */
const VIEWS = [
  [/\boverdue\b/i, 'overdue', 'overdue'],
  [/\b(unpaid|not paid|outstanding|pending|due|awaiting payment|to be paid|to pay|owed?|owes)\b/i, 'not fully paid', 'unpaid'],
  [/\bhold\b/i, 'on hold', 'hold'],
  [/\bunder review\b/i, 'under review', 'review'],
  [/\bdrafts?\b/i, 'in draft', 'draft'],
  [/\bpaid\b/i, 'paid', 'paid'],
];

function clientRow(d, today) {
  const issued = ISSUED_STATUSES.has(d.status);
  const settled = SETTLED_PAYMENT_STATUSES.has(d.paymentStatus);
  const due = issued && !settled ? Math.max(0, (Number(d.grandTotal) || 0) - (Number(d.paidAmount) || 0) - (Number(d.tdsAmount) || 0)) : 0;
  const dueDay = istDay(d.dueDate);
  return {
    item: commercialItem(d),
    day: d.documentDate,
    party: d.recipientName,
    due,
    total: Number(d.grandTotal) || 0,
    is: {
      overdue: due > 0 && Boolean(dueDay) && dueDay < today,
      unpaid: due > 0,
      paid: issued && d.paymentStatus === 'Paid',
      draft: !issued && d.status !== 'Cancelled',
    },
  };
}

function vendorRow(b, today) {
  const status = zenLoaders.normalizeVendorBillStatus(b.status);
  const total = Number(b.totalAmount) || Number(b.amount) || 0;
  const payable = status === 'approved' || status === 'partially_paid';
  const due = payable ? Math.max(0, total - (Number(b.paidAmount) || 0)) : 0;
  const dueDay = istDay(b.dueDate);
  return {
    item: vendorBillItem(b),
    day: b.billDate || b.invoiceDate,
    party: b.vendorName,
    due,
    total,
    is: {
      overdue: due > 0 && Boolean(dueDay) && dueDay < today,
      unpaid: due > 0,
      paid: status === 'paid',
      draft: status === 'draft',
      review: status === 'under_verification',
    },
  };
}

function payoutRow(camp) {
  const f = zenLoaders.campPayoutFigures(camp);
  const paid = f.financePaymentStatus === 'paid';
  return {
    item: payoutItem(camp),
    day: camp.campDate,
    party: camp.clientName,
    due: paid ? 0 : Math.max(0, f.balance),
    total: f.totalPayout,
    is: {
      unpaid: !paid,
      paid,
      hold: f.paymentSubmitStatus === 'payment_hold',
      review: f.financePaymentStatus === 'under_review',
    },
  };
}

const SECTION_NAMES = { client: 'client invoice', vendor: 'vendor bill', payouts: 'camp payout' };

export default {
  id: 'finance_list',
  title: 'A list of invoices, vendor bills or camp payouts',
  privacy: 'server_only',

  match(text) {
    const t = String(text || '');
    if (isHowTo(t)) return null;
    const sections = financeSections(t);
    if (!sections.length) return null;
    const { party } = extractNames(t);
    if (!party && !wantsList(t)) return null;
    // "Outstanding for Demo Pharma" is about its bills, not what Tylo owes HCWs for its camps
    const wanted = party && isGeneralFinance(t) ? ['client', 'vendor'] : sections;
    return { question: t, sections: wanted, party };
  },

  canUse: canReadFinance,

  async run({ params, now = new Date() }) {
    const { sections, question } = params;
    const today = istDay(now);
    const range = parseDateRange(question, now);
    const view = VIEWS.find(([re]) => re.test(question));
    const name = params.party ? new RegExp(escapeRegex(coreCompanyName(params.party)), 'i') : null;
    const [docs, bills, camps] = await Promise.all([
      sections.includes('client')
        ? zenData.commercialDocs.find({ isDeleted: false, documentType: { $in: RECEIVABLE_TYPES }, ...(name ? { recipientName: name } : {}) })
        : [],
      sections.includes('vendor') ? zenData.vendorBills.find({ isDeleted: false, ...(name ? { vendorName: name } : {}) }) : [],
      sections.includes('payouts')
        ? zenData.camps.find({ isDeleted: false, submittedToFinanceAt: { $ne: null }, ...(name ? { clientName: name } : {}) })
        : [],
    ]);
    const rows = [...docs.map((d) => clientRow(d, today)), ...bills.map((b) => vendorRow(b, today)), ...camps.map(payoutRow)]
      .filter((r) => inRange(r.day, range))
      .filter((r) => !view || r.is[view[2]])
      .sort((a, b) => (istDay(a.item.dueDate || a.day) || '9999').localeCompare(istDay(b.item.dueDate || b.day) || '9999'));
    const unit = sections.length === 1 ? SECTION_NAMES[sections[0]] : sections.includes('payouts') ? 'record' : 'invoice or bill';
    const what = `${view ? ` ${view[1]}` : ''}${params.party ? ` for “${params.party}”` : ''}${range ? `, dated ${range.label}` : ''}`;
    const due = rows.reduce((n, r) => n + r.due, 0);
    const total = rows.reduce((n, r) => n + r.total, 0);
    return {
      text: rows.length
        ? `I found ${plural(rows.length, unit, unit === 'invoice or bill' ? 'invoices or bills' : undefined)}${what}: total ${inr(total)}${due ? `, still to be paid ${inr(due)}` : ''}.`
        : `There are no ${unit === 'invoice or bill' ? 'invoices or bills' : `${unit}s`}${what} in Finance One.`,
      card: rows.length
        ? { kind: 'finance_docs', query: params.party, items: rows.slice(0, MAX_ITEMS).map((r) => r.item), more: Math.max(0, rows.length - MAX_ITEMS) }
        : null,
      resultCount: rows.length,
    };
  },

  forbiddenText: FINANCE_FORBIDDEN_TEXT,
};
