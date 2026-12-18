/**
 * Skill: the user's own unread items ("What's waiting for me?", "Any approvals for me?", "my notifications").
 * Privacy: server_only. Notification titles can name people, so they go straight to the user's
 * browser and never to the AI.
 * Access: notifications:read, and only ever the signed-in user's own inbox.
 */
import { formatDateTime } from '../../../utils/dateFormat.js';
import { isHowTo, plural } from './askShared.js';
import { zenAccess, zenLoaders } from './readOnlyData.js';
import { recordsCard } from './recordsCard.js';

const WAITING_RE =
  /\b(?:waiting|pending|left|due|needed|required|anything|something|approvals?)\b.*\b(?:for|from|on|with|by)\s+me\b|\bneeds?\s+my\b|\bdo i (?:have|need)\b.*\b(?:approv\w*|reviews?|pending|notifications?|alerts?|to do|tasks?)\b|\bwhat (?:should|must|do) i (?:need to )?(?:do|act on|approve|review)\b(?=\s*(?:today|now|next|first|\?|$))/i;
const MINE_RE =
  /\bmy\s+(?:\w+\s+){0,2}(?:notifications?|approvals?|reviews|alerts?|inbox|tasks?|to-?dos?|action items?|pending (?:items?|work|actions?))\b|\b(?:unread|new)\s+(?:notifications?|alerts?)\b|\bhow many notifications?\b/i;

export default {
  id: 'my_inbox',
  title: 'What is waiting for the user',
  privacy: 'server_only',

  match(text) {
    const t = String(text || '');
    if (isHowTo(t)) return null;
    return WAITING_RE.test(t) || MINE_RE.test(t) ? {} : null;
  },

  canUse: ({ user, permissions }) =>
    Boolean(user?._id) && zenAccess.hasPermission(permissions, zenAccess.PERMISSIONS.NOTIFICATIONS_READ),

  async run({ user }) {
    const { approvals, reviews, updates } = await zenLoaders.inboxFor(user);
    const actions = [...approvals.map((n) => [n, 'Approval']), ...reviews.map((n) => [n, 'Review'])];
    const shown = actions.length ? actions : updates.map((n) => [n, 'Update']);
    const bits = [];
    if (approvals.length) bits.push(plural(approvals.length, 'approval'));
    if (reviews.length) bits.push(plural(reviews.length, 'review'));
    const extra = updates.length ? ` You also have ${plural(updates.length, 'unread update')}.` : '';
    let text = 'Nothing is waiting for you: no unread approvals, reviews or important updates.';
    if (bits.length) {
      text = `${bits.join(' and ')} ${actions.length === 1 ? 'is' : 'are'} waiting for you.${extra}`;
    } else if (updates.length) {
      text = `No approvals or reviews are waiting for you. You have ${plural(updates.length, 'unread update')}.`;
    }
    return {
      text,
      card: recordsCard({
        label: 'Waiting for you',
        items: shown.map(([n, type]) => ({
          id: n._id,
          title: n.title || 'Notification',
          fields: { Type: type, Received: formatDateTime(n.groupedAt || n.createdAt) },
        })),
        to: '/notifications',
        linkLabel: 'Open Notifications',
      }),
      resultCount: actions.length + updates.length,
    };
  },

  forbiddenText: 'You don’t have access to Notifications. Ask your admin if you need it.',
};
