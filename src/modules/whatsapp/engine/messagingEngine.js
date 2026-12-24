/**
 * Centralised WhatsApp messaging engine (ADR-001). The only code path that creates outbound
 * messages — used by the WhatsApp Centre API, campaigns, automations and other modules.
 *
 *   await sendMessage({
 *     to: { contactId } | { phone } | { waContactId },
 *     type: 'template', template: { name, language, params: [...] },   // or type:'text', text
 *                                              // or type:'file', file: { key, name }, text (system only)
 *     purpose: 'transactional',
 *     sourceModule: 'camp-one', sourceRef: 'CAMP-000123',
 *     idempotencyKey: 'camp:CAMP-000123:reminder:2026-12-14',
 *     actor: { type: 'system' } | { type: 'user', id, email, name, permissions },
 *     attestation: { basis, evidence },        // external numbers only
 *     allowExternal: true,                     // system callers only
 *   })
 *
 * Returns { message, created, blocked }. Throws PolicyViolation for invalid input (400/409/422).
 * Policy denials are *recorded* as `blocked` messages (traceability) and returned, not thrown.
 */
import { PERMISSIONS } from '../../../config/constants.js';
import { Contact } from '../../contacts/contact.model.js';
import { User } from '../../users/user.model.js';
import {
  CONSENT_BASES,
  CONSENT_STATUS,
  LIMITS,
  MESSAGE_STATUS,
  MESSAGE_TYPE,
  SEND_TYPES,
  PURPOSE,
  PURPOSES,
  RECIPIENT_SOURCE,
  WA_COLLECTIONS,
  WA_ERROR,
} from '../whatsapp.constants.js';
import { findById, insertIfAbsent } from '../whatsapp.atomic.js';
import { getWhatsAppConfig } from '../whatsapp.config.js';
import { getSettings } from '../whatsapp.model.js';
import { normalizePhone, sha256Hex } from '../phone.js';
import { contactPhoneLabel, findWaContactByPhone, getWaContact, recordConsent, resolveWaContact } from '../contacts.service.js';
import { ensureConversation, isServiceWindowOpen, touchOutbound } from '../conversations.service.js';
import { findTemplate } from '../templates.service.js';
import { outboundMessageId } from '../messages.service.js';
import { waAudit } from '../whatsapp.audit.js';
import {
  PolicyViolation,
  buildProviderPayload,
  checkChoices,
  evaluateSendPolicy,
  renderOutboundBody,
  validateTemplateParams,
} from './policy.js';
import { kickDispatcher } from './dispatcher.js';
import { fileTypeOf } from './outboundFile.js';

function bad(message, field = null, code = WA_ERROR.VALIDATION) {
  return new PolicyViolation(code, message, { status: 400, field });
}

function actorCan(actor, perm) {
  if (!actor || actor.type === 'system') return false;
  const perms = actor.permissions;
  const has = (p) => (perms instanceof Set ? perms.has(p) : Array.isArray(perms) && perms.includes(p));
  return has(PERMISSIONS.ALL) || has(perm);
}

/** Validate and normalise the request shape. Throws PolicyViolation(400). */
export function normalizeSendRequest(req = {}) {
  const actor = req.actor || null;
  if (!actor || !['user', 'system'].includes(actor.type)) throw bad('actor is required', 'actor');
  if (actor.type === 'user' && !actor.id) throw bad('actor.id is required', 'actor');

  const idempotencyKey = String(req.idempotencyKey || '').trim();
  if (!idempotencyKey) {
    throw new PolicyViolation(WA_ERROR.IDEMPOTENCY_KEY_REQUIRED, 'An idempotency key is required', {
      status: 400,
      field: 'idempotencyKey',
    });
  }
  if (idempotencyKey.length > LIMITS.IDEMPOTENCY_KEY_MAX) throw bad('Idempotency key is too long', 'idempotencyKey');

  const to = req.to || {};
  const targets = ['contactId', 'phone', 'waContactId'].filter((k) => to[k]);
  if (targets.length !== 1) throw bad('Choose exactly one recipient (contactId, phone or waContactId)', 'to');

  let type = String(req.type || '');
  if (!SEND_TYPES.has(type) || (type === 'file' && actor.type !== 'system')) throw bad('type must be "text" or "template"', 'type');

  const purpose = String(req.purpose || (type === MESSAGE_TYPE.TEMPLATE ? PURPOSE.TRANSACTIONAL : PURPOSE.SERVICE));
  if (!PURPOSES.includes(purpose)) throw bad(`purpose must be one of ${PURPOSES.join(', ')}`, 'purpose');

  let text = null;
  let template = null;
  let file = null;
  if (type === 'file') {
    file = { key: String(req.file?.key || ''), name: String(req.file?.name || '').slice(0, 120) };
    type = fileTypeOf(file.key);
    if (!type || !file.name) throw bad('WhatsApp does not accept this kind of file', 'file');
    text = String(req.text ?? '').trim();
    if (text.length > LIMITS.CAPTION_MAX) throw bad(`Text under a file is limited to ${LIMITS.CAPTION_MAX} characters`, 'text');
  } else if (type === MESSAGE_TYPE.TEXT) {
    text = String(req.text ?? '').trim();
    if (!text) throw bad('Message text is required', 'text');
    if (text.length > LIMITS.TEXT_MAX) throw bad(`Message text is limited to ${LIMITS.TEXT_MAX} characters`, 'text');
  } else {
    const t = req.template || {};
    const name = String(t.name || '').trim();
    const language = String(t.language || '').trim();
    if (!name || !language) throw bad('template.name and template.language are required', 'template');
    const params = Array.isArray(t.params) ? t.params : [];
    const headerParams = Array.isArray(t.headerParams) ? t.headerParams : [];
    if (params.length + headerParams.length > LIMITS.TEMPLATE_PARAMS_MAX) throw bad('Too many template values', 'template.params');
    template = { name, language, params, headerParams, ...(t.buttonUrl ? { buttonUrl: String(t.buttonUrl) } : {}),
      ...(t.headerImage && actor.type === 'system' ? { headerImage: String(t.headerImage), ...(t.card ? { card: String(t.card) } : {}) } : {}) };
  }

  let attestation = null;
  if (req.attestation && (req.attestation.basis || req.attestation.evidence)) {
    const basis = String(req.attestation.basis || '');
    if (!CONSENT_BASES.includes(basis)) throw bad(`attestation.basis must be one of ${CONSENT_BASES.join(', ')}`, 'attestation.basis');
    const evidence = String(req.attestation.evidence || '').trim();
    if (evidence.length < 5) throw bad('Describe how consent was given (at least 5 characters)', 'attestation.evidence');
    attestation = { basis, evidence: evidence.slice(0, 500) };
  }

  return {
    actor,
    idempotencyKey,
    to: { contactId: to.contactId ? String(to.contactId) : null, phone: to.phone ? String(to.phone) : null, waContactId: to.waContactId ? String(to.waContactId) : null },
    type,
    purpose,
    text,
    template,
    file,
    // Adds WhatsApp's own "share number" button to a text, for people who hide their number.
    askNumber: actor.type === 'system' && type === MESSAGE_TYPE.TEXT && req.askNumber === true,
    choices: actor.type === 'system' && type === MESSAGE_TYPE.TEXT ? checkChoices(req.choices, text) : null,
    attestation,
    contextWamid: req.contextWamid ? String(req.contextWamid) : null,
    sourceModule: String(req.sourceModule || 'whatsapp').slice(0, 40),
    sourceRef: req.sourceRef == null ? null : String(req.sourceRef).slice(0, 120),
    allowExternal: actor.type === 'system' && req.allowExternal === true,
    requestMeta: req.requestMeta || {},
  };
}

function payloadHash(input) {
  return sha256Hex(
    JSON.stringify({
      to: input.to,
      type: input.type,
      purpose: input.purpose,
      text: input.text,
      template: input.template,
      ...(input.file ? { file: input.file } : {}),
      ...(input.askNumber ? { askNumber: true } : {}),
      ...(input.choices ? { choices: input.choices } : {}),
    }),
  );
}

function nationalDigits(e164) {
  return e164.startsWith('91') && e164.length === 12 ? e164.slice(2) : e164;
}

async function findDirectoryContactByPhone(e164) {
  const national = nationalDigits(e164);
  const candidates = [...new Set([national, e164, `+${e164}`])];
  // Data minimisation: only name + phone fields are ever read from the directory (never KYC).
  return Contact.findOne({
    isDeleted: false,
    $or: [{ contact: { $in: candidates } }, { mobile: { $in: candidates } }],
  }).select('name contact mobile');
}

/** Name of the person with this number under a Service Provider: they are listed in the directory too. */
async function findProviderWorkerName(e164) {
  const candidates = [nationalDigits(e164), e164, `+${e164}`];
  const provider = await Contact.findOne({
    isDeleted: false, 'providerEmployees.mobile': new RegExp(`^\\+?(${candidates[0]}|${e164})$`),
  }).select('providerEmployees');
  return provider?.providerEmployees.find((emp) => candidates.includes(String(emp.mobile || '')))?.name || '';
}

/** Resolve who we are messaging and how we know them (ADR-007 recipientSource). */
async function resolveRecipient(input, settings) {
  const cc = settings.defaultCountryCode || '91';
  if (input.to.waContactId) {
    let wa = await getWaContact(input.to.waContactId);
    if (wa?.mergedInto) wa = await getWaContact(wa.mergedInto); // they have shared their number since
    if (!wa) throw new PolicyViolation(WA_ERROR.VALIDATION, 'Conversation contact not found', { status: 404, field: 'to' });
    if (!wa.phoneE164 && !wa.userId) throw new PolicyViolation(WA_ERROR.ERASED, 'This contact has been erased', { status: 422 });
    let source = RECIPIENT_SOURCE.EXTERNAL;
    if (wa.contactId) source = RECIPIENT_SOURCE.DIRECTORY;
    else if (wa.lastInboundAt) source = RECIPIENT_SOURCE.INBOUND;
    return { phoneE164: wa.phoneE164, userId: wa.userId, contactId: wa.contactId, displayName: wa.displayName || wa.profileName, recipientSource: source, waContact: wa };
  }

  if (input.to.contactId) {
    const contact = await Contact.findOne({ _id: input.to.contactId, isDeleted: false }).select('name contact mobile');
    if (!contact) throw new PolicyViolation(WA_ERROR.VALIDATION, 'Contact not found in the Contact Directory', { status: 404, field: 'to.contactId' });
    const phoneE164 = normalizePhone(contact.contact || contact.mobile, { defaultCountryCode: cc });
    if (!phoneE164) {
      throw new PolicyViolation(WA_ERROR.INVALID_PHONE, 'This contact has no valid mobile number', { status: 422, field: 'to.contactId' });
    }
    const waContact = await resolveWaContact({ phoneE164, displayName: contact.name, contactId: String(contact._id), source: 'directory' });
    return { phoneE164, contactId: String(contact._id), displayName: contact.name, recipientSource: RECIPIENT_SOURCE.DIRECTORY, waContact };
  }

  const phoneE164 = normalizePhone(input.to.phone, { defaultCountryCode: cc });
  if (!phoneE164) throw new PolicyViolation(WA_ERROR.INVALID_PHONE, 'Enter a valid mobile number', { status: 400, field: 'to.phone' });

  const directory = await findDirectoryContactByPhone(phoneE164);
  if (directory) {
    const waContact = await resolveWaContact({ phoneE164, displayName: directory.name, contactId: String(directory._id), source: 'directory' });
    return { phoneE164, contactId: String(directory._id), displayName: directory.name, recipientSource: RECIPIENT_SOURCE.DIRECTORY, waContact };
  }
  const existing = await findWaContactByPhone(phoneE164);
  if (existing?.lastInboundAt) {
    return { phoneE164, contactId: null, displayName: existing.displayName || existing.profileName, recipientSource: RECIPIENT_SOURCE.INBOUND, waContact: existing };
  }
  // Their number is not the provider's, so it is never linked to the provider's contact.
  const workerName = await findProviderWorkerName(phoneE164);
  if (workerName) {
    const waContact = existing || (await resolveWaContact({ phoneE164, displayName: workerName, source: 'directory' }));
    return { phoneE164, contactId: null, displayName: workerName, recipientSource: RECIPIENT_SOURCE.DIRECTORY, waContact };
  }
  const staff = await User.findOne({ whatsappPhone: phoneE164, isDeleted: false, isActive: true }).select('fullName');
  const waContact = existing || (await resolveWaContact({ phoneE164, displayName: staff?.fullName || '', source: staff ? 'user' : 'external' }));
  return {
    phoneE164,
    contactId: null,
    displayName: staff?.fullName || waContact.displayName || '',
    recipientSource: staff ? RECIPIENT_SOURCE.USER : RECIPIENT_SOURCE.EXTERNAL,
    waContact,
  };
}

/**
 * Non-mutating preview of what would happen for a recipient (UI uses it to offer text vs
 * template and to ask for consent attestation). Never creates messages; may create the
 * WhatsApp identity row for a directory contact (idempotent, no PII beyond the phone).
 */
export async function previewRecipient({ to, actor, purpose = PURPOSE.TRANSACTIONAL }) {
  const settings = await getSettings();
  const input = { to: { contactId: to?.contactId || null, phone: to?.phone || null, waContactId: to?.waContactId || null } };
  if ([input.to.contactId, input.to.phone, input.to.waContactId].filter(Boolean).length !== 1) {
    throw bad('Choose exactly one recipient', 'to');
  }
  const recipient = await resolveRecipient(input, settings);
  const cfg = getWhatsAppConfig();
  const conversation = await ensureConversation({ phoneNumberId: cfg.phoneNumberId, waContactId: recipient.waContact._id });
  const windowOpen = isServiceWindowOpen(conversation);
  const canSendExternal = actorCan(actor, PERMISSIONS.WHATSAPP_SEND_EXTERNAL);
  const textDecision = evaluateSendPolicy({ settings, waContact: recipient.waContact, windowOpen, recipientSource: recipient.recipientSource, purpose: PURPOSE.SERVICE, type: MESSAGE_TYPE.TEXT, canSendExternal });
  const templateDecision = evaluateSendPolicy({
    settings,
    waContact: recipient.waContact,
    windowOpen,
    recipientSource: recipient.recipientSource,
    purpose,
    type: MESSAGE_TYPE.TEMPLATE,
    // Template existence is checked at send time; here we only evaluate the recipient rules.
    template: { name: '', status: 'APPROVED', category: purpose === PURPOSE.MARKETING ? 'MARKETING' : 'UTILITY' },
    attestation: { basis: 'preview' },
    canSendExternal,
  });
  const needsAttestation = recipient.recipientSource === RECIPIENT_SOURCE.EXTERNAL
    && purpose !== PURPOSE.AUTHENTICATION
    && recipient.waContact?.consents?.[purpose]?.status !== CONSENT_STATUS.GRANTED;
  return {
    recipient,
    conversation,
    windowOpen,
    serviceWindowExpiresAt: conversation.serviceWindowExpiresAt || null,
    canSendText: textDecision.allowed,
    textBlockedCode: textDecision.code,
    textBlockedReason: textDecision.reason,
    canSendTemplate: templateDecision.allowed,
    templateBlockedCode: templateDecision.code,
    templateBlockedReason: templateDecision.reason,
    needsAttestation,
  };
}

/** Labels of the buttons the person sees, for the conversation screen. */
function buttonLabels(input, templateDoc) {
  if (input.askNumber) return ['Share mobile number'];
  if (input.choices) return input.choices.list ? [input.choices.list.label] : input.choices.buttons.map((b) => b.title);
  return (templateDoc?.analysis?.buttons || []).map((b) => b.text);
}

export async function sendMessage(request) {
  const input = normalizeSendRequest(request);
  const actorScope = input.actor.type === 'system' ? 'system' : `user:${input.actor.id}`;
  const _id = outboundMessageId({ sourceModule: input.sourceModule, actorScope, idempotencyKey: input.idempotencyKey });
  const hash = payloadHash(input);

  const replay = async (existing) => {
    if (existing.payloadHash !== hash) {
      throw new PolicyViolation(
        WA_ERROR.IDEMPOTENCY_KEY_REUSED,
        'This idempotency key was already used for a different message',
        { status: 409, field: 'idempotencyKey' },
      );
    }
    return { message: existing, created: false, blocked: existing.status === MESSAGE_STATUS.BLOCKED };
  };

  const existing = await findById(WA_COLLECTIONS.MESSAGES, _id);
  if (existing) return replay(existing);

  const settings = await getSettings();
  const cfg = getWhatsAppConfig();
  const recipient = await resolveRecipient(input, settings);
  const conversation = await ensureConversation({ phoneNumberId: cfg.phoneNumberId, waContactId: recipient.waContact._id });
  const windowOpen = isServiceWindowOpen(conversation);

  let templateDoc = null;
  let templateParams = { params: [], headerParams: [] };
  if (input.type === MESSAGE_TYPE.TEMPLATE) {
    templateDoc = await findTemplate(input.template.name, input.template.language);
    if (templateDoc && templateDoc.status === 'APPROVED') {
      templateParams = validateTemplateParams(templateDoc, input.template);
    }
  }

  const canSendExternal = input.allowExternal || actorCan(input.actor, PERMISSIONS.WHATSAPP_SEND_EXTERNAL);
  const decision = evaluateSendPolicy({
    settings,
    waContact: recipient.waContact,
    windowOpen,
    recipientSource: recipient.recipientSource,
    purpose: input.purpose,
    type: input.type,
    template: templateDoc,
    attestation: input.attestation,
    canSendExternal,
  });

  const nowIso = new Date().toISOString();
  const template = templateDoc
    ? { name: templateDoc.name, language: templateDoc.language, category: templateDoc.category, ...templateParams }
    : input.template
      ? { name: input.template.name, language: input.template.language, category: '', params: [], headerParams: [] }
      : null;
  const renderedBody = renderOutboundBody({
    type: input.type,
    text: input.text,
    templateDoc,
    params: templateParams.params,
    headerParams: templateParams.headerParams,
  });

  const doc = {
    _id,
    direction: 'outbound',
    conversationId: conversation._id,
    waContactId: recipient.waContact._id,
    phoneNumberId: cfg.phoneNumberId || '',
    phoneMasked: contactPhoneLabel(recipient),
    contactId: recipient.contactId,
    recipientSource: recipient.recipientSource,
    recipientName: recipient.displayName || '',
    type: input.type,
    text: input.type === MESSAGE_TYPE.TEXT ? { body: input.text } : null,
    template,
    file: input.file,
    renderedBody,
    buttons: buttonLabels(input, templateDoc),
    contextWamid: input.contextWamid,
    purpose: input.purpose,
    sourceModule: input.sourceModule,
    sourceRef: input.sourceRef,
    idempotencyKey: input.idempotencyKey,
    payloadHash: hash,
    consentBasis: input.attestation?.basis || '',
    status: decision.allowed ? MESSAGE_STATUS.QUEUED : MESSAGE_STATUS.BLOCKED,
    blockedCode: decision.allowed ? null : decision.code,
    blockedReason: decision.allowed ? null : decision.reason,
    attempts: 0,
    maxAttempts: LIMITS.MAX_SEND_ATTEMPTS,
    nextAttemptAt: decision.allowed ? nowIso : null,
    wamid: null,
    statusTimes: decision.allowed ? { queued: nowIso } : { blocked: nowIso },
    lastError: null,
    pricing: null,
    createdBy: input.actor.type === 'user' ? String(input.actor.id) : null,
    createdByName: input.actor.type === 'user' ? String(input.actor.name || input.actor.email || '') : 'System',
  };
  if (decision.allowed) {
    doc.providerPayload = buildProviderPayload({
      toPhone: recipient.phoneE164,
      toUserId: recipient.userId,
      askNumber: input.askNumber,
      choices: input.choices,
      file: input.file,
      type: input.type,
      text: input.text,
      template,
      contextWamid: input.contextWamid,
    });
  }

  const { inserted, doc: saved } = await insertIfAbsent(WA_COLLECTIONS.MESSAGES, doc);
  if (!inserted) return replay(saved); // concurrent duplicate request won the race

  if (decision.allowed) {
    if (input.attestation && recipient.recipientSource === RECIPIENT_SOURCE.EXTERNAL) {
      await recordConsent({
        waContactId: recipient.waContact._id,
        purpose: input.purpose,
        status: CONSENT_STATUS.GRANTED,
        basis: input.attestation.basis,
        source: 'sender_attestation',
        evidence: input.attestation.evidence,
        actor: input.actor,
      });
    }
    await touchOutbound(conversation._id, {
      at: nowIso,
      previewText: renderedBody,
      sentBy: input.actor.type === 'user' ? 'team' : input.sourceModule === 'zen' ? 'zen' : 'auto',
    });
    kickDispatcher();
  }

  await waAudit({
    action: decision.allowed ? 'WHATSAPP.MESSAGE.QUEUE' : 'WHATSAPP.MESSAGE.BLOCKED',
    actor: input.actor,
    entityType: 'whatsapp_message',
    entityId: _id,
    result: decision.allowed ? 'SUCCESS' : 'FAILURE',
    message: decision.allowed
      ? `Queued ${input.type} (${input.purpose}) to ${recipient.recipientSource} recipient`
      : `Blocked: ${decision.code}`,
    after: {
      type: input.type,
      purpose: input.purpose,
      template: template?.name || null,
      ...(input.file ? { file: input.file.name } : {}),
      recipientSource: recipient.recipientSource,
      sourceModule: input.sourceModule,
      sourceRef: input.sourceRef,
      consentBasis: doc.consentBasis || null,
    },
    requestMeta: input.requestMeta,
  });

  return { message: saved, created: true, blocked: !decision.allowed };
}
