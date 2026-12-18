/**
 * Skills: Document One.
 *  - document_lookup (server_only): a document by number or party, or a list ("Which agreements expire soon?").
 *    Cards name the other party, so they never reach the AI. Emails, phone numbers, signing links and
 *    document contents are never included.
 *  - document_counts (ai_context): counts by status and expiry only.
 * Access: agreements:read or agreements:write, the same as Document One.
 */
import { formatDate } from '../../../utils/dateFormat.js';
import { escapeRegex } from '../../../utils/escapeRegex.js';
import {
  addDays,
  coreCompanyName,
  extractIdentifier,
  extractNames,
  inRange,
  isHowTo,
  istDay,
  parseDateRange,
  plural,
  tally,
  wantsCount,
  wantsList,
} from './askShared.js';
import { zenAccess, zenLoaders } from './readOnlyData.js';
import { recordsCard } from './recordsCard.js';

const DOC_RE = /\b(agreements?|mous?|contracts?|certificates?|document one|signatures?|unsigned|letters?)\b/i;
const DOC_NUMBER_RE = /\b((?:AGR|DOC|CRT)-\d+)\b/i;
export const EXPIRING_DAYS = 30;

const canUse = ({ permissions }) =>
  zenAccess.hasPermission(permissions, zenAccess.PERMISSIONS.AGREEMENTS_READ) ||
  zenAccess.hasPermission(permissions, zenAccess.PERMISSIONS.AGREEMENTS_WRITE);

const isPending = (a) => a.status === 'SENT' || a.status === 'PARTIALLY_SIGNED';

/** Same rule as the Tracking Dashboard: active agreements past their end date, or within 30 days of it. */
export function expiryState(a, today) {
  if (a.status === 'EXPIRED') return 'expired';
  const end = istDay(a.endDate);
  if ((a.status !== 'ACTIVE' && a.status !== 'EXPIRING') || !end) return '';
  if (end < today) return 'expired';
  return end <= addDays(today, EXPIRING_DAYS) ? 'expiring' : '';
}

/** What a question asks for: [words, how Zen says it, which documents]. First match wins. */
const VIEWS = [
  [/\bexpired\b/i, 'already expired', (a, today) => expiryState(a, today) === 'expired'],
  [/\b(expir\w*|renew\w*|ending)\b/i, `expiring in the next ${EXPIRING_DAYS} days`, (a, today) => expiryState(a, today) === 'expiring'],
  [/\b(pending|unsigned|awaiting|waiting|not signed|partially)\b/i, 'pending signature', isPending],
  [/\bdrafts?\b/i, 'in draft', (a) => (a.status || 'DRAFT') === 'DRAFT'],
  [/\b(declined|rejected)\b/i, 'declined', (a) => a.status === 'DECLINED'],
  [/\bterminated\b/i, 'terminated', (a) => a.status === 'TERMINATED'],
  [/\bactive\b/i, 'active', (a) => a.status === 'ACTIVE'],
  [/\b(completed|signed)\b/i, 'completed or active', (a) => a.status === 'COMPLETED' || a.status === 'ACTIVE'],
];

function documentItem(a) {
  return {
    id: a._id,
    title: a.agreementNumber || a.title || 'Document',
    sub: a.partyName || '',
    to: `/document-one/${a._id}`,
    fields: {
      Title: a.agreementNumber ? a.title : '',
      Status: zenLoaders.agreementStatusLabel(a.status),
      Start: formatDate(a.startDate),
      Ends: formatDate(a.endDate),
      Sent: formatDate(a.sentAt),
      Certificate: a.certificateId,
    },
  };
}

export const documentLookup = {
  id: 'document_lookup',
  title: 'A Document One document, or a list of them',
  privacy: 'server_only',

  match(text) {
    const t = String(text || '');
    if (isHowTo(t)) return null;
    const number = t.match(DOC_NUMBER_RE);
    if (number) return { identifier: number[1] };
    if (!DOC_RE.test(t) || /\b(assets?|devices?)\b/i.test(t)) return null;
    const identifier = wantsCount(t) ? '' : extractIdentifier(t);
    if (identifier) return { identifier };
    const party = extractNames(t.replace(/\bwith\b/gi, 'for')).party;
    return wantsList(t) || party ? { question: t, party } : null;
  },

  canUse,

  async run({ params, now = new Date() }) {
    const card = (rows) =>
      recordsCard({ label: 'Documents', items: rows.map(documentItem), to: '/document-one', linkLabel: 'Open Document One' });
    if (params.identifier) {
      const exact = new RegExp(`^${escapeRegex(params.identifier)}$`, 'i');
      const rows = await zenLoaders.agreements({ $or: [{ agreementNumber: exact }, { certificateId: exact }] });
      const a = rows[0];
      return {
        text: a
          ? `${a.agreementNumber || params.identifier} is ${zenLoaders.agreementStatusLabel(a.status)}${a.endDate ? `, ending ${formatDate(a.endDate)}` : ''}.`
          : `I couldn’t find document “${params.identifier}”. Check the number, or search in Document One.`,
        card: card(rows),
        resultCount: rows.length,
      };
    }
    const today = istDay(now);
    const view = VIEWS.find(([re]) => re.test(params.question));
    const range = parseDateRange(params.question, now);
    const party = params.party ? new RegExp(escapeRegex(coreCompanyName(params.party)), 'i') : null;
    const rows = (await zenLoaders.agreements(party ? { partyName: party } : {}))
      .filter((a) => !view || view[2](a, today))
      .filter((a) => inRange(a.createdAt, range));
    const what = `${view ? ` ${view[1]}` : ''}${params.party ? ` for “${params.party}”` : ''}${range ? `, created ${range.label}` : ''}`;
    return {
      text: rows.length ? `I found ${plural(rows.length, 'document')}${what}.` : `There are no documents${what} in Document One.`,
      card: card(rows),
      resultCount: rows.length,
    };
  },

  forbiddenText:
    'You don’t have access to Document One, so I can’t look up agreements for you. Ask your admin if you need it.',
};

export function summarizeDocuments(rows, today, range = null) {
  const scope = range ? `created ${range.label}` : 'all dates';
  if (!rows.length) return `Document One (${scope}): no documents.`;
  const expiry = (state) => rows.filter((a) => expiryState(a, today) === state).length;
  return [
    `Document One (${scope}): ${rows.length} documents.`,
    `- Status: ${tally(rows, (a) => zenLoaders.agreementStatusLabel(a.status))}`,
    `- Waiting for a signature (pending or partially signed): ${rows.filter(isPending).length}`,
    `- Active agreements expiring within ${EXPIRING_DAYS} days: ${expiry('expiring')}; already past their end date: ${expiry('expired')}`,
  ].join('\n');
}

export const documentCounts = {
  id: 'document_counts',
  title: 'Document One counts by status and expiry',
  privacy: 'ai_context',

  match(text) {
    const t = String(text || '');
    if (!DOC_RE.test(t) || isHowTo(t)) return null;
    return wantsCount(t) || VIEWS.some(([re]) => re.test(t)) || /\bstatus\b/i.test(t) ? { question: t } : null;
  },

  canUse,

  async run({ params, now = new Date() }) {
    const range = parseDateRange(params.question, now);
    const rows = (await zenLoaders.agreements()).filter((a) => inRange(a.createdAt, range));
    return {
      context: `${summarizeDocuments(rows, istDay(now), range)}\nWhere to see it: Document One (filter by status).`,
      resultCount: rows.length,
    };
  },

  forbiddenContext: 'This user does not have access to Document One. Say so politely and do not guess any numbers.',
};
