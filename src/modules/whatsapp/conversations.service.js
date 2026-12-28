/**
 * Conversations: one thread per (business phone number, WhatsApp contact).
 * Tracks the 24-hour customer service window (ADR-012) and unread counts.
 */
import { SERVICE_WINDOW_MS, WA_COLLECTIONS } from './whatsapp.constants.js';
import { findById, findMany, insertIfAbsent, transition, updateById } from './whatsapp.atomic.js';
import { sha256Hex } from './phone.js';
import { groupFilter } from './conversationGroups.js';

export function conversationIdFor(phoneNumberId, waContactId) {
  return `wcv_${sha256Hex(`${phoneNumberId || 'default'}|${waContactId}`).slice(0, 32)}`;
}

export async function ensureConversation({ phoneNumberId, waContactId }) {
  const _id = conversationIdFor(phoneNumberId, waContactId);
  const { doc } = await insertIfAbsent(WA_COLLECTIONS.CONVERSATIONS, {
    _id,
    phoneNumberId: phoneNumberId || '',
    waContactId,
    lastMessageAt: null,
    lastMessagePreview: '',
    lastDirection: '',
    lastInboundAt: null,
    lastInboundWamid: null,
    serviceWindowExpiresAt: null,
    unreadCount: 0,
    waitingSince: null,
    status: 'open',
    assigneeId: null,
  });
  return doc;
}

export function getConversation(id) {
  return findById(WA_COLLECTIONS.CONVERSATIONS, id);
}

export function isServiceWindowOpen(conversation, now = Date.now()) {
  const exp = conversation?.serviceWindowExpiresAt;
  return Boolean(exp && Date.parse(exp) > now);
}

function preview(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
}

/** What Zen last showed this person, so "1" or "status" means the right camp. */
export function saveAssistantState(conversationId, zen) {
  return updateById(WA_COLLECTIONS.CONVERSATIONS, conversationId, { set: { zen } });
}

/** @param {{ at, previewText, sentBy?: 'team' | 'zen' | 'auto' }} message a colleague's message means nobody is waiting any more */
export function touchOutbound(conversationId, { at, previewText, sentBy = 'auto' }) {
  return updateById(WA_COLLECTIONS.CONVERSATIONS, conversationId, {
    set: {
      lastMessageAt: at, lastMessagePreview: preview(previewText), lastDirection: 'outbound', lastSentBy: sentBy,
      ...(sentBy === 'team' ? { waitingSince: null } : {}),
    },
  });
}

/** Who this is in Tylo One's own records ("Client, Demo Pharma"), for the conversation screen. */
export function saveKnownAs(conversationId, { name = '', role = '' }) {
  return updateById(WA_COLLECTIONS.CONVERSATIONS, conversationId, { set: { knownAs: { name: String(name).slice(0, 120), role: String(role).slice(0, 160) } } });
}

/** The programme they wrote about, for someone whose number is not on it. See conversationAccess.js. */
export function saveProgramme(conversationId, { clientId, campaignType = '', campaignName = '' }) {
  return updateById(WA_COLLECTIONS.CONVERSATIONS, conversationId, { set: { programme: { clientId: String(clientId), campaignType, campaignName } } });
}

/** Someone needs an answer from a person. Keeps the time they first asked. */
export function markWaiting(conversationId, at = new Date().toISOString()) {
  return updateById(WA_COLLECTIONS.CONVERSATIONS, conversationId, { set: { waitingSince: at } }, { waitingSince: null });
}

/** Answered another way, for example by phone. */
export function clearWaiting(conversationId) {
  return updateById(WA_COLLECTIONS.CONVERSATIONS, conversationId, { set: { waitingSince: null } });
}

/**
 * Inbound message: opens/extends the service window. Window and lastInboundAt only move
 * forward so a replayed or out-of-order old message cannot shorten the window.
 */
export async function touchInbound(conversationId, { at, wamid, previewText }) {
  const windowEnd = new Date(Date.parse(at) + SERVICE_WINDOW_MS).toISOString();
  await transition(
    WA_COLLECTIONS.CONVERSATIONS,
    { _id: conversationId, $or: [{ lastInboundAt: null }, { lastInboundAt: { $lt: at } }] },
    { set: { lastInboundAt: at, lastInboundWamid: wamid, serviceWindowExpiresAt: windowEnd, status: 'open' } },
  );
  await transition(
    WA_COLLECTIONS.CONVERSATIONS,
    { _id: conversationId, $or: [{ lastMessageAt: null }, { lastMessageAt: { $lt: at } }] },
    { set: { lastMessageAt: at, lastMessagePreview: preview(previewText), lastDirection: 'inbound' } },
  );
  return updateById(WA_COLLECTIONS.CONVERSATIONS, conversationId, { inc: { unreadCount: 1 } });
}

export function markConversationReadState(conversationId, actorId) {
  return updateById(WA_COLLECTIONS.CONVERSATIONS, conversationId, {
    set: { unreadCount: 0, lastReadAt: new Date().toISOString(), lastReadBy: actorId || null },
  });
}

export function listConversationRows({ updatedSince = null, unreadOnly = false, waitingOnly = false, group = '', skip = 0, limit = 30, waContactIds = null } = {}) {
  const filter = { lastMessageAt: { $ne: null }, ...groupFilter(group) }; // a recipient only looked up in "New message" has no messages yet
  if (updatedSince) filter.updatedAt = { $gt: updatedSince };
  if (unreadOnly) filter.unreadCount = { $gte: 1 }; // not $gt:0 — file-mode matcher treats 0 as falsy
  if (waitingOnly) filter.waitingSince = { $ne: null };
  if (Array.isArray(waContactIds)) filter.waContactId = { $in: waContactIds };
  return findMany(WA_COLLECTIONS.CONVERSATIONS, filter, {
    sort: { lastMessageAt: -1, _id: 1 },
    skip,
    limit,
  });
}
