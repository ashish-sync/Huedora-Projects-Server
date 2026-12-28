/**
 * Read models and operator actions behind the WhatsApp Centre REST API.
 * Sending itself lives in engine/messagingEngine.js.
 */
import { env } from '../../config/env.js';
import { Contact } from '../contacts/contact.model.js';
import { User } from '../users/user.model.js';
import { escapeRegex } from '../../utils/escapeRegex.js';
import { CONVERSATION_GROUPS, MESSAGE_STATUS, WA_COLLECTIONS, WA_ERROR } from './whatsapp.constants.js';
import { countWhere, findMany } from './whatsapp.atomic.js';
import { describeWhatsAppConfig, getWhatsAppConfig, isMetaConfigured } from './whatsapp.config.js';
import { getSettings } from './whatsapp.model.js';
import { maskPhone, normalizePhone, phoneHash } from './phone.js';
import {
  getWaContact,
  listConsentEvents,
  presentWaContact,
  recordOptIn,
  recordOptOut,
  waContactIdForHash,
} from './contacts.service.js';
import {
  clearWaiting,
  getConversation,
  isServiceWindowOpen,
  listConversationRows,
  markConversationReadState,
} from './conversations.service.js';
import { groupFilter, setConversationGroup } from './conversationGroups.js';
import { getMessage, listThreadMessages, presentMessage } from './messages.service.js';
import { countByStatus, dispatcherStats, kickDispatcher, requeueMessage } from './engine/dispatcher.js';
import { webhookStats } from './webhook/webhook.service.js';
import { getWhatsAppProvider } from './provider/index.js';
import { PolicyViolation } from './engine/policy.js';
import { waAudit } from './whatsapp.audit.js';

function notFound(what) {
  return new PolicyViolation('NOT_FOUND', `${what} not found`, { status: 404 });
}

/** `waContactIds` counts only those people's conversations; null = everyone's. */
export async function getOverview({ waContactIds = null } = {}) {
  const theirs = waContactIds ? { waContactId: { $in: waContactIds } } : {};
  const [settings, outbound, webhooks, templates, approved, conversations, waiting, ...waitingByGroup] = await Promise.all([
    getSettings(),
    countByStatus(),
    webhookStats(),
    countWhere(WA_COLLECTIONS.TEMPLATES, {}),
    countWhere(WA_COLLECTIONS.TEMPLATES, { status: 'APPROVED', remoteMissingAt: null }),
    countWhere(WA_COLLECTIONS.CONVERSATIONS, { lastMessageAt: { $ne: null }, ...theirs }),
    countWhere(WA_COLLECTIONS.CONVERSATIONS, { waitingSince: { $ne: null }, ...theirs }),
    ...CONVERSATION_GROUPS.map((group) => countWhere(WA_COLLECTIONS.CONVERSATIONS, { waitingSince: { $ne: null }, ...groupFilter(group), ...theirs })),
  ]);
  const cfg = getWhatsAppConfig();
  return {
    settings: {
      enabled: Boolean(settings.enabled),
      patientFormsAllowed: settings.patientFormsAllowed === true,
      defaultCountryCode: settings.defaultCountryCode,
      retentionDays: settings.retentionDays,
      optOutKeywords: settings.optOutKeywords,
      optInKeywords: settings.optInKeywords,
    },
    /** This person sees only their own and their team's conversations. */
    limited: Boolean(waContactIds),
    config: describeWhatsAppConfig(cfg),
    readyToSend: Boolean(settings.enabled) && (cfg.provider === 'mock' || isMetaConfigured(cfg)),
    /** Switched on in the server settings, separately from sending. */
    features: { zen: Boolean(env.zenWhatsAppEnabled), campMessages: Boolean(env.campWhatsAppEnabled) },
    dispatcher: dispatcherStats(),
    counts: {
      outbound, webhooks, templates, approvedTemplates: approved, conversations, waitingConversations: waiting,
      waitingByGroup: Object.fromEntries(CONVERSATION_GROUPS.map((group, i) => [group, waitingByGroup[i]])),
    },
  };
}

async function contactsById(ids) {
  if (!ids.length) return new Map();
  const { data } = await findMany(WA_COLLECTIONS.CONTACTS, { _id: { $in: ids } }, { limit: ids.length, withTotal: false });
  return new Map(data.map((c) => [c._id, c]));
}

/** People in the Contact Directory and Tylo's own team whose saved name or organisation has this word. */
async function waContactIdsFromRecords(rx, settings) {
  const [contacts, users] = await Promise.all([
    Contact.find({ isDeleted: false, $or: [{ name: rx }, { organization: rx }] }).select('contact mobile'),
    User.find({ isDeleted: false, fullName: rx }).select('phone whatsappPhone'),
  ]);
  return [...contacts.flatMap((c) => [c.contact, c.mobile]), ...users.flatMap((u) => [u.phone, u.whatsappPhone])]
    .map((phone) => normalizePhone(phone, { defaultCountryCode: settings.defaultCountryCode }))
    .filter(Boolean)
    .map((e164) => waContactIdForHash(phoneHash(e164)));
}

/** Whose name, role, organisation or latest message has this word. */
async function waContactIdsForWord(word, settings) {
  const rx = { $regex: escapeRegex(word), $options: 'i' };
  const all = { limit: null, withTotal: false };
  const [contacts, conversations, recorded] = await Promise.all([
    findMany(WA_COLLECTIONS.CONTACTS, { $or: [{ displayName: rx }, { profileName: rx }] }, all),
    findMany(WA_COLLECTIONS.CONVERSATIONS, { $or: [{ 'knownAs.name': rx }, { 'knownAs.role': rx }, { lastMessagePreview: rx }] }, all),
    word.length > 1 ? waContactIdsFromRecords(rx, settings) : [],
  ]);
  return new Set([...contacts.data.map((c) => c._id), ...conversations.data.map((c) => c.waContactId), ...recorded]);
}

/** Everyone the search fits: by number, or with every word found, in any order. Null = no search. */
async function waContactIdsForSearch(q, settings, { revealPii = false } = {}) {
  const query = String(q || '').trim().slice(0, 100);
  if (!query) return null;
  const digits = query.replace(/\D/g, '');
  if (digits.length >= 3 && /^[\d\s+().-]+$/.test(query)) {
    const e164 = normalizePhone(query, { defaultCountryCode: settings.defaultCountryCode });
    const ids = e164 ? [waContactIdForHash(phoneHash(e164))] : [];
    // Part of a number only for those who may see numbers: others could work a hidden one out.
    if (!revealPii) return ids;
    const { data } = await findMany(WA_COLLECTIONS.CONTACTS, { phoneE164: { $regex: digits.replace(/^0+(?=\d{10}$)/, '') } }, { limit: null, withTotal: false });
    return [...new Set([...ids, ...data.map((c) => c._id)])];
  }
  const words = [...new Set(query.toLowerCase().split(/\s+/))].slice(0, 6);
  const [first, ...rest] = await Promise.all(words.map((word) => waContactIdsForWord(word, settings)));
  return [...first].filter((id) => rest.every((found) => found.has(id)));
}

function presentConversation(c, contact, { revealPii }) {
  return {
    id: c._id,
    contact: presentWaContact(contact, { revealPii }),
    lastMessageAt: c.lastMessageAt,
    lastMessagePreview: c.lastMessagePreview,
    lastDirection: c.lastDirection,
    lastSentBy: c.lastSentBy || null,
    waitingSince: c.waitingSince || null,
    knownAs: c.knownAs || null,
    group: c.group || 'unknown',
    /** Chosen by a colleague, so it is not sorted automatically. */
    groupChosen: Boolean(c.groupSetBy),
    unreadCount: c.unreadCount || 0,
    serviceWindowExpiresAt: c.serviceWindowExpiresAt || null,
    windowOpen: isServiceWindowOpen(c),
    status: c.status,
    updatedAt: c.updatedAt,
  };
}

export async function listConversations({ q = '', unreadOnly = false, waitingOnly = false, group = '', page = 1, limit = 30, updatedSince = null }, viewer) {
  const settings = await getSettings();
  const found = await waContactIdsForSearch(q, settings, viewer);
  const mine = viewer?.access?.ids;
  const ids = found && mine ? found.filter(viewer.access.sees) : found || mine || null;
  if (Array.isArray(ids) && !ids.length) return { data: [], total: 0, page, limit };
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));
  const safePage = Math.max(1, Number(page) || 1);
  const { data, total } = await listConversationRows({
    updatedSince,
    unreadOnly,
    waitingOnly,
    group,
    skip: (safePage - 1) * safeLimit,
    limit: safeLimit,
    waContactIds: ids,
  });
  const contacts = await contactsById([...new Set(data.map((c) => c.waContactId))]);
  return {
    data: data.map((c) => presentConversation(c, contacts.get(c.waContactId), viewer)),
    total,
    page: safePage,
    limit: safeLimit,
    serverTime: new Date().toISOString(),
  };
}

export async function getConversationDetail(id, viewer) {
  const c = await getConversation(id);
  if (!c) throw notFound('Conversation');
  const contact = await getWaContact(c.waContactId);
  return presentConversation(c, contact, viewer);
}

export async function listMessages(conversationId, { before = null, limit = 50 } = {}, viewer) {
  const c = await getConversation(conversationId);
  if (!c) throw notFound('Conversation');
  const { data } = await listThreadMessages(conversationId, { before, limit: Number(limit) || 50 });
  return {
    data: data.map((m) => presentMessage(m, viewer)).reverse(),
    hasMore: data.length >= (Number(limit) || 50),
  };
}

export async function markConversationRead(conversationId, actor) {
  const c = await getConversation(conversationId);
  if (!c) throw notFound('Conversation');
  if ((c.unreadCount || 0) > 0 && c.lastInboundWamid && isMetaConfigured()) {
    // Blue ticks for the customer — best effort, never blocks the agent.
    getWhatsAppProvider().markRead(c.lastInboundWamid).catch((err) => {
      console.warn('[whatsapp] markRead failed:', err?.message || err);
    });
  }
  await markConversationReadState(conversationId, actor?.id);
  return { ok: true };
}

export async function markConversationAnswered(conversationId, actor, { requestMeta = {} } = {}) {
  const c = await getConversation(conversationId);
  if (!c) throw notFound('Conversation');
  if (c.waitingSince) {
    await clearWaiting(conversationId);
    await waAudit({
      action: 'WHATSAPP.CONVERSATION.ANSWERED', actor, entityType: 'whatsapp_conversation', entityId: conversationId, message: 'Marked as answered', requestMeta,
    });
  }
  return { ok: true };
}

/** Move someone to another group; an empty group sorts them automatically again. */
export async function changeConversationGroup(conversationId, group, actor, viewer, { requestMeta = {} } = {}) {
  const c = await getConversation(conversationId);
  if (!c) throw notFound('Conversation');
  if (group && !CONVERSATION_GROUPS.includes(group)) throw new PolicyViolation(WA_ERROR.VALIDATION, 'Choose HCW, Client, Internal or Unknown', { status: 400, field: 'group' });
  await setConversationGroup(conversationId, group, actor?.id);
  await waAudit({
    action: 'WHATSAPP.CONVERSATION.GROUP', actor, entityType: 'whatsapp_conversation', entityId: conversationId,
    message: group ? `Moved from ${c.group || 'unknown'} to ${group}` : 'Set to sort automatically', requestMeta,
  });
  return getConversationDetail(conversationId, viewer);
}

/** Safe to show in the browser; anything else is offered as a download. */
const VIEWABLE = /^(image\/(jpeg|png|webp)|audio\/(ogg|mpeg|mp4|aac|amr)|video\/mp4|application\/pdf)$/;

/** A photo, voice note or file someone sent. Fetched from Meta when opened; Tylo One keeps no copy. */
export async function getMessageMedia(messageId, actor, { requestMeta = {} } = {}) {
  const msg = await getMessage(messageId);
  const mediaId = msg?.direction === 'inbound' && msg.inbound?.media?.id;
  if (!mediaId) throw notFound('File');
  let file;
  try {
    file = await getWhatsAppProvider().downloadMedia(mediaId);
  } catch (err) {
    console.warn(`[whatsapp] media not fetched: ${err?.code || err?.message}`);
    throw new PolicyViolation('MEDIA_UNAVAILABLE', 'WhatsApp no longer has this file. Ask the person to send it again.', { status: 404 });
  }
  await waAudit({
    action: 'WHATSAPP.MEDIA.VIEW', actor, entityType: 'whatsapp_message', entityId: messageId, message: `Opened a received ${msg.type}`, requestMeta,
  });
  const mimeType = String(file.mimeType || msg.inbound.media.mimeType || '').split(';')[0].trim().toLowerCase();
  const viewable = VIEWABLE.test(mimeType);
  return { data: file.data, mimeType: viewable ? mimeType : 'application/octet-stream', viewable };
}

export async function revealConversationPhone(conversationId, actor, { reason = '', requestMeta = {} } = {}) {
  const c = await getConversation(conversationId);
  if (!c) throw notFound('Conversation');
  const contact = await getWaContact(c.waContactId);
  if (!contact?.phoneE164) throw notFound('Phone number');
  await waAudit({
    action: 'WHATSAPP.PII.REVEAL',
    actor,
    entityType: 'whatsapp_contact',
    entityId: contact._id,
    message: `Revealed full number ${maskPhone(contact.phoneE164)}`,
    reason: String(reason || '').slice(0, 300) || null,
    requestMeta,
  });
  return { phone: contact.phoneE164 };
}

export async function retryMessage(messageId, actor, { reason = '', requestMeta = {} } = {}) {
  const msg = await getMessage(messageId);
  if (!msg) throw notFound('Message');
  if (![MESSAGE_STATUS.AMBIGUOUS, MESSAGE_STATUS.FAILED].includes(msg.status)) {
    throw new PolicyViolation(WA_ERROR.VALIDATION, `Only failed or unconfirmed messages can be retried (status: ${msg.status})`, { status: 409 });
  }
  if (!msg.providerPayload) {
    throw new PolicyViolation(WA_ERROR.VALIDATION, 'This message failed permanently and cannot be retried; send a new one', { status: 409 });
  }
  if (msg.status === MESSAGE_STATUS.AMBIGUOUS && String(reason).trim().length < 5) {
    throw new PolicyViolation(
      WA_ERROR.VALIDATION,
      'Unconfirmed messages may already have been delivered. Give a reason (at least 5 characters) to retry.',
      { status: 400, field: 'reason' },
    );
  }
  const updated = await requeueMessage(messageId);
  if (!updated) throw new PolicyViolation(WA_ERROR.VALIDATION, 'Message state changed; refresh and try again', { status: 409 });
  await waAudit({
    action: 'WHATSAPP.MESSAGE.RETRY',
    actor,
    entityType: 'whatsapp_message',
    entityId: messageId,
    message: `Operator retry of ${msg.status} message`,
    reason: String(reason || '').slice(0, 300) || null,
    requestMeta,
  });
  kickDispatcher();
  return updated;
}

export async function setContactOptOut(waContactId, actor, { optedOut, reason = '', requestMeta = {} }) {
  const contact = await getWaContact(waContactId);
  if (!contact) throw notFound('WhatsApp contact');
  const text = String(reason || '').trim();
  if (text.length < 5) {
    throw new PolicyViolation(WA_ERROR.VALIDATION, 'Give a reason (at least 5 characters)', { status: 400, field: 'reason' });
  }
  const updated = optedOut
    ? await recordOptOut({ waContactId, source: 'operator', reason: text, actor })
    : await recordOptIn({ waContactId, source: 'operator', reason: text, actor });
  await waAudit({
    action: optedOut ? 'WHATSAPP.CONSENT.OPT_OUT' : 'WHATSAPP.CONSENT.OPT_IN',
    actor,
    entityType: 'whatsapp_contact',
    entityId: waContactId,
    reason: text,
    requestMeta,
  });
  return updated;
}

export async function getContactConsents(waContactId, viewer) {
  const contact = await getWaContact(waContactId);
  if (!contact) throw notFound('WhatsApp contact');
  return { contact: presentWaContact(contact, viewer), events: await listConsentEvents(waContactId) };
}

/** Contact Directory search for the compose dialog — name/org/phone only, never KYC fields. */
export async function searchRecipients(q, { limit = 20 } = {}) {
  const query = String(q || '').trim();
  if (query.length < 2) return [];
  const settings = await getSettings();
  const digits = query.replace(/\D/g, '');
  const rx = { $regex: escapeRegex(query), $options: 'i' };
  const or = [{ name: rx }, { organization: rx }];
  if (digits.length >= 4) {
    const drx = { $regex: escapeRegex(digits.slice(-10)), $options: 'i' };
    or.push({ contact: drx }, { mobile: drx });
  }
  const rows = await Contact.find({ isDeleted: false, $or: or })
    .select('name contact mobile contactCategory profession organization city')
    .limit(Math.min(50, limit));
  const out = [];
  for (const c of rows) {
    const e164 = normalizePhone(c.contact || c.mobile, { defaultCountryCode: settings.defaultCountryCode });
    out.push({
      contactId: String(c._id),
      name: c.name || '',
      category: c.contactCategory || '',
      profession: c.profession || '',
      organization: c.organization || '',
      city: c.city || '',
      phoneMasked: e164 ? maskPhone(e164) : '',
      hasValidPhone: Boolean(e164),
      waContactId: e164 ? waContactIdForHash(phoneHash(e164)) : null,
    });
  }
  const wa = await contactsById(out.map((r) => r.waContactId).filter(Boolean));
  return out.map((r) => ({ ...r, optedOut: Boolean(wa.get(r.waContactId)?.optedOut) }));
}
