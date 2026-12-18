/**
 * Skills: Request One.
 *  - request_lookup (server_only): one request by number, or a list ("Which repair requests are pending?").
 *    Phone numbers, addresses, names and budgets are never included.
 *  - request_counts (ai_context): counts by type and status only.
 * Access and visibility: the same as Request One (own requests, their reports', types they process).
 */
import { formatDate } from '../../../utils/dateFormat.js';
import { escapeRegex } from '../../../utils/escapeRegex.js';
import { inr } from './financeShared.js';
import { extractIdentifier, inRange, isHowTo, parseDateRange, plural, tally, wantsCount, wantsList } from './askShared.js';
import { zenAccess, zenLoaders } from './readOnlyData.js';
import { recordsCard } from './recordsCard.js';

const STATUS_LABELS = {
  REQUESTED: 'Requested (awaiting approval)',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
  COMPLETED: 'Completed',
};
const REQUEST_RE = /\b(requests?|request one|reimbursements?)\b/i;
/** Camp requests belong to Camp One, not Request One. */
const CAMP_REQUEST_RE = /\brequests?\b.*\bcamps?\b|\bcamps?\b.*\brequests?\b|\bclarification|\binfo(?:rmation)? requested\b/i;

const TYPES = [
  [/\b(repairs?|service|maintenance)\b/i, ['REPAIR', 'MAINTENANCE']],
  [/\b(goods|issuance|logistics|dispatch|movement)\b/i, ['LOGISTICS', 'MOVEMENT']],
  [/\btrainings?\b/i, ['TRAINING']],
  [/\b(reimbursements?|finance one|expenses?)\b/i, ['REIMBURSEMENT']],
  [/\b(hiring|recruit\w*)\b/i, ['HIRING']],
  [/\bmaster one\b/i, ['MASTER_ADD']],
  [/\bother requests?\b/i, ['OTHER']],
];
const STATUSES = [
  [/\b(pending|awaiting|waiting|open|unapproved)\b/i, 'REQUESTED'],
  [/\bapproved\b/i, 'APPROVED'],
  [/\brejected\b/i, 'REJECTED'],
  [/\bcancell?ed\b/i, 'CANCELLED'],
  [/\b(completed|closed)\b/i, 'COMPLETED'],
];

const requestTypesIn = (text) => TYPES.find(([re]) => re.test(text))?.[1] || null;
const requestStatusIn = (text) => STATUSES.find(([re]) => re.test(text))?.[1] || '';

export function isRequestQuestion(text) {
  const t = String(text || '');
  if (!REQUEST_RE.test(t) || isHowTo(t)) return false;
  return /\brequest one\b/i.test(t) || !CAMP_REQUEST_RE.test(t);
}

function requestItem(r) {
  return {
    id: r._id,
    title: r.requestNumber || 'Request',
    sub: zenLoaders.requestTypeLabel(r.requestType),
    fields: {
      Status: STATUS_LABELS[r.status] || r.status,
      Progress: r.requestType === 'HIRING' ? zenLoaders.hiringProgressLabels[r.hiringProgress] : '',
      Item: r.assetName || r.trainingName || r.logisticsKind || r.otherSubcategory || r.expenseCategory || '',
      Amount: r.requestType === 'REIMBURSEMENT' && Number(r.amount) ? inr(r.amount) : '',
      Raised: formatDate(r.createdAt),
    },
  };
}

const canUse = ({ permissions }) => zenAccess.canReadRequests(permissions);

export const requestLookup = {
  id: 'request_lookup',
  title: 'A Request One request, or a list of them',
  privacy: 'server_only',

  match(text) {
    const t = String(text || '');
    if (!isRequestQuestion(t)) return null;
    const identifier = wantsCount(t) ? '' : extractIdentifier(t);
    if (identifier) return { identifier };
    return wantsList(t) ? { question: t } : null;
  },

  canUse,

  async run({ params, user, permissions, now = new Date() }) {
    const card = (rows) =>
      recordsCard({ label: 'Requests', items: rows.map(requestItem), to: '/request-one', linkLabel: 'Open Request One' });
    if (params.identifier) {
      const exact = new RegExp(`^${escapeRegex(params.identifier)}$`, 'i');
      const rows = await zenLoaders.requestsFor(user, permissions, { requestNumber: exact });
      const r = rows[0];
      return {
        text: r
          ? `Request ${r.requestNumber} (${zenLoaders.requestTypeLabel(r.requestType)}) is ${STATUS_LABELS[r.status] || r.status}.`
          : `I couldn’t find request “${params.identifier}” among the requests you can see. Check the number, or search in Request One.`,
        card: card(rows),
        resultCount: rows.length,
      };
    }
    const types = requestTypesIn(params.question);
    const status = requestStatusIn(params.question);
    const range = parseDateRange(params.question, now);
    const rows = (
      await zenLoaders.requestsFor(user, permissions, {
        ...(types ? { requestType: { $in: types } } : {}),
        ...(status ? { status } : {}),
      })
    ).filter((r) => inRange(r.createdAt, range));
    const filters = [
      types ? zenLoaders.requestTypeLabel(types[0]) : '',
      status ? STATUS_LABELS[status] : '',
      range ? `raised ${range.label}` : '',
    ].filter(Boolean).join(', ');
    const suffix = filters ? ` (${filters})` : '';
    return {
      text: rows.length
        ? `I found ${plural(rows.length, 'request')} you can see${suffix}.`
        : `There are no matching requests that you can see${suffix}.`,
      card: card(rows),
      resultCount: rows.length,
    };
  },

  forbiddenText: 'You don’t have access to Request One. Ask your admin if you need it.',
};

export function summarizeRequests(rows, range = null) {
  const scope = range ? `raised ${range.label}` : 'all dates';
  if (!rows.length) return `Request One (requests this user can see, ${scope}): none.`;
  const type = (r) => zenLoaders.requestTypeLabel(r.requestType);
  return [
    `Request One (requests this user can see, ${scope}): ${rows.length} total.`,
    `- Status: ${tally(rows, (r) => STATUS_LABELS[r.status] || r.status)}`,
    `- Awaiting approval by type: ${tally(rows.filter((r) => r.status === 'REQUESTED'), type)}`,
    `- All by type: ${tally(rows, type)}`,
  ].join('\n');
}

export const requestCounts = {
  id: 'request_counts',
  title: 'Request One counts by type and status',
  privacy: 'ai_context',

  match(text) {
    const t = String(text || '');
    if (!isRequestQuestion(t)) return null;
    return wantsCount(t) || requestStatusIn(t) || /\bstatus\b/i.test(t) ? { question: t } : null;
  },

  canUse,

  async run({ params, user, permissions, now = new Date() }) {
    const range = parseDateRange(params.question, now);
    const rows = (await zenLoaders.requestsFor(user, permissions)).filter((r) => inRange(r.createdAt, range));
    return {
      context: `${summarizeRequests(rows, range)}\nWhere to see it: Request One (filter by type and status).`,
      resultCount: rows.length,
    };
  },

  forbiddenContext: 'This user does not have access to Request One. Say so politely and do not guess any numbers.',
};
