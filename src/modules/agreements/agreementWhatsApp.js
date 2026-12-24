import { whatsapp, MESSAGE_STATUS } from '../whatsapp/index.js';
import { formatPhone, normalizePhone } from '../whatsapp/phone.js';
import { istTodayIso } from '../campOps/istTime.js';
import {
  buildAgreementRecipientUrl,
  documentTypeLabel,
  resolveAgreementRecipient,
} from './agreementEmail.js';

/** One message for every document, to sign or to confirm. Wording: docs/whatsapp-centre/04-messages-for-approval.md. */
export const DOCUMENT_WHATSAPP_TEMPLATE = Object.freeze({
  name: 'document_update', language: 'en', paramCount: 2, hasLinkButton: true,
});

const SOURCE_MODULE = 'document-one';
const AWAITING_RECEIVER = ['SENT', 'PARTIALLY_SIGNED'];
/** A message that never went out may be tried again; any other counts as sent for the day. */
const NOT_SENT = new Set([MESSAGE_STATUS.FAILED, MESSAGE_STATUS.BLOCKED, MESSAGE_STATUS.CANCELLED]);
const MAX_TRIES = 10;

const REASONS = {
  not_awaiting: 'the document is not waiting for the receiver',
  missing_recipient_mobile: 'this person has no valid mobile number',
  not_ready: 'WhatsApp sending is off, or Meta has not approved this message yet',
  already_sent_today: 'it was already sent to this person today',
};

export const resolveAgreementMobile = (agreement) =>
  normalizePhone(resolveAgreementRecipient(agreement).receiver?.mobile || agreement?.partyMobile || '');

const notSent = (reason, message = REASONS[reason]) => ({ ok: false, skipped: true, reason, message });

/** Sends the receiver their document link on WhatsApp, at most once a day per document. */
export async function whatsappAgreementDocument({ agreement, now = new Date() }) {
  if (!AWAITING_RECEIVER.includes(agreement?.status)) return notSent('not_awaiting');
  const phone = resolveAgreementMobile(agreement);
  if (!phone) return notSent('missing_recipient_mobile');

  if (!(await whatsapp.isTemplateReady(DOCUMENT_WHATSAPP_TEMPLATE))) return notSent('not_ready');

  const keyBase = [agreement._id, phone, istTodayIso(now)].join('|');
  let idempotencyKey = '';
  for (let attempt = 0; attempt < MAX_TRIES && !idempotencyKey; attempt += 1) {
    const key = `${keyBase}|${attempt}`;
    const earlier = await whatsapp.findSystemMessage({ sourceModule: SOURCE_MODULE, idempotencyKey: key });
    if (!earlier) idempotencyKey = key;
    else if (!NOT_SENT.has(earlier.status)) return notSent('already_sent_today');
  }
  if (!idempotencyKey) return notSent('too_many_tries', 'it could not be delivered today after several tries');

  const { message, created, blocked } = await whatsapp.sendMessage({
    actor: { type: 'system' },
    idempotencyKey,
    to: { phone },
    type: 'template',
    purpose: 'transactional',
    template: {
      name: DOCUMENT_WHATSAPP_TEMPLATE.name,
      language: DOCUMENT_WHATSAPP_TEMPLATE.language,
      params: [documentTypeLabel(agreement.type), agreement.agreementNumber],
      buttonUrl: buildAgreementRecipientUrl(agreement),
    },
    attestation: { basis: 'contractual_engagement', evidence: 'Receiver of this document in Document One' },
    allowExternal: true,
    sourceModule: SOURCE_MODULE,
    sourceRef: String(agreement._id),
  });
  if (blocked) return notSent('blocked', message.blockedReason || 'WhatsApp did not allow it');
  if (!created) return notSent('already_sent_today');
  return { ok: true, to: formatPhone(phone) };
}
