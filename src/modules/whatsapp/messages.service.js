/**
 * Message read helpers and API projection (PII masked unless the viewer has whatsapp:pii).
 */
import { WA_COLLECTIONS } from './whatsapp.constants.js';
import { findById, findMany } from './whatsapp.atomic.js';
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
