/**
 * Skill: Camp Pipeline counts ("How many camps are pending confirmation?").
 * Privacy: ai_context. Only stage counts (no names, numbers or records) are given to the AI,
 * which then answers in one request.
 * Access: dashboards:read, the same permission as Home > Camp Pipeline, with the same user scoping.
 * Range: the dates in the question ("last month", "in November"), or the current calendar month,
 * the Home page's default.
 */
import { formatDate } from '../../../utils/dateFormat.js';
import { istDay, parseDateRange } from './askShared.js';
import { zenAccess, zenLoaders } from './readOnlyData.js';
import { isRequestQuestion } from './requests.js';

const COUNT_WORDS_RE =
  /\b(how many|count|number of|total|pending|overdue|status|summary|summari[sz]e|breakdown)\b/i;
const PIPELINE_WORDS_RE =
  /\b(camps?|pipeline|confirmations?|payments?|reviews?|refusals?|info(?:rmation)? requested|unassigned|hiring|planned|executed|cancel(?:l)?ed|cancellations?|hold|approvals?|requests?|assignments?|execution|financial)\b/i;

/** Same labels as the Home page's Camp Pipeline. */
export const PIPELINE_STATUS_LABELS = {
  review_pending: 'Review Pending',
  review_overdue: 'Review Overdue',
  request_rejected: 'Refusal',
  information_requested: 'Info Requested',
  unassigned: 'Unassigned',
  hiring_requested: 'Hiring Request',
  planned: 'Planned',
  executed: 'Executed',
  cancelled_by_tylo: 'Cancelled by Tylo',
  cancelled_by_client: 'Cancelled by Client',
  payment_not_checked: 'Pending Confirmation',
  payment_confirmed: 'Confirmed Payment',
  payment_hold: 'Hold',
  payment_done: 'Payment Done',
};
export const STAGE_LABELS = { request: 'Request', assignment: 'Assignment', execution: 'Execution', financial: 'Financial' };

const pad = (n) => String(n).padStart(2, '0');
const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function currentMonthRange(now = new Date()) {
  const from = new Date(now.getFullYear(), now.getMonth(), 1);
  const to = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  return { dateFrom: isoDay(from), dateTo: isoDay(to), from, to };
}

const sumOf = (board, stageId, pick) =>
  (board?.stages || [])
    .filter((s) => s.id === stageId)
    .flatMap((s) => s.statuses || [])
    .filter(pick)
    .reduce((n, s) => n + (Number(s.count) || 0), 0);
const executedInAll = (board) => sumOf(board, 'execution', (s) => s.value === 'executed') + sumOf(board, 'financial', () => true);
const cancelledInAll = (board) => sumOf(board, 'execution', (s) => /^cancelled/.test(s.value));

/** Compact, AI-friendly text: one line per stage with each status count. */
export function summarizePipelineBoard(board, range) {
  const lines = (board?.stages || []).map((stage) => {
    const label = STAGE_LABELS[stage.id] || stage.label || stage.id;
    const parts = (stage.statuses || []).map(
      (s) => `${PIPELINE_STATUS_LABELS[s.value] || s.label || s.value} ${Number(s.count) || 0}`,
    );
    return `- ${label}: ${parts.join(', ')}`;
  });
  return [
    `Camp Pipeline for this user, camp dates ${formatDate(range.from)} to ${formatDate(range.to)}${range.asked ? '' : " (the Home page's default range)"}:`,
    ...lines,
    `- Camps executed in all (Executed plus every Financial status, because completed camps move on to payment): ${executedInAll(board)}`,
    `- Camps cancelled in all (by the client and by Tylo): ${cancelledInAll(board)}`,
    `- Total camps: ${Number(board?.total) || 0}`,
  ].join('\n');
}

export default {
  id: 'camp_pipeline_counts',
  title: 'Camp Pipeline stage counts',
  privacy: 'ai_context',

  match(text) {
    const t = String(text || '');
    if (!COUNT_WORDS_RE.test(t) || !PIPELINE_WORDS_RE.test(t)) return null;
    // "Pending repair requests" is about Request One; only add camps when they are mentioned
    return isRequestQuestion(t) && !/\b(camps?|pipeline)\b/i.test(t) ? null : { question: t };
  },

  canUse: ({ permissions }) => zenAccess.hasPermission(permissions, zenAccess.PERMISSIONS.DASHBOARDS_READ),

  async run({ params, user, now = new Date() }) {
    const asked = parseDateRange(params?.question, now);
    const range = asked
      ? { dateFrom: asked.from, dateTo: asked.to, from: asked.from, to: asked.to, asked: true }
      : currentMonthRange(new Date(`${istDay(now)}T12:00:00`));
    const board = await zenLoaders.campPipelineBoard({ dateFrom: range.dateFrom, dateTo: range.dateTo }, user);
    return {
      context: `${summarizePipelineBoard(board, range)}\nWhere to see it: Home > Camp Pipeline (click a count to open those camps).`,
      resultCount: Number(board?.total) || 0,
    };
  },

  forbiddenContext:
    'This user does not have access to Camp Pipeline counts. Say so politely and do not guess any numbers.',
};
