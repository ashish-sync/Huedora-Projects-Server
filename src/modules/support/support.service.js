import { createHash, randomBytes } from 'crypto';
import { AppError } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { queueEmail } from '../emailCenter/emailCenter.service.js';
import { detailsHtml, emailHtml, escapeHtml, paragraphHtml } from '../emailCenter/emailLayout.js';
import { SupportRequest } from './support.model.js';
import {
  SUPPORT_CATEGORIES,
  SUPPORT_MODULES,
  SUPPORT_STATUSES,
  categoryRequiresAuth,
  supportInboxEmail,
} from './support.constants.js';

function trimStr(value, max = 2000) {
  return String(value || '').trim().slice(0, max);
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

function mintTicketRef() {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  return `SUP-${day}-${suffix}`;
}

export function listSupportMeta() {
  return {
    categories: SUPPORT_CATEGORIES.map(({ id, label, accountSpecific }) => ({
      id,
      label,
      accountSpecific,
    })),
    modules: SUPPORT_MODULES.map(({ id, label }) => ({ id, label })),
    statuses: [...SUPPORT_STATUSES],
    supportEmail: supportInboxEmail(),
  };
}

export function publicSupportSummary(row) {
  if (!row) return null;
  return {
    ticketRef: row.ticketRef,
    status: row.status || 'received',
    category: row.category,
    module: row.module,
    subject: row.subject,
    createdAt: row.createdAt || null,
    updatedAt: row.updatedAt || null,
  };
}

export async function getSupportRequestByTicketRef(ticketRef, requesterEmail = '') {
  const ref = trimStr(ticketRef, 40).toUpperCase();
  if (!ref) throw new AppError('Ticket reference is required', 400, 'VALIDATION_ERROR');
  const row = await SupportRequest.findOne({ ticketRef: ref, isDeleted: false });
  if (!row) throw new AppError('Support request not found', 404, 'NOT_FOUND');

  const email = trimStr(requesterEmail, 200).toLowerCase();
  if (email) {
    if (String(row.requesterEmail || '').toLowerCase() !== email) {
      throw new AppError('Support request not found', 404, 'NOT_FOUND');
    }
  }
  return publicSupportSummary(row);
}

export async function createSupportRequest(body = {}, extras = {}) {
  const category = trimStr(body.category, 64);
  const moduleId = trimStr(body.module, 64);
  const subject = trimStr(body.subject, 160);
  const description = trimStr(body.description, 5000);
  const requesterName = trimStr(body.requesterName, 120);
  const requesterEmail = trimStr(body.requesterEmail, 200).toLowerCase();
  const requesterPhone = trimStr(body.requesterPhone, 40);
  const accountSpecific = categoryRequiresAuth(category) || body.accountSpecific === true;

  const categoryOk = SUPPORT_CATEGORIES.some((c) => c.id === category);
  const moduleOk = SUPPORT_MODULES.some((m) => m.id === moduleId);
  if (!categoryOk) throw new AppError('Select a valid support category', 400, 'VALIDATION_ERROR');
  if (!moduleOk) throw new AppError('Select a valid module', 400, 'VALIDATION_ERROR');
  if (!subject || subject.length < 4) {
    throw new AppError('Subject must be at least 4 characters', 400, 'VALIDATION_ERROR');
  }
  if (!description || description.length < 20) {
    throw new AppError('Description must be at least 20 characters', 400, 'VALIDATION_ERROR');
  }
  if (!requesterName || requesterName.length < 2) {
    throw new AppError('Name is required', 400, 'VALIDATION_ERROR');
  }
  if (!isEmail(requesterEmail)) {
    throw new AppError('A valid email address is required', 400, 'VALIDATION_ERROR');
  }

  if (accountSpecific && !extras.user) {
    throw new AppError(
      'Sign in to submit account-specific support requests',
      401,
      'UNAUTHORIZED',
    );
  }

  let ticketRef = mintTicketRef();
  for (let i = 0; i < 5; i += 1) {
    const clash = await SupportRequest.findOne({ ticketRef });
    if (!clash) break;
    ticketRef = mintTicketRef();
  }

  const attachment = extras.attachment
    ? {
        filename: extras.attachment.filename,
        originalName: extras.attachment.originalName,
        mimeType: extras.attachment.mimeType,
        size: extras.attachment.size,
        url: extras.attachment.url,
      }
    : null;

  const row = await SupportRequest.create({
    ticketRef,
    status: 'received',
    category,
    module: moduleId,
    subject,
    description,
    requesterName,
    requesterEmail,
    requesterPhone,
    accountSpecific,
    userId: extras.user?._id || extras.user?.id || null,
    userEmail: extras.user?.email || '',
    attachment,
    ip: extras.ip || '',
    userAgent: extras.userAgent || '',
    ackEmailQueued: false,
    staffEmailQueued: false,
    isDeleted: false,
  });

  await writeAudit({
    actorId: extras.user?._id || extras.user?.id || null,
    actorEmail: extras.user?.email || requesterEmail,
    action: 'SUPPORT.REQUEST_CREATE',
    entityType: 'support_request',
    entityId: row._id,
    after: {
      ticketRef,
      category,
      module: moduleId,
      accountSpecific,
      hasAttachment: Boolean(attachment),
    },
    ip: extras.ip || null,
    userAgent: extras.userAgent || null,
    requestId: extras.requestId || null,
    source: 'SUPPORT_FORM',
    module: 'support',
  });

  const categoryLabel = SUPPORT_CATEGORIES.find((c) => c.id === category)?.label || category;
  const moduleLabel = SUPPORT_MODULES.find((m) => m.id === moduleId)?.label || moduleId;
  const inbox = supportInboxEmail();

  // Anyone can fill in the support form, so nothing they type may reach the email as markup.
  const staffHtml = emailHtml({
    title: escapeHtml(subject),
    line: `New support request, ${ticketRef}`,
    moduleName: 'Support',
    body: [
      paragraphHtml('Hello Support team,'),
      paragraphHtml(escapeHtml(description), 'margin:0;white-space:pre-wrap;'),
      detailsHtml([
        ['Ticket', ticketRef],
        ['From', escapeHtml(requesterName)],
        ['Email', escapeHtml(requesterEmail)],
        ...(requesterPhone ? [['Phone', escapeHtml(requesterPhone)]] : []),
        ['Category', escapeHtml(categoryLabel)],
        ['Module', escapeHtml(moduleLabel)],
        ['Account-specific', accountSpecific ? 'Yes' : 'No'],
        ...(attachment ? [['Attachment', escapeHtml(attachment.originalName || attachment.filename)]] : []),
      ]),
    ].join(''),
  });

  const ackHtml = emailHtml({
    title: 'We received your request',
    line: `Ticket ${ticketRef}`,
    moduleName: 'Support',
    body: [
      paragraphHtml(`Hello ${escapeHtml(requesterName)},`),
      paragraphHtml('Our team will review your request during business hours. Keep the ticket reference for follow-up.', 'margin:0;'),
      detailsHtml([['Ticket reference', ticketRef], ['Subject', escapeHtml(subject)]]),
    ].join(''),
  });

  try {
    const staff = await queueEmail({
      triggerCode: 'support-request-staff',
      to: [inbox],
      subject: `[TYLO ONE Support] ${ticketRef} — ${subject}`,
      html: staffHtml,
      text: `Ticket ${ticketRef}\n${subject}\n\n${description}`,
      priority: category === 'security_privacy' ? 'critical' : 'important',
      dedupeKey: `support-staff:${ticketRef}`,
      meta: { ticketRef, kind: 'support_staff' },
      actor: extras.user || null,
    });
    row.staffEmailQueued = Boolean(staff?.queued || staff?.duplicate);
  } catch {
    row.staffEmailQueued = false;
  }

  try {
    const ack = await queueEmail({
      triggerCode: 'support-request-ack',
      to: [requesterEmail],
      subject: `TYLO ONE support received — ${ticketRef}`,
      html: ackHtml,
      text: `Ticket ${ticketRef}\nWe received your support request: ${subject}`,
      priority: 'important',
      dedupeKey: `support-ack:${ticketRef}`,
      meta: { ticketRef, kind: 'support_ack' },
      actor: extras.user || null,
    });
    row.ackEmailQueued = Boolean(ack?.queued || ack?.duplicate);
    if (row.ackEmailQueued) row.status = 'acknowledged';
  } catch {
    row.ackEmailQueued = false;
  }

  await row.save();

  return {
    ...publicSupportSummary(row),
    message: row.ackEmailQueued
      ? 'Support request received. Check your email for the ticket acknowledgement.'
      : 'Support request received. Keep your ticket reference for follow-up.',
  };
}

/** Stable fingerprint helper for rate-limit keys (email+ip). */
export function supportSubmitFingerprint(email, ip) {
  return createHash('sha256')
    .update(`${String(email || '').toLowerCase()}|${String(ip || '')}`)
    .digest('hex')
    .slice(0, 24);
}
