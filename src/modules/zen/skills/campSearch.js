/**
 * Skill: camps by client, city, status and dates ("Camps for Demo Pharma in Pune last month",
 * "Which camps are unassigned tomorrow?", "How many camps for Demo Pharma in November?").
 * Privacy: server_only. Cards name the HCW, so they go straight to the user's browser, never to the
 * AI. HCW phone numbers, doctors, selfies and GPS points are never included.
 * Access: Camp One read, limited to the programmes the user may see. Dates default to this month,
 * like Home > Camp Pipeline.
 */
import { escapeRegex } from '../../../utils/escapeRegex.js';
import { coreCompanyName, extractNames, isHowTo, parseDateRange, plural, stripDatePhrases, thisMonth, wantsList } from './askShared.js';
import { campItem } from './campLookup.js';
import { PIPELINE_STATUS_LABELS } from './campPipeline.js';
import { zenAccess, zenLoaders } from './readOnlyData.js';

const MAX_ITEMS = 5;

const EXECUTED = ['executed', 'payment_not_checked', 'payment_confirmed', 'payment_hold', 'payment_done'];

/** Question words → Camp Pipeline statuses. First match wins, so specific phrases come first. */
const STATUS_WORDS = [
  [/\b(pending confirmations?|confirmations? pending|awaiting confirmation)\b/i, ['payment_not_checked']],
  [/\bhold\b/i, ['payment_hold']],
  [/\b(confirmed payments?|payments? confirmed)\b/i, ['payment_confirmed']],
  [/\b(payments? (?:done|completed)|paid)\b/i, ['payment_done']],
  [/\b(un-?assigned|not assigned|without (?:an? )?hcw|no hcw)\b/i, ['unassigned']],
  [/\bhiring\b/i, ['hiring_requested']],
  [/\b(info(?:rmation)? requested|clarification)\b/i, ['information_requested']],
  [/\b(refus\w*|reject\w*)\b/i, ['request_rejected']],
  [/\bcancel\w*\s+by\s+(?:the\s+)?client\b/i, ['cancelled_by_client']],
  [/\bcancel\w*\s+by\s+tylo\b/i, ['cancelled_by_tylo']],
  [/\bcancel\w*\b/i, ['cancelled_by_tylo', 'cancelled_by_client']],
  [/\boverdue\b/i, ['review_overdue']],
  [/\b(pending (?:review|approval)|reviews? pending|awaiting (?:review|approval))\b/i, ['review_pending', 'review_overdue']],
  // A completed camp moves on to the payment stage, and still counts as executed
  [/\b(executed|completed|done)\b/i, EXECUTED],
  [/\bplanned\b/i, ['planned']],
  [/\bpending\b/i, ['review_pending', 'review_overdue', 'unassigned', 'payment_not_checked']],
];

export const campStatusesIn = (text) => STATUS_WORDS.find(([re]) => re.test(text))?.[1] || null;

const statusLabel = (statuses) =>
  statuses === EXECUTED
    ? 'Executed, including those now in payment'
    : statuses.map((s) => PIPELINE_STATUS_LABELS[s]).join(' or ');

export default {
  id: 'camp_search',
  title: 'Camps by client, city, status and dates',
  privacy: 'server_only',

  match(text) {
    const t = String(text || '');
    if (!/\bcamps?\b/i.test(t) || isHowTo(t) || /\b(payouts?|programmes?|programs?|requests?)\b/i.test(t)) return null;
    const { party, place } = extractNames(t);
    if (party || place) return { question: t, party, place };
    return wantsList(t) && /\bcamps\b/i.test(t) && !/\b(pipeline|schedule)\b/i.test(t) ? { question: t, party: '', place: '' } : null;
  },

  canUse: ({ user }) => zenAccess.canAccessCampModule(user),

  async run({ params, user, now = new Date() }) {
    const range = parseDateRange(params.question, now) || thisMonth(now);
    const extra = [];
    if (params.party) extra.push({ clientName: new RegExp(escapeRegex(coreCompanyName(params.party)), 'i') });
    if (params.place) {
      const place = new RegExp(escapeRegex(params.place), 'i');
      extra.push({ $or: [{ city: place }, { state: place }] });
    }
    // Client names in the question may themselves contain a status word ("Hold Pharma")
    const rest = [params.party, params.place].filter(Boolean).reduce((t, n) => t.replace(n, ' '), stripDatePhrases(params.question));
    const statuses = campStatusesIn(rest);
    const all = await zenLoaders.campsInRange(user, range, extra);
    const rows = statuses ? all.filter((c) => statuses.includes(zenLoaders.campStageStatus(c, now).status)) : all;
    const clients = [...new Set(rows.map((c) => String(c.clientName || '').trim()).filter(Boolean))];
    const what = [
      params.party ? ` for ${clients.length === 1 ? clients[0] : `“${params.party}”`}` : '',
      params.place ? ` in ${params.place}` : '',
      statuses ? ` (${statusLabel(statuses)})` : '',
      `, ${range.label}`,
    ].join('');
    return {
      text: rows.length
        ? `I found ${plural(rows.length, 'camp')}${what}.`
        : `I couldn’t find any camps${what}, among the camps you can see. Try other dates, or check the spelling.`,
      card: rows.length
        ? {
            kind: 'camps',
            query: params.party || params.place,
            items: rows.slice(0, MAX_ITEMS).map((c) => campItem(c, now)),
            more: Math.max(0, rows.length - MAX_ITEMS),
          }
        : null,
      resultCount: rows.length,
    };
  },

  forbiddenText: 'You don’t have access to Camp One, so I can’t look up camps for you. Ask your admin if you need it.',
};
