import {
  isEmailReplyConfigured,
  isEmailReplyEnabled,
  sendTransactionalEmail,
} from './communications/services/emailClient.js';
import { formatDate } from '../../utils/dateFormat.js';
import { detailsHtml, emailHtml, escapeHtml, noteHtml, textHtml } from '../emailCenter/emailLayout.js';

export function isCampStakeholderEmailEnabled() {
  if (process.env.CAMP_STAKEHOLDER_EMAIL_ENABLED === 'false') return false;
  if (process.env.CAMP_STAKEHOLDER_EMAIL_ENABLED === 'true') {
    return isEmailReplyEnabled() && isEmailReplyConfigured();
  }
  return isEmailReplyEnabled() && isEmailReplyConfigured();
}

export function buildCampStakeholderEmail({
  title,
  body,
  camp = {},
  recipientName = '',
  audience = 'coordinator',
}) {
  const campLabel = camp.campId || 'Camp';
  const subjectPrefix = audience === 'manager' ? '[Manager copy] ' : '';
  const subject = `${subjectPrefix}${title}`;
  const greeting = recipientName ? `Hello ${recipientName},` : 'Hello,';
  const audienceNote = audience === 'manager'
    ? 'You are receiving this email because you are the reporting manager for an assigned camp coordinator on this Client.'
    : 'You are receiving this email because you are assigned as a coordinator for this Client in Client Master.';

  const lines = [
    greeting,
    '',
    title,
    '',
    body,
    '',
    `Camp: ${campLabel}`,
    camp.clientName ? `Client: ${camp.clientName}` : '',
    camp.campaignName ? `Method: ${camp.campaignName}` : '',
    camp.campDate ? `Camp date: ${camp.campDate}` : '',
    '',
    audienceNote,
    '',
    '— TYLO One / Camp One',
  ].filter(Boolean);

  return {
    subject,
    text: lines.join('\n'),
    html: emailHtml({
      title: escapeHtml(title),
      line: audience === 'manager' ? 'Copy for the reporting manager' : 'For the assigned coordinator',
      moduleName: 'Camp One',
      body: [
        textHtml(greeting),
        textHtml(body),
        detailsHtml([
          ['Camp', campLabel],
          ['Client', camp.clientName],
          ['Method', camp.campaignName],
          ['Camp date', formatDate(camp.campDate)],
        ].filter(([, value]) => value).map(([label, value]) => [label, escapeHtml(value)])),
        noteHtml(audienceNote),
      ].join(''),
    }),
  };
}

export async function sendCampStakeholderEmail({
  user,
  camp,
  title,
  body,
  audience = 'coordinator',
}) {
  if (!isCampStakeholderEmailEnabled()) {
    return { sent: false, skipped: true, reason: 'disabled' };
  }

  const email = String(user?.email || '').trim();
  if (!email) {
    return { sent: false, skipped: true, reason: 'missing_email' };
  }

  const { subject, text, html } = buildCampStakeholderEmail({
    title,
    body,
    camp,
    recipientName: user.fullName || user.name || '',
    audience,
  });

  try {
    await sendTransactionalEmail({ to: email, subject, text, html });
    return { sent: true, email };
  } catch (error) {
    console.error(`[camp-email] Failed to send ${audience} alert to ${email}:`, error?.message || error);
    return { sent: false, email, error: error?.message || 'send_failed' };
  }
}
