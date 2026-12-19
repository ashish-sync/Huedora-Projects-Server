import { primaryClientOrigin } from '../../config/corsOrigins.js';
import {
  getEmailCenterSettings,
  isEmailRuleOn,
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

export function isNonSigningAgreement(agreement) {
  return String(agreement?.signingType || '').toUpperCase() === 'NON_SIGNING';
}

/** Default body copy for Document One envelope emails (Training Certificate-ready). */
export function defaultEnvelopeCopy(agreement) {
  const typeLabel = documentTypeLabel(agreement?.type || agreement?.documentType);
  const nonSigning = isNonSigningAgreement(agreement);
  const status = String(agreement?.status || '').toUpperCase();

  if (status === 'COMPLETED' || status === 'ACTIVE') {
    return `Your ${typeLabel} is complete. Keep this email for your records.`;
  }

  return nonSigning
    ? `Your ${typeLabel} is ready for review and acknowledgement.`
    : `Your ${typeLabel} is ready for review and signature.`;
}

export function envelopeClosingText(agreement) {
  const nonSigning = isNonSigningAgreement(agreement);
  const status = String(agreement?.status || '').toUpperCase();
  if (status === 'COMPLETED' || status === 'ACTIVE') {
    return 'No further action is required.';
  }
  return nonSigning
    ? 'Please review the document and complete the acknowledgement.'
    : 'Please review the document and complete the signature.';
}

export function envelopeActionLabel(agreement) {
  return isNonSigningAgreement(agreement)
    ? 'Open & Acknowledge Document'
    : 'Open & Sign Document';
}

/**
 * Queue (and optionally flush) a Document One envelope email via Email Centre SMTP.
 * Works for every document type that has a recipient email on file.
 * Reference ID in the template is the Document One number (e.g. CRT-######).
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
  if (!(await isEmailRuleOn('document-one-envelope'))) {
    return { ok: false, skipped: true, reason: 'email_rule_off' };
  }

  const actionUrl = buildAgreementRecipientUrl(agreement);
  const documentTitle = String(agreement?.title || 'Document').trim() || 'Document';
  const documentNumber = String(agreement?.agreementNumber || '').trim() || '—';
  const typeLabel = documentTypeLabel(agreement?.type || agreement?.documentType);
  const senderName = String(actor?.fullName || actor?.name || actor?.email || 'TYLO ONE').trim();
  const message = String(customMessage || '').trim() || defaultEnvelopeCopy(agreement);
  const closingText = envelopeClosingText(agreement);
  const actionLabel = envelopeActionLabel(agreement);
  const subject = `${documentNumber}: ${typeLabel}`.slice(0, 180);
  const actionButtonHtml = actionUrl
    ? `<p style="margin:0;"><a href="${escapeHtml(actionUrl)}" style="display:inline-block;padding:10px 16px;border-radius:8px;background:#2563EB;color:#FFFFFF;text-decoration:none;font-size:14px;font-weight:700;">${escapeHtml(actionLabel)}</a></p><p style="margin:10px 0 0;font-size:12px;color:#6B7280;word-break:break-all;">${escapeHtml(actionUrl)}</p>`
    : '';
  const actionText = actionUrl ? `${actionLabel}: ${actionUrl}` : '';

  const queued = await queueEmail({
    triggerCode: 'document-one-envelope',
    templateCode: 'document-one-envelope',
    to: [email],
    subject,
    payload: {
      subject,
      title: typeLabel,
      documentTypeLabel: typeLabel,
      recipientName: name || email,
      message,
      messageHtml: plainTextToHtml(message),
      documentTitle,
      documentNumber,
      actionButtonHtml,
      actionText,
      closingText,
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
