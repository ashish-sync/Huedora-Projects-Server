/**
 * The lookups Zen's planner may use. Each tool is one existing read-only skill (./skills) with
 * explicit options instead of keywords, so the AI can ask for exactly what a question needs.
 *
 *   build(args)  checks the AI's options → { params } for the skill, or { error } the AI can act on
 *   The skill still runs as the signed-in user, with that user's permissions and client scope.
 *
 * What the AI gets back: counts, totals and statuses, with every name replaced by a stand-in.
 * Full records go only to the user's screen, as a card.
 */
import campPipeline from './skills/campPipeline.js';
import campSchedule from './skills/campSchedule.js';
import campSearch from './skills/campSearch.js';
import campLookup from './skills/campLookup.js';
import { campAttention, campInsights, campLive } from './skills/campIntelligence.js';
import sabTheek from './skills/sabTheek.js';
import financeSummary from './skills/financeSummary.js';
import financeList from './skills/financeList.js';
import financeLookup from './skills/financeLookup.js';
import assetCounts from './skills/assetCounts.js';
import assetLookup from './skills/assetLookup.js';
import { requestCounts, requestLookup } from './skills/requests.js';
import { documentCounts, documentLookup } from './skills/documents.js';
import { verificationCounts, verificationList } from './skills/verification.js';
import { movementSummary, stockLookup } from './skills/movement.js';
import clientContacts from './skills/clientContacts.js';
import clientPrograms from './skills/clientPrograms.js';
import clientSummary from './skills/clientSummary.js';
import inbox from './skills/inbox.js';

const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** "2026-11-01 to 2026-11-30": wording the skills' own date reader understands. */
function datesOf({ startDate: a, endDate: b }) {
  if (!a && !b) return { text: '' };
  // One missing date is never guessed: the answer would silently cover the wrong days
  if (!DAY_RE.test(a) || !DAY_RE.test(b)) return { error: 'Give both startDate and endDate, as YYYY-MM-DD.' };
  return { text: a <= b ? `${a} to ${b}` : `${b} to ${a}` };
}

/** Looks up an option's wording; an unknown option is an error, never silently ignored. */
function optionOf(value, options, what) {
  if (!value) return { text: '' };
  const key = String(value).trim().toLowerCase().replace(/[\s-]+/g, '_');
  return Object.hasOwn(options, key)
    ? { text: options[key] }
    : { error: `Unknown ${what} "${key.slice(0, 40)}". Use one of: ${Object.keys(options).join(', ')}.` };
}

const text = (value) => String(value || '').trim().slice(0, 80);
const needs = (args, field) => (text(args[field]).length >= 2 ? null : { error: `This lookup needs "${field}".` });

/** Combine wording for one question string, stopping at the first error. */
function question(build, ...parts) {
  const bad = parts.find((p) => p.error);
  return bad ? { error: bad.error } : { params: build(parts.map((p) => p.text).filter(Boolean).join(' ')) };
}

// Wording each skill recognises for each option
const CAMP_STATUS = {
  pending_review: 'pending review',
  overdue_review: 'overdue',
  refused: 'refused',
  info_requested: 'info requested',
  unassigned: 'unassigned',
  hiring: 'hiring',
  planned: 'planned',
  executed: 'executed',
  cancelled: 'cancelled',
  cancelled_by_client: 'cancelled by client',
  cancelled_by_tylo: 'cancelled by tylo',
  pending_confirmation: 'pending confirmation',
  payment_on_hold: 'hold',
  confirmed_payment: 'confirmed payment',
  payment_done: 'payment done',
};
const FINANCE_STATUS = { unpaid: 'unpaid', overdue: 'overdue', paid: 'paid', on_hold: 'hold', under_review: 'under review', draft: 'draft' };
const FINANCE_SECTION = { client_invoices: 'client', vendor_bills: 'vendor', camp_payouts: 'payouts' };
const REQUEST_TYPE = {
  repair: 'repair', goods: 'goods', training: 'training', hiring: 'hiring', reimbursement: 'reimbursement',
  master_one: 'master one', other: 'other requests',
};
const REQUEST_STATUS = { pending: 'pending', approved: 'approved', rejected: 'rejected', cancelled: 'cancelled', completed: 'completed' };
const DOCUMENT_STATUS = {
  expiring: 'expiring', expired: 'expired', pending: 'pending', draft: 'draft', declined: 'declined',
  terminated: 'terminated', active: 'active', completed: 'completed',
};
const CONDITION = { danger: 'danger', caution: 'caution', safe: 'safe' };

const keys = (o) => Object.keys(o).join('|');
const sectionsOf = (args) => {
  const asked = (Array.isArray(args.sections) ? args.sections : []).map((s) => optionOf(s, FINANCE_SECTION, 'section'));
  const bad = asked.find((s) => s.error);
  if (bad) return bad;
  return { list: asked.length ? [...new Set(asked.map((s) => s.text))] : Object.values(FINANCE_SECTION) };
};
const byRef = (args) => needs(args, 'ref') || { params: { identifier: text(args.ref) } };
const byClient = (args) => needs(args, 'client') || { params: { name: text(args.client) } };

export const ZEN_TOOLS = Object.freeze({
  camp_counts: {
    skill: campPipeline,
    about: 'All camps by stage and status for a period (default: this month). Cannot be limited to a client or city. Options: startDate, endDate.',
    build: (a) => question((q) => ({ question: q }), datesOf(a)),
  },
  camp_search: {
    skill: campSearch,
    about: `Number and cards of camps matching any of: client, place (city or state), status, startDate, endDate (camp date; default this month). One status per call: ${keys(CAMP_STATUS)}. unassigned means still without an HCW; hiring means a hiring request was raised.`,
    build: (a) =>
      question((q) => ({ question: `camps ${q}`, party: text(a.client), place: text(a.place) }), optionOf(a.status, CAMP_STATUS, 'camp status'), datesOf(a)),
  },
  camp_schedule: {
    skill: campSchedule,
    about: 'Upcoming camps by slot: today, tomorrow, day after, rest of this month. No options.',
    build: () => ({ params: {} }),
  },
  camp_record: { skill: campLookup, about: 'One camp by Camp ID. Needs: ref.', build: byRef },
  camp_attention: {
    skill: campAttention,
    about: 'Camps that need someone to act, with the reasons (no HCW, HCW not checked in, weather, waiting for details, not closed) and next steps. Options: client, place, startDate, endDate (default last 7 to next 3 days).',
    build: (a) => question((q) => ({ question: q, party: text(a.client), place: text(a.place) }), datesOf(a)),
  },
  camp_live: {
    skill: campLive,
    about: 'Today’s camps right now: completed, HCW on site, HCW not checked in, no HCW, not started. Options: client, place.',
    build: (a) => ({ params: { party: text(a.client), place: text(a.place) } }),
  },
  camp_insights: {
    skill: campInsights,
    about: 'Camp results for one period compared with the period just before it: completion rate, cancellations, people screened, HCWs on time, top cities. Options: client, place, startDate, endDate (default this month so far).',
    build: (a) => question((q) => ({ question: q, party: text(a.client), place: text(a.place) }), datesOf(a)),
  },
  sab_theek_today: {
    skill: sabTheek,
    about: 'Today only: selfies, attendance (late / on time), GPS and punctuality exceptions, as counts. No options.',
    build: () => ({ params: {} }),
  },
  finance_totals: {
    skill: financeSummary,
    about: `Counts and rupee totals by status for all parties together. Options: sections (any of ${keys(FINANCE_SECTION)}), startDate, endDate (default: all dates).`,
    build: (a) => {
      const s = sectionsOf(a);
      return s.error ? s : question((q) => ({ question: q, sections: s.list }), datesOf(a));
    },
  },
  finance_search: {
    skill: financeList,
    about: `Number, total and unpaid amount (with cards) of finance records. Options: client (the client or vendor), sections (one of ${keys(FINANCE_SECTION)} per call; what clients owe us is client_invoices, what we owe a supplier is vendor_bills, what we owe HCWs is camp_payouts), status ${keys(FINANCE_STATUS)}, startDate, endDate (default: all dates). For camp payouts the dates are camp dates.`,
    build: (a) => {
      const s = sectionsOf(a);
      return s.error
        ? s
        : question((q) => ({ question: q, sections: s.list, party: text(a.client) }), optionOf(a.status, FINANCE_STATUS, 'finance status'), datesOf(a));
    },
  },
  finance_record: { skill: financeLookup, about: 'One invoice, vendor bill or camp payout by number. Needs: ref.', build: byRef },
  client_summary: {
    skill: clientSummary,
    about: 'One client: programmes, PO total and balance, camps by stage, billed and outstanding. Needs: client. Options: startDate, endDate (default this month).',
    build: (a) => needs(a, 'client') || question((q) => ({ name: text(a.client), question: q }), datesOf(a)),
  },
  client_programmes: { skill: clientPrograms, about: 'One client’s programmes with PO value, billed and balance. Needs: client.', build: byClient },
  client_contact: { skill: clientContacts, about: 'Shows the user one client’s SPOC name, phone and email. Needs: client.', build: byClient },
  asset_counts: { skill: assetCounts, about: 'All devices by lifecycle status, Asset Status, custody and type, as of now. No options.', build: () => ({ params: {} }) },
  asset_record: { skill: assetLookup, about: 'One device by serial number or tag. Needs: ref.', build: byRef },
  request_counts: {
    skill: requestCounts,
    about: 'Request One requests by type and status. Options: startDate, endDate (date raised; default all dates).',
    build: (a) => question((q) => ({ question: q }), datesOf(a)),
  },
  request_search: {
    skill: requestLookup,
    about: `Number and cards of requests. Options: requestType ${keys(REQUEST_TYPE)}, status ${keys(REQUEST_STATUS)}, startDate, endDate; or ref for one request number.`,
    build: (a) =>
      text(a.ref)
        ? byRef(a)
        : question((q) => ({ question: q }), optionOf(a.requestType, REQUEST_TYPE, 'request type'), optionOf(a.status, REQUEST_STATUS, 'request status'), datesOf(a)),
  },
  document_counts: {
    skill: documentCounts,
    about: 'Agreements and certificates by status, waiting for signature, expiring. Options: startDate, endDate (date created; default all dates).',
    build: (a) => question((q) => ({ question: q }), datesOf(a)),
  },
  document_search: {
    skill: documentLookup,
    about: `Number and cards of documents. Options: client (the other party), status ${keys(DOCUMENT_STATUS)}, startDate, endDate (date created); or ref for one document number.`,
    build: (a) =>
      text(a.ref)
        ? byRef(a)
        : question((q) => ({ question: q, party: text(a.client) }), optionOf(a.status, DOCUMENT_STATUS, 'document status'), datesOf(a)),
  },
  verification_counts: {
    skill: verificationCounts,
    about: 'Device verification (Safe, Caution, Danger; done and due) for one month, as counts. Options: startDate, endDate (within one month; default this month).',
    build: (a) => question((q) => ({ question: q }), datesOf(a)),
  },
  verification_search: {
    skill: verificationList,
    about: `Number and cards of devices by verification status ${keys(CONDITION)}, or all still to verify when no status is given. Options: status, startDate, endDate.`,
    build: (a) => question((q) => ({ question: q }), optionOf(a.status, CONDITION, 'verification status'), datesOf(a)),
  },
  movement_totals: {
    skill: movementSummary,
    about: 'Goods receipts, goods issues and open dispatches for a period (default this month), and total stock now, for all products together: if the question is about one product’s receipts or issues, also say so in cannotAnswer. Options: startDate, endDate.',
    build: (a) => question((q) => ({ question: q }), datesOf(a)),
  },
  stock_search: {
    skill: stockLookup,
    about: 'Stock on hand now for a product (needs: product), or one stock transaction by TXN or courier number (needs: ref).',
    build: (a) => {
      const ref = text(a.ref);
      const txn = ref.match(/^txn[-\s]?(\d{1,10})$/i);
      if (ref) return { params: txn ? { txn: txn[1] } : { awb: ref } };
      return needs(a, 'product') || { params: { product: text(a.product) } };
    },
  },
  my_inbox: { skill: inbox, about: 'Approvals, reviews and updates waiting for this user. No options.', build: () => ({ params: {} }) },
});

/** Names shown in a card, so they can be hidden even if TYLO ONE's name list is a few minutes old. */
function namesInCard(card) {
  const out = [];
  for (const item of card?.items || []) {
    out.push(item.client, item.clientName, item.hcwName, item.party, item.custodianName, item.spocName);
    if (card.kind === 'records') {
      for (const f of Array.isArray(item.fields) ? item.fields : []) {
        if (/^(custodian|recipient|vendor|hcw|client)$/i.test(f.label)) out.push(f.value);
      }
      if (card.label === 'Documents') out.push(item.sub);
      if (card.label === 'Client summary') out.push(...String(item.title || '').replace(/ and \d+ more$/, '').split(', '));
    }
  }
  return out.filter(Boolean);
}

/** Figures worth giving the AI from a card: totals only, never record details. */
function figuresInCard(toolName, card) {
  const items = card?.items || [];
  if (toolName === 'client_summary') return (items[0]?.fields || []).map((f) => `${f.label}: ${f.value}`);
  if (toolName === 'client_programmes') {
    return items.map((p) => `${p.programName || 'Programme'}: PO value ${p.poTotal || 'not set'}, billed ${p.poBilled || 'not set'}, balance ${p.poBalance || 'not set'}`);
  }
  return [];
}

/** What one finished lookup tells the AI. Anything that may hold a name goes through the masker. */
export function resultForAi(toolName, run, masker) {
  const { skill } = ZEN_TOOLS[toolName];
  if (run.status === 'forbidden') return 'This user does not have access to that module, so no figures are available.';
  if (run.status !== 'ok') return 'This could not be loaded right now.';
  if (run.noMatch) return 'No client matches that name among those this user can see.';
  if (toolName === 'movement_totals') return `${run.context}\nThese movement figures are for all products together. If one product was asked about, give the total and say it covers all products.`;
  if (skill.privacy === 'ai_context') return run.context;
  const lines = [run.text, ...figuresInCard(toolName, run.card)];
  return masker.mask(lines.join('\n'), namesInCard(run.card));
}
