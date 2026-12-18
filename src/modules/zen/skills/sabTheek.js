/**
 * Skill: Sab Theek today ("How many selfies are pending?", "Any GPS mismatch today?", "Sab Theek summary").
 * Privacy: ai_context. Only today's counts (selfies, exceptions) go to the AI; no HCW names,
 * selfies, GPS points or camp IDs.
 * Access: Camp One read (camp system roles), limited to the user's programmes, like Sab Theek itself.
 */
import { formatDate } from '../../../utils/dateFormat.js';
import { zenAccess, zenLoaders } from './readOnlyData.js';

const SAB_THEEK_RE =
  /\b(sab ?theek|monitoring|selfies?|attendance|gps|location mismatch|punctuality|late|in[- ]time|check[- ]?ins?|attention required|exceptions?)\b/i;

export function summarizeMonitoring(payload) {
  const s = payload?.summary || {};
  const labels = zenLoaders.monitoringExceptionLabels;
  const exceptions = Object.entries(s.byException || {})
    .map(([code, n]) => `${labels[code] || code} ${Number(n) || 0}`)
    .join(', ');
  const attendance = new Map();
  for (const row of payload?.rows || []) {
    const label = row.attendanceLabel || 'Awaiting';
    attendance.set(label, (attendance.get(label) || 0) + 1);
  }
  const attendanceText = [...attendance.entries()].map(([k, n]) => `${k} ${n}`).join(', ');
  return [
    `Sab Theek for today (${formatDate(payload?.date)}), camps with an assigned HCW that are not cancelled: ${Number(s.total) || 0}.`,
    `- In-time selfies uploaded: ${Number(s.selfiesUploaded) || 0}; awaiting upload: ${Number(s.awaitingUpload) || 0}`,
    `- Attendance: ${attendanceText || 'none yet'}`,
    `- Camps needing attention: ${Number(s.attentionRequired) || 0}`,
    `- Exceptions: ${exceptions || 'none'}`,
  ].join('\n');
}

export default {
  id: 'sab_theek_today',
  title: 'Sab Theek monitoring counts for today',
  privacy: 'ai_context',

  match(text) {
    return SAB_THEEK_RE.test(String(text || '')) ? {} : null;
  },

  canUse: ({ user }) => zenAccess.canAccessCampModule(user),

  async run({ user, now = new Date() }) {
    const payload = await zenLoaders.monitoringToday(user, now);
    return {
      context: `${summarizeMonitoring(payload)}\nWhere to see it: Sab Theek (filter by attendance or selfie status to see the camps).`,
      resultCount: Number(payload?.summary?.total) || 0,
    };
  },

  forbiddenContext: 'This user does not have access to Sab Theek. Say so politely and do not guess any numbers.',
};
