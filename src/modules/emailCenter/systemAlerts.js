/**
 * Tells Super Admins by email when something serious goes wrong on the live site.
 * One email per kind of problem per hour, however often it happens.
 */
import { formatDateTime } from '../../utils/dateFormat.js';
import { withLetterhead } from './emailLayout.js';
import { isValidEmail } from '../../utils/identityNormalize.js';
import { isLiveSite } from '../clientMis/clientMis.runs.js';
import { userIsSuperAdmin } from '../users/systemRole.js';
import { User } from '../users/user.model.js';
import { isEmailRuleOn, queueEmail, sendNow } from './emailCenter.service.js';

const RULE = 'system-alert';
const HOUR = 60 * 60_000;
const ERROR_WINDOW_MS = 10 * 60_000;
/** One failed request is logged. This many within ten minutes is an outage worth an email. */
const ERROR_LIMIT = 5;

const lastSent = new Map();
/** Last known answer, so an alert still goes out when the database is what failed. */
let known = { on: true, to: [] };
let recentErrors = [];

async function readRecipients() {
  try {
    const users = await User.find({ isActive: true, isDeleted: false });
    known = {
      on: await isEmailRuleOn(RULE),
      to: users
        .filter((u) => userIsSuperAdmin(u) && isValidEmail(u.email) && !/\.local$/i.test(u.email))
        .map((u) => u.email),
    };
  } catch (error) {
    console.error('[system-alert] using the last known admins:', error?.message || error);
  }
  return known;
}

/** Never throws: an alert about a problem must not become another problem. */
export async function sendSystemAlert({ key, title, message, now = Date.now(), live = isLiveSite() }) {
  if (!live) return { sent: false, reason: 'not_live' };
  if (now - (lastSent.get(key) ?? -Infinity) < HOUR) return { sent: false, reason: 'already_sent' };
  lastSent.set(key, now);
  try {
    const { on, to } = await readRecipients();
    if (!on) return { sent: false, reason: 'rule_off' };
    if (!to.length) return { sent: false, reason: 'no_admins' };
    const subject = `TYLO ONE alert: ${title}`;
    const safe = String(message).replace(/[<>&"]/g, ' ');
    try {
      await queueEmail({
        triggerCode: RULE,
        templateCode: 'critical-action',
        to,
        payload: {
          subject, title, recipientName: 'Admin', message: safe, moduleLabel: 'System', reference: formatDateTime(new Date(now)),
        },
        priority: 'critical',
        // Several server processes can notice the same problem.
        dedupeKey: `system-alert:${key}:${Math.floor(now / HOUR)}`,
      });
    } catch {
      await sendNow({ to, subject, text: safe, html: withLetterhead({ text: safe, title, line: 'Needs immediate attention', moduleName: 'System alert' }) });
    }
    return { sent: true };
  } catch (error) {
    console.error('[system-alert] not sent:', error?.message || error);
    return { sent: false, reason: 'failed' };
  }
}

/** Called for every failed request. Only the route pattern is used: real addresses can hold private links. */
export function recordServerError({ route, now = Date.now(), live } = {}) {
  recentErrors = recentErrors.filter((e) => now - e.at < ERROR_WINDOW_MS);
  recentErrors.push({ at: now, route });
  if (recentErrors.length < ERROR_LIMIT) return Promise.resolve({ sent: false, reason: 'below_limit' });
  const routes = [...new Set(recentErrors.map((e) => e.route).filter(Boolean))].slice(0, 5);
  return sendSystemAlert({
    key: 'server-errors',
    title: 'Repeated server errors',
    message: `${recentErrors.length} requests failed in the last 10 minutes${routes.length ? `: ${routes.join(', ')}` : ''}. Check the server log.`,
    now,
    live,
  });
}

export function recordCrash(error) {
  return sendSystemAlert({
    key: 'unexpected-error',
    title: 'Unexpected server error',
    message: `${String(error?.name || 'Error')}: ${String(error?.message || error).slice(0, 200)}. Check the server log.`,
  });
}

/** Learns who to tell while the database is healthy. */
export async function startSystemAlerts() {
  if (isLiveSite()) await readRecipients();
}

export function resetSystemAlertsForTests() {
  lastSent.clear();
  recentErrors = [];
  known = { on: true, to: [] };
}
