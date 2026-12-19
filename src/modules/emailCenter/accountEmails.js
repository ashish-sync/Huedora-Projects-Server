/**
 * Account & Security emails. They tell people about their own account, so a problem
 * sending one is logged and never breaks the sign-in or password change behind it.
 */
import { formatDateTime } from '../../utils/dateFormat.js';
import { isValidEmail } from '../../utils/identityNormalize.js';
import { sendSystemAlert } from './systemAlerts.js';
import { queueEmail, sendPrivateEmail } from './emailCenter.service.js';

export const PASSWORD_RESET_RULE = 'account-password-reset';
const SECURITY_RULE = 'account-security';
const HOUR = 60 * 60_000;
/** This many different accounts locked within an hour looks like someone guessing passwords. */
const LOCK_ALERT_ACCOUNTS = 3;

/** Seeded and migrated logins use @tylo.local, which is not a real mailbox. */
export function canReceiveEmail(user) {
  return isValidEmail(user?.email) && !/\.local$/i.test(String(user.email).trim());
}

/** Names go into HTML, so anything that could be read as markup is dropped. */
const nameOf = (user) => String(user?.fullName || '').replace(/[<>&"]/g, '').trim() || 'there';

export async function sendPasswordResetEmail({ user, url, minutes }) {
  return sendPrivateEmail({
    triggerCode: PASSWORD_RESET_RULE,
    templateCode: 'account-password-reset',
    to: user.email,
    payload: { recipientName: nameOf(user), actionUrl: url, minutes },
    hide: { actionUrl: '(link hidden for security)' },
    meta: { userId: String(user._id) },
  });
}

async function sendSecurityNotice(user, { title, message, dedupeKey = '' }) {
  if (!canReceiveEmail(user)) return;
  try {
    await queueEmail({
      triggerCode: SECURITY_RULE,
      templateCode: 'account-security',
      to: [user.email],
      payload: { subject: `TYLO ONE: ${title}`, title, recipientName: nameOf(user), message },
      priority: 'critical',
      dedupeKey,
      meta: { userId: String(user._id) },
    });
  } catch (error) {
    console.error('[account-email] not queued:', error?.message || error);
  }
}

export function notifyPasswordChanged(user, { byAdmin = false } = {}) {
  const when = formatDateTime(new Date());
  return sendSecurityNotice(user, {
    title: 'Your password was changed',
    message: byAdmin
      ? `An administrator changed your TYLO ONE password on ${when}. If you did not expect this, contact your administrator.`
      : `Your TYLO ONE password was changed on ${when}. If this was not you, use Forgot Password on the sign-in page now and tell your administrator.`,
  });
}

/** Tells both addresses. The old one may belong to a stranger, so it is not told the new address. */
export function notifyEmailChanged(user, oldEmail) {
  const when = formatDateTime(new Date());
  const person = { _id: user._id, fullName: user.fullName };
  return Promise.all([
    sendSecurityNotice({ ...person, email: oldEmail }, {
      title: 'Your sign-in email was changed',
      message: `An administrator changed the email for your TYLO ONE account on ${when}. This address no longer signs in. If you did not expect this, contact your administrator.`,
    }),
    sendSecurityNotice({ ...person, email: user.email }, {
      title: 'Your sign-in email was changed',
      message: `From ${when}, sign in to TYLO ONE with ${user.email}. Your password has not changed. If you did not expect this, contact your administrator.`,
    }),
  ]);
}

const recentLocks = new Map();

export async function notifyAccountLocked(user, { minutes, now = Date.now() }) {
  for (const [id, at] of recentLocks) if (now - at > HOUR) recentLocks.delete(id);
  recentLocks.set(String(user._id), now);
  if (recentLocks.size >= LOCK_ALERT_ACCOUNTS) {
    void sendSystemAlert({
      key: 'account-locks',
      title: 'Several accounts locked',
      message: `${recentLocks.size} accounts were locked in the last hour after repeated wrong passwords. Someone may be guessing passwords. Check the failed sign-ins in the activity log.`,
    });
  }
  await sendSecurityNotice(user, {
    title: 'Your account is locked for a short time',
    message: `There were too many wrong password attempts, so sign-in is locked for ${minutes} minutes. If this was not you, change your password and tell your administrator.`,
    dedupeKey: `account-locked:${user._id}:${Math.floor(now / HOUR)}`,
  });
}
