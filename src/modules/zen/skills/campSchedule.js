/**
 * Skill: upcoming camps ("How many camps today?", "What's tomorrow's schedule?", "camps this month").
 * Privacy: ai_context. Only counts by day and slot go to the AI.
 * Access: dashboards:read, the same as Home > Camp Schedule, scoped to the user's programmes.
 */
import { formatDate } from '../../../utils/dateFormat.js';
import { zenAccess, zenLoaders } from './readOnlyData.js';

const SCHEDULE_WORDS_RE =
  /\b(today|tonight|tomorrow|day after|this week|rest of (?:the )?month|this month|upcoming|schedule[sd]?|scheduled|slots?|morning|noon|evening)\b/i;
const CAMP_RE = /\b(camps?)\b/i;

const BUCKETS = [
  ['today', 'Today'],
  ['tomorrow', 'Tomorrow'],
  ['dayAfter', 'Day after tomorrow'],
  ['restOfMonth', 'Rest of month'],
];

export function summarizeSchedule(matrix) {
  const d = matrix?.dates || {};
  const dateOf = {
    today: formatDate(d.today),
    tomorrow: formatDate(d.tomorrow),
    dayAfter: formatDate(d.dayAfter),
    restOfMonth: d.restOfMonthFrom && d.restOfMonthTo ? `${formatDate(d.restOfMonthFrom)} to ${formatDate(d.restOfMonthTo)}` : '',
  };
  const lines = BUCKETS.map(([key, label]) => {
    const slots = (matrix?.rows || []).map((r) => `${r.campSlot} ${Number(r[key]) || 0}`).join(', ');
    return `- ${label}${dateOf[key] ? ` (${dateOf[key]})` : ''}: ${Number(matrix?.totals?.[key]) || 0} camps (${slots})`;
  });
  return [`Camp Schedule for this user (Home > Camp Schedule, upcoming camps not cancelled):`, ...lines].join('\n');
}

export default {
  id: 'camp_schedule',
  title: 'Upcoming camps by day and slot',
  privacy: 'ai_context',

  match(text) {
    const t = String(text || '');
    return CAMP_RE.test(t) && SCHEDULE_WORDS_RE.test(t) ? {} : null;
  },

  canUse: ({ permissions }) => zenAccess.hasPermission(permissions, zenAccess.PERMISSIONS.DASHBOARDS_READ),

  async run({ user, now = new Date() }) {
    const matrix = await zenLoaders.campSchedule(now, user);
    return {
      context: `${summarizeSchedule(matrix)}\nWhere to see it: Home > Camp Schedule (click a count to open those camps in Camp One).`,
      resultCount: Number(matrix?.totals?.today || 0) + Number(matrix?.totals?.restOfMonth || 0),
    };
  },

  forbiddenContext: 'This user does not have access to the Camp Schedule. Say so politely and do not guess any numbers.',
};
