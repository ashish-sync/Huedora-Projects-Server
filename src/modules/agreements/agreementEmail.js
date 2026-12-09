import { primaryClientOrigin } from '../../config/corsOrigins.js';
import {
  getEmailCenterSettings,
  isEmailTransportConfigured,
  processEmailQueue,
  queueEmail,
} from '../emailCenter/emailCenter.service.js';

function partySigner(signers = [], side) {
  return (signers || []).find(
    (s) => s.partySide === side || s.role === side
  ) || null;
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function plainTextToHtml(value) {
  return escapeHtml(value).replace(/\r\n|\r|\n/g, '<br />');
}

export function documentTypeLabel(type) {
  const t = String(type || '').toUpperCase();
  if (t === 'TEMPORARY_OWNERSHIP') return 'Temporary ownership';
  if (t === 'LETTER') return 'Letter';
  if (t === 'OTHER') return 'Document';
  if (t === 'TYLO_TRAINING_CERTIFICATE') return 'Training Certificate';
  if (t === 'LEASE') return 'Lease';
  return t ? t.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : 'Document';
}

export function buildAgreementRecipientUrl(agreement) {
  const origin = String(primaryClientOrigin() || '').replace(/\/$/, '');
  if (!origin) return '';
  if (agreement?.recipientShortCode) return `${origin}/s/${agreement.recipientShortCode}`;
  if (agreement?.recipientAccessToken) return `${origin}/sign/${agreement.recipientAccessToken}`;
  return '';
}

export function resolveAgreementRecipient(agreement) {
  const receiver = partySigner(agreement?.signers, 'RECEIVER');
  const email = String(receiver?.email || agreement?.partyEmail || '').trim().toLowerCase();
  const name = String(receiver?.name || agreement?.partyName || '').trim();
  return { email, name, receiver };
}

function defaultEnvelopeCopy(agreement, actionUrl) {
  const nonSigning = String(agreement?.signingType || '').toUpperCase() === 'NON_SIGNING';
  const status = String(agreement?.status || '').toUpperCase();
  const title = String(agreement?.title || agreement?.agreementNumber || 'document').trim();
  const typeLabel = documentTypeLabel(agreement?.type || agreement?.documentType);

  if (actionUrl && (status === 'SENT' || status === 'PARTIALLY_SIGNED' || status === 'DRAFT')) {
    return nonSigning
      ? `Please open and acknowledge “${title}” (${typeLabel}).`
      : `Please open and sign “${title}” (${typeLabel}).`;
  }
  if (status === 'COMPLETED' || status === 'ACTIVE') {
    return `“${title}” (${typeLabel}) is complete. Keep this email for your records.`;
  }
  return `Please review “${title}” (${typeLabel}).`;
}

/**
 * Queue (and optionally flush) a Document One envelope email via Email Centre SMTP.
 * Works for every document type that has a recipient email on file.
 */
export async function emailAgreementDocument({
  agreement,
  actor = null,
  requestMeta = {},
  customMessage = '',
  processNow = true,
} = {}) {
  const { email, name } = resolveAgreementRecipient(agreement);
  if (!email || !email.includes('@')) {
    return { ok: false, skipped: true, reason: 'missing_recipient_email' };
  }
  if (!isEmailTransportConfigured()) {
    return { ok: false, skipped: true, reason: 'smtp_not_configured' };
  }

  const settings = await getEmailCenterSettings();
  if (!settings.enabled) {
    return { ok: false, skipped: true, reason: 'email_centre_disabled' };
  }

  const actionUrl = buildAgreementRecipientUrl(agreement);
  const documentTitle = String(agreement?.title || 'Document').trim() || 'Document';
  const documentNumber = String(agreement?.agreementNumber || '').trim() || '—';
  const typeLabel = documentTypeLabel(agreement?.type || agreement?.documentType);
  const senderName = String(actor?.fullName || actor?.name || actor?.email || 'TYLO ONE').trim();
  const message = String(customMessage || '').trim() || defaultEnvelopeCopy(agreement, actionUrl);
  const subject = `${documentNumber}: ${documentTitle}`.slice(0, 180);
  const actionButtonHtml = actionUrl
    ? `<p style="margin:0;"><a href="${escapeHtml(actionUrl)}" style="display:inline-block;padding:10px 16px;border-radius:8px;background:#2563EB;color:#FFFFFF;text-decoration:none;font-size:14px;font-weight:700;">Open document</a></p><p style="margin:10px 0 0;font-size:12px;color:#6B7280;word-break:break-all;">${escapeHtml(actionUrl)}</p>`
    : '';
  const actionText = actionUrl ? `Open document: ${actionUrl}` : '';

  const queued = await queueEmail({
    triggerCode: 'document-one-envelope',
    templateCode: 'document-one-envelope',
    to: [email],
    subject,
    payload: {
      subject,
      title: documentTitle,
      documentTypeLabel: typeLabel,
      recipientName: name || email,
      message,
      messageHtml: plainTextToHtml(message),
      documentTitle,
      documentNumber,
      actionButtonHtml,
      actionText,
      senderName,
    },
    priority: 'important',
    meta: {
      source: 'document-one',
      agreementId: agreement?._id || null,
      documentType: agreement?.type || agreement?.documentType || null,
      actionUrl: actionUrl || null,
    },
    actor,
  });

  let queueResult = null;
  if (processNow && queued?.queued) {
    queueResult = await processEmailQueue({ limit: 5 });
  }

  return {
    ok: true,
    to: email,
    subject,
    deliveryId: queued?.deliveryId || null,
    queued: Boolean(queued?.queued),
    actionUrl: actionUrl || null,
    queue: queueResult
      ? {
          sent: queueResult.sent || 0,
          failed: queueResult.failed || 0,
          deferred: queueResult.deferred || 0,
        }
      : null,
    requestMeta,
  };
}
