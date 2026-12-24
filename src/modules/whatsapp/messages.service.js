/**
 * Message read helpers and API projection (PII masked unless the viewer has whatsapp:pii).
 */
import { WA_COLLECTIONS } from './whatsapp.constants.js';
import { countWhere, findById, findMany, findOneWhere, updateById } from './whatsapp.atomic.js';
import { sha256Hex } from './phone.js';

export function outboundMessageId({ sourceModule, actorScope, idempotencyKey }) {
  return `wam_${sha256Hex(`${sourceModule}|${actorScope}|${idempotencyKey}`).slice(0, 40)}`;
}

export function inboundMessageId(wamid) {
  return `wam_in_${sha256Hex(wamid).slice(0, 40)}`;
}

export function getMessage(id) {
  return findById(WA_COLLECTIONS.MESSAGES, id);
}

/** Outbound messages about these records that were not refused, cancelled or failed. */
export async function listDeliverableMessages({ sourceModule, sourceRefs = [] }) {
  if (!sourceRefs.length) return [];
  const { data } = await findMany(WA_COLLECTIONS.MESSAGES, {
    sourceModule, sourceRef: { $in: sourceRefs }, status: { $nin: ['blocked', 'cancelled', 'failed'] },
  }, { limit: null, withTotal: false });
  return data;
}

/** Messages of one module whose result it has not noted yet with `settleMessage`. */
export async function listUnsettledMessages(sourceModule) {
  const { data } = await findMany(WA_COLLECTIONS.MESSAGES, { sourceModule, outcome: { $exists: false } }, { limit: null, withTotal: false });
  return data;
}

/** What came of a message, in the sending module's own word. */
export function settleMessage(id, outcome) {
  return updateById(WA_COLLECTIONS.MESSAGES, id, { set: { outcome } });
}

/** Outbound messages in one conversation since a time, by one module or by people (not the system). */
export function countOutbound({ conversationId, since, sourceModule = '', byTeam = false }) {
  return countWhere(WA_COLLECTIONS.MESSAGES, {
    conversationId,
    direction: 'outbound',
    createdAt: { $gte: since },
    ...(sourceModule ? { sourceModule } : {}),
    ...(byTeam ? { createdBy: { $ne: null } } : {}),
  });
}

export function findMessageByWamid(wamid) {
  return wamid ? findOneWhere(WA_COLLECTIONS.MESSAGES, { wamid }) : null;
}

/** The colleague who last wrote in this conversation since a time, if any. */
export async function lastTeamSender(conversationId, since) {
  const message = await findOneWhere(WA_COLLECTIONS.MESSAGES, {
    conversationId, direction: 'outbound', createdBy: { $ne: null }, createdAt: { $gte: since },
  }, { sort: { createdAt: -1 } });
  return message?.createdBy || null;
}

export function listThreadMessages(conversationId, { before = null, limit = 50 } = {}) {
  const filter = { conversationId };
  if (before) filter.createdAt = { $lt: before };
  return findMany(WA_COLLECTIONS.MESSAGES, filter, {
    sort: { createdAt: -1, _id: -1 },
    limit: Math.min(200, Math.max(1, limit)),
    withTotal: false,
  });
}

/**
 * Messages never hold the full number (data minimisation: the WhatsApp contact is the single,
 * erasable copy). Full numbers are only shown through the audited reveal-phone endpoint.
 */
export function presentMessage(m) {
  if (!m) return null;
  return {
    id: m._id,
    direction: m.direction,
    conversationId: m.conversationId,
    waContactId: m.waContactId,
    type: m.type,
    body: m.renderedBody || m.text?.body || '',
    template: m.template
      ? { name: m.template.name, language: m.template.language, category: m.template.category || '' }
      : null,
    buttons: m.buttons || [],
    /** A photo or document Tylo One sent. The file itself stays in its own module. */
    file: m.file ? { name: m.file.name } : null,
    /** Its text was deleted when the retention period in Settings ended. */
    textDeleted: Boolean(m.textDeletedAt),
    canRetry: ['failed', 'ambiguous'].includes(m.status) && Boolean(m.providerPayload),
    inbound: m.inbound || null,
    status: m.status,
    statusTimes: m.statusTimes || {},
    purpose: m.purpose || null,
    sourceModule: m.sourceModule || null,
    sourceRef: m.sourceRef || null,
    recipientSource: m.recipientSource || null,
    recipientName: m.recipientName || '',
    phoneMasked: m.phoneMasked || '',
    wamid: m.wamid || null,
    attempts: m.attempts || 0,
    blockedCode: m.blockedCode || null,
    blockedReason: m.blockedReason || null,
    lastError: m.lastError || null,
    pricing: m.pricing || null,
    createdBy: m.createdBy || null,
    createdByName: m.createdByName || '',
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}
