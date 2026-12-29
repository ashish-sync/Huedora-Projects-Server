/**
 * Mistakes in client emails: cancel or send early while an email is on hold, and send a correction once it has gone.
 * An email that reached an inbox cannot be taken back, so a correction asks people to ignore or delete it.
 */
import { AppError } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { formatDateTime } from '../../utils/dateFormat.js';
import { isValidEmail } from '../../utils/identityNormalize.js';
import { EmailDelivery } from './emailCenter.model.js';
import {
  cancelQueuedEmails,
  getEmailCenterSettings,
  isEmailTransportConfigured,
  processEmailQueue,
  queueEmail,
  releaseHeldEmails,
} from './emailCenter.service.js';
import { emailHtml, escapeHtml, paragraphHtml, textHtml } from './emailLayout.js';

const TYPED = 'document-one-direct';
/** Between TYLO ONE and its own users. */
const NOT_FOR_CORRECTION = ['account-password-reset', 'account-security', 'system-alert'];
const REASON_MIN = 5;
const REASON_MAX = 500;
const MESSAGE_MAX = 5000;

const text = (value) => String(value ?? '').trim();
const lower = (value) => text(value).toLowerCase();
const invalid = (message) => new AppError(message, 400, 'VALIDATION_ERROR');
const tooLate = () => new AppError('Too late: this email has already left or is being sent. Use “Sent by mistake” to send a correction.', 409, 'EMAIL_LEFT');

export function requireReason(value) {
  const reason = text(value);
  if (reason.length < REASON_MIN) throw invalid(`Give a reason of at least ${REASON_MIN} characters`);
  return reason.slice(0, REASON_MAX);
}

/** `ownOnly` limits people without Email Centre access to emails they sent themselves. */
export async function findEmail(id, { actor = null, ownOnly = false } = {}) {
  const row = await EmailDelivery.findOne({ _id: text(id), isDeleted: false });
  if (!row || (ownOnly && (!row.createdBy || String(row.createdBy) !== String(actor?._id)))) {
    throw new AppError('Email not found', 404, 'NOT_FOUND');
  }
  return row;
}

/** This email, or every waiting email of the same MIS sending. */
async function waitingIds(row, wholeMis) {
  if (!wholeMis || !row.meta?.runId) return [String(row._id)];
  const waiting = await EmailDelivery.find({ status: 'queued', isDeleted: false });
  return waiting.filter((one) => one.meta?.runId === row.meta.runId).map((one) => String(one._id));
}

export async function auditEmail(action, row, { actor, requestMeta = {}, reason = '', after = null }) {
  await writeAudit({
    actorId: actor?._id || null,
    actorEmail: actor?.email || null,
    action: `EMAIL_CENTER.${action}`,
    entityType: 'email_delivery',
    entityId: String(row._id),
    before: { status: row.status, to: row.to, subject: row.subject },
    after,
    reason,
    ip: requestMeta.ip || null,
    userAgent: requestMeta.userAgent || null,
    source: 'UI',
  });
}

/** A correction that never left leaves the first email uncorrected. */
async function reopenCorrected(ids) {
  const cancelled = await EmailDelivery.find({ _id: { $in: ids } });
  for (const original of new Set(cancelled.map((row) => row.meta?.correctionOf).filter(Boolean))) {
    const others = await EmailDelivery.find({ status: { $in: ['queued', 'sending', 'sent'] } });
    if (others.some((row) => row.meta?.correctionOf === original)) continue;
    await EmailDelivery.updateOne({ _id: original }, { $set: { correctedAt: null, correctedBy: null, correctionReason: '' } });
  }
}

export async function cancelEmail(row, { reason, wholeMis = false, actor, requestMeta }) {
  const ids = await waitingIds(row, wholeMis);
  const cancelled = await cancelQueuedEmails(ids, { actor, reason });
  if (!cancelled) throw tooLate();
  await reopenCorrected(ids);
  await auditEmail('DELIVERY_CANCEL', row, { actor, requestMeta, reason, after: { cancelled } });
  return { cancelled, tooLate: ids.length - cancelled };
}

export async function sendHeldNow(row, { wholeMis = false, actor, requestMeta }) {
  const released = await releaseHeldEmails(await waitingIds(row, wholeMis), { actor });
  if (!released) throw new AppError('This email is no longer on hold', 409, 'NOT_ON_HOLD');
  await auditEmail('DELIVERY_SEND_NOW', row, { actor, requestMeta, after: { released } });
  processEmailQueue({ limit: 10 }).catch((error) => console.error('[email-recall] queue failed:', error?.message || error));
  return { released };
}

/** Everyone the mail server accepted it for. */
export function peopleOf(row) {
  const reached = (list) => (list || []).filter((email) => !(row.rejected || []).includes(email));
  return { to: reached(row.to), cc: reached(row.cc) };
}

export function checkCorrectable(row) {
  if (row.status !== 'sent') throw new AppError('Only an email that was sent can be corrected', 409, 'NOT_SENT');
  if (NOT_FOR_CORRECTION.includes(row.triggerCode)) throw invalid('This email is between TYLO ONE and one of its users. There is nothing to correct.');
}

/** The addresses chosen as wrong, checked against who got the email. */
export function chosenWrong(input, people) {
  const wrong = [...new Set((Array.isArray(input) ? input : []).map(lower))];
  if (!wrong.length) throw invalid('Choose who should not have received it');
  const stranger = wrong.find((email) => !people.includes(email));
  if (stranger) throw invalid(`${stranger} did not receive this email`);
  return wrong;
}

export async function checkSendingWorks() {
  if (!isEmailTransportConfigured()) throw invalid('Email is not set up on this server yet. See Email Centre > Settings.');
  if (!(await getEmailCenterSettings()).enabled) throw invalid('Email sending is turned off. Turn it on in Email Centre > Settings first.');
}

function notice({ row, title, line, paragraphs, message = '' }) {
  const closing = 'We are sorry for the trouble.';
  return {
    html: emailHtml({
      title,
      line,
      moduleName: 'Correction',
      attention: true,
      body: [
        paragraphHtml('Hello,'),
        ...paragraphs.map((part) => paragraphHtml(escapeHtml(part))),
        message ? textHtml(message) : '',
        paragraphHtml(closing, 'margin:0;'),
      ].join(''),
    }),
    text: ['Hello,', ...paragraphs, message, closing].filter(Boolean).join('\n\n'),
    fromName: row.fromName,
    replyTo: row.replyTo,
  };
}

const earlier = (row) => `“${row.subject}”, sent on ${formatDateTime(row.sentAt)}`;

const queueCorrection = (row, { actor, ...email }) => queueEmail({
  triggerCode: 'email-correction',
  inReplyTo: row.providerMessageId,
  // Two clicks in the same minute make one email.
  dedupeKey: `correction:${row._id}:${email.to.join(',')}:${new Date().toISOString().slice(0, 16)}`,
  meta: { source: 'correction', correctionOf: String(row._id) },
  actor,
  ...email,
});

/** Asks the wrong people to delete it. */
export function queueDeleteRequest(row, { to, actor }) {
  return queueCorrection(row, {
    actor,
    to,
    subject: `Sent by mistake: ${row.subject}`.slice(0, 250),
    ...notice({
      row,
      title: 'This email reached you by mistake',
      line: 'Please delete it',
      paragraphs: [
        `Our email ${earlier(row)}, was not meant for you.`,
        `Please delete it${row.attachments?.length ? ' and the attached file' : ''}, and do not use or share anything in it. You do not need to do anything else.`,
      ],
    }),
  });
}

/** Asks people to ignore it, with the right details when there are any. */
export function queueIgnoreRequest(row, { to, cc = [], message = '', actor }) {
  return queueCorrection(row, {
    actor,
    to: to.length ? to : cc,
    cc: to.length ? cc : [],
    subject: `Correction: ${row.subject}`.slice(0, 250),
    ...notice({
      row,
      title: 'Correction to our earlier email',
      line: 'Please ignore the earlier one',
      message,
      paragraphs: [`Our email ${earlier(row)}, had a mistake. Please ignore it${message ? '. Here is the correct information:' : '.'}`],
    }),
  });
}

export async function markCorrected(row, { reason, actor }) {
  await EmailDelivery.updateOne({ _id: row._id }, {
    $set: { correctedAt: new Date().toISOString(), correctedBy: actor?._id || null, correctionReason: reason },
  });
}

/** What the correction form shows for any email except a client MIS. */
export function describeCorrection(row) {
  checkCorrectable(row);
  return {
    kind: row.triggerCode === TYPED ? 'typed' : 'notice',
    ...peopleOf(row),
    message: row.triggerCode === TYPED ? text(row.payload?.message) : '',
    isDocument: row.triggerCode === 'document-one-envelope',
  };
}

export async function correctEmail(row, input = {}, { actor, requestMeta }) {
  checkCorrectable(row);
  await checkSendingWorks();
  const reason = requireReason(input.reason);
  const { to, cc } = peopleOf(row);
  const people = [...to, ...cc];
  if (!people.length) throw invalid('Nobody received this email');
  const typed = row.triggerCode === TYPED;
  const message = text(input.message).slice(0, MESSAGE_MAX);
  const queued = [];

  if (input.mistake === 'content') {
    if (typed && !message) throw invalid('Write the corrected message');
    queued.push(await queueIgnoreRequest(row, { to, cc, message, actor }));
  } else if (input.mistake === 'recipient') {
    const wrong = chosenWrong(input.wrong, people);
    const rightPerson = typed ? lower(input.sendTo) : '';
    if (rightPerson && !isValidEmail(rightPerson)) throw invalid('Enter a valid email address for the right person');
    if (wrong.includes(rightPerson)) throw invalid('The right person cannot be one of the wrong addresses');
    if (rightPerson && !message) throw invalid('Write the message for the right person');
    queued.push(await queueDeleteRequest(row, { to: wrong, actor }));
    if (rightPerson) {
      queued.push(await queueEmail({
        triggerCode: TYPED,
        templateCode: 'direct-compose',
        to: [rightPerson],
        payload: {
          ...row.payload,
          recipientName: text(input.sendToName) || rightPerson,
          message,
          messageHtml: escapeHtml(message).replace(/\r?\n/g, '<br />'),
        },
        meta: { ...row.meta, contactId: null, correctionOf: String(row._id), composedBy: actor?._id || null },
        actor,
      }));
    }
  } else {
    throw invalid('Choose what went wrong');
  }

  const made = queued.filter((one) => one.queued);
  if (!made.length) throw new AppError('This correction was already made a moment ago', 409, 'ALREADY_CORRECTED');
  await markCorrected(row, { reason, actor });
  await auditEmail('DELIVERY_CORRECT', row, { actor, requestMeta, reason, after: { mistake: input.mistake, emails: made.length } });
  return { emails: made.length, heldUntil: made[0].heldUntil };
}
