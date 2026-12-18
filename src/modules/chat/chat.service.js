import { AppError } from '../../utils/helpers.js';
import { User } from '../users/user.model.js';
import { notifyUser } from '../notifications/notifyEvent.js';
import { toSignedUploadUrl } from '../files/file.routes.js';
import { ChatConversation, ChatMessage } from './chat.model.js';

const MAX_BODY = 4000;
const DIRECTORY_LIMIT = 200;
const MESSAGE_PAGE_DEFAULT = 50;
const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const TYPING_TTL_MS = 5000;
const ALLOWED_REACTIONS = new Set(['👍', '❤️', '✅', '👀', '🎉']);
const MAX_ATTACHMENTS = 5;

export function asId(value) {
  return String(value || '').trim();
}

export function dmParticipantKey(a, b) {
  return [asId(a), asId(b)].filter(Boolean).sort().join('|');
}

export function serializeDirectoryUser(user) {
  if (!user) return null;
  return {
    id: asId(user._id || user.id),
    fullName: String(user.fullName || user.username || user.email || 'User').trim(),
    email: String(user.email || '').trim(),
    designation: String(user.designation || '').trim(),
    isActive: user.isActive !== false,
  };
}

function normalizeReactions(reactions) {
  if (!Array.isArray(reactions)) return [];
  return reactions
    .map((row) => ({
      emoji: String(row?.emoji || '').trim(),
      userIds: Array.isArray(row?.userIds) ? [...new Set(row.userIds.map(asId).filter(Boolean))] : [],
    }))
    .filter((row) => row.emoji && row.userIds.length);
}

function normalizeAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .map((row) => ({
      fileId: asId(row?.fileId || row?.id),
      fileName: String(row?.fileName || row?.originalName || 'file').trim() || 'file',
      mimeType: String(row?.mimeType || row?.mimetype || 'application/octet-stream').trim(),
      size: Math.max(0, Number(row?.size) || 0),
      urlKey: String(row?.urlKey || row?.path || '').trim(),
      url: row?.urlKey || row?.path
        ? toSignedUploadUrl(String(row.urlKey || row.path))
        : String(row?.url || '').trim(),
    }))
    .filter((row) => row.urlKey || row.url);
}

function serializeReplyPreview(preview) {
  if (!preview || typeof preview !== 'object') return null;
  return {
    id: asId(preview.id || preview._id),
    body: String(preview.body || '').slice(0, 160),
    senderId: asId(preview.senderId),
  };
}

export function serializeMessage(message) {
  if (!message) return null;
  const isDeleted = message.isDeleted === true;
  return {
    id: asId(message._id),
    conversationId: asId(message.conversationId),
    senderId: asId(message.senderId),
    messageType: isDeleted ? 'system' : String(message.messageType || 'text'),
    body: isDeleted ? 'Message deleted' : String(message.body || ''),
    seq: Number(message.seq) || 0,
    readBy: Array.isArray(message.readBy) ? message.readBy.map(asId) : [],
    replyToMessageId: message.replyToMessageId ? asId(message.replyToMessageId) : null,
    replyPreview: isDeleted ? null : serializeReplyPreview(message.replyPreview),
    reactions: normalizeReactions(message.reactions),
    editedAt: message.editedAt || null,
    isDeleted,
    pinnedAt: message.pinnedAt || null,
    pinnedBy: message.pinnedBy ? asId(message.pinnedBy) : null,
    attachments: isDeleted ? [] : normalizeAttachments(message.attachments),
    mentionUserIds: Array.isArray(message.mentionUserIds)
      ? message.mentionUserIds.map(asId).filter(Boolean)
      : [],
    createdAt: message.createdAt || null,
    updatedAt: message.updatedAt || null,
  };
}

/** Keep message timestamps strictly increasing so sort+reverse stays chronological. */
export function nextMessageCreatedAt(lastMessageAt, nowMs = Date.now()) {
  const prevMs = Date.parse(String(lastMessageAt || ''));
  const ms = Number.isFinite(prevMs) && prevMs >= nowMs ? prevMs + 1 : nowMs;
  return new Date(ms).toISOString();
}

function activeTypingUserIds(conversation, selfId) {
  const now = Date.now();
  const rows = Array.isArray(conversation?.typingBy) ? conversation.typingBy : [];
  return [
    ...new Set(
      rows
        .filter((row) => {
          const at = Date.parse(String(row?.at || ''));
          if (!Number.isFinite(at) || now - at > TYPING_TTL_MS) return false;
          const uid = asId(row?.userId);
          return uid && uid !== selfId;
        })
        .map((row) => asId(row.userId)),
    ),
  ];
}

export function serializeConversation(conversation, { peer = null, unreadCount = 0, typingUserIds = [] } = {}) {
  if (!conversation) return null;
  return {
    id: asId(conversation._id),
    type: conversation.type || 'dm',
    participantIds: (conversation.participantIds || []).map(asId),
    peer,
    lastMessageAt: conversation.lastMessageAt || null,
    lastMessagePreview: String(conversation.lastMessagePreview || ''),
    lastSenderId: conversation.lastSenderId ? asId(conversation.lastSenderId) : null,
    pinnedMessageId: conversation.pinnedMessageId ? asId(conversation.pinnedMessageId) : null,
    typingUserIds: Array.isArray(typingUserIds) ? typingUserIds.map(asId).filter(Boolean) : [],
    unreadCount: Number(unreadCount) || 0,
    createdAt: conversation.createdAt || null,
    updatedAt: conversation.updatedAt || null,
  };
}

export async function loadUserMap(ids) {
  const unique = [...new Set((ids || []).map(asId).filter(Boolean))];
  if (!unique.length) return new Map();
  const rows = await User.find({
    _id: { $in: unique },
    isDeleted: { $ne: true },
  }).select('fullName email username designation isActive');
  const map = new Map();
  for (const row of rows) map.set(asId(row._id), serializeDirectoryUser(row));
  return map;
}

export async function listDirectory(currentUserId, { q = '' } = {}) {
  const selfId = asId(currentUserId);
  const query = String(q || '').trim().toLowerCase();
  const rows = await User.find({
    isDeleted: { $ne: true },
    isActive: { $ne: false },
  })
    .select('fullName email username designation isActive')
    .sort({ fullName: 1 });

  return rows
    .map(serializeDirectoryUser)
    .filter((user) => user && user.id !== selfId)
    .filter((user) => {
      if (!query) return true;
      const hay = `${user.fullName} ${user.email} ${user.designation}`.toLowerCase();
      return hay.includes(query);
    })
    .slice(0, DIRECTORY_LIMIT);
}

export async function listConversationsForUser(userId) {
  const selfId = asId(userId);
  const rows = await ChatConversation.find({
    type: 'dm',
    participantIds: { $in: [selfId] },
  })
    .sort({ lastMessageAt: -1, updatedAt: -1 })
    .limit(100);

  const peerIds = rows
    .map((row) => (row.participantIds || []).map(asId).find((id) => id && id !== selfId))
    .filter(Boolean);
  const userMap = await loadUserMap(peerIds);

  // One query for every conversation's unread messages (was one count per
  // conversation, run one after another — up to 100 round trips).
  const unreadByConversation = new Map();
  if (rows.length) {
    const unread = await ChatMessage.find({
      conversationId: { $in: rows.map((row) => asId(row._id)) },
      senderId: { $ne: selfId },
      readBy: { $nin: [selfId] },
      isDeleted: { $ne: true },
    }).select('conversationId');
    for (const msg of unread) {
      const key = asId(msg.conversationId);
      unreadByConversation.set(key, (unreadByConversation.get(key) || 0) + 1);
    }
  }

  const serialized = [];
  for (const row of rows) {
    const peerId = (row.participantIds || []).map(asId).find((id) => id && id !== selfId) || null;
    const unreadCount = unreadByConversation.get(asId(row._id)) || 0;
    serialized.push(
      serializeConversation(row, {
        peer: peerId ? userMap.get(peerId) || { id: peerId, fullName: 'Colleague', email: '', designation: '' } : null,
        unreadCount,
        typingUserIds: activeTypingUserIds(row, selfId),
      }),
    );
  }
  return serialized;
}

/**
 * Authorize 1:1 DM access for HTTP (and any future WebSocket) callers.
 */
export async function assertConversationAccess(conversationId, userId) {
  const selfId = asId(userId);
  const id = asId(conversationId);
  if (!id || !selfId) {
    throw new AppError('Conversation not found', 404, 'NOT_FOUND');
  }

  const conversation = await ChatConversation.findOne({
    _id: id,
    type: 'dm',
    participantIds: { $in: [selfId] },
  });
  if (!conversation) {
    throw new AppError('Conversation not found', 404, 'NOT_FOUND');
  }

  const participants = [
    ...new Set((conversation.participantIds || []).map(asId).filter(Boolean)),
  ];
  if (participants.length !== 2 || !participants.includes(selfId)) {
    throw new AppError('Conversation not found', 404, 'NOT_FOUND');
  }

  return conversation;
}

/** @deprecated Prefer assertConversationAccess — kept for callers/tests. */
export async function assertParticipant(conversationId, userId) {
  return assertConversationAccess(conversationId, userId);
}

/** Same gate used by REST; call from WebSocket join/subscribe handlers. */
export async function authorizeChatSocketAccess(userId, conversationId) {
  return assertConversationAccess(conversationId, userId);
}

export async function findOrCreateDm(currentUserId, peerUserId) {
  const selfId = asId(currentUserId);
  const peerId = asId(peerUserId);
  if (!peerId) throw new AppError('peerUserId is required', 400, 'VALIDATION_ERROR');
  if (peerId === selfId) throw new AppError('Cannot start a chat with yourself', 400, 'VALIDATION_ERROR');

  const peer = await User.findById(peerId);
  if (!peer || peer.isDeleted || peer.isActive === false) {
    throw new AppError('Colleague not found or inactive', 404, 'NOT_FOUND');
  }

  const participantKey = dmParticipantKey(selfId, peerId);
  let conversation = await ChatConversation.findOne({ participantKey, type: 'dm' });
  if (!conversation) {
    conversation = await ChatConversation.create({
      type: 'dm',
      participantIds: [selfId, peerId].sort(),
      participantKey,
      lastMessageAt: null,
      lastMessagePreview: '',
      lastSenderId: null,
      createdBy: selfId,
      pinnedMessageId: null,
      typingBy: [],
    });
  }

  return serializeConversation(conversation, {
    peer: serializeDirectoryUser(peer),
    unreadCount: 0,
  });
}

export async function listMessages(conversationId, userId, { page = 1, limit = MESSAGE_PAGE_DEFAULT } = {}) {
  const conversation = await assertConversationAccess(conversationId, userId);
  const selfId = asId(userId);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || MESSAGE_PAGE_DEFAULT));
  const safePage = Math.max(1, Number(page) || 1);
  const filter = { conversationId: asId(conversation._id) };
  const [rows, total] = await Promise.all([
    ChatMessage.find(filter)
      .sort({ createdAt: -1, seq: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit),
    ChatMessage.countDocuments(filter),
  ]);

  let pinnedMessage = null;
  if (conversation.pinnedMessageId) {
    const pinned = await ChatMessage.findById(asId(conversation.pinnedMessageId));
    if (pinned && asId(pinned.conversationId) === asId(conversation._id)) {
      pinnedMessage = serializeMessage(pinned);
    }
  }

  return {
    data: rows.map(serializeMessage).reverse(),
    total,
    page: safePage,
    limit: safeLimit,
    pinnedMessage,
    typingUserIds: activeTypingUserIds(conversation, selfId),
    pinnedMessageId: conversation.pinnedMessageId ? asId(conversation.pinnedMessageId) : null,
  };
}

function parseMentionIds(raw, participants, selfId) {
  const fromBody = Array.isArray(raw) ? raw : [];
  return [
    ...new Set(
      fromBody
        .map(asId)
        .filter((id) => id && id !== selfId && participants.includes(id)),
    ),
  ];
}

async function notifyMentions({ mentionIds, conversationId, messageId, senderId, preview }) {
  if (!mentionIds.length) return;
  const senderMap = await loadUserMap([senderId]);
  const senderName = senderMap.get(asId(senderId))?.fullName || 'Colleague';
  await Promise.all(
    mentionIds.map((uid) =>
      notifyUser(uid, {
        type: 'CHAT_MENTION',
        title: `${senderName} mentioned you`,
        body: String(preview || '').slice(0, 160) || 'New chat mention',
        entityType: 'ChatMessage',
        entityId: asId(messageId),
        module: 'chat',
        meta: {
          kind: 'update',
          conversationId: asId(conversationId),
          informational: true,
        },
        includeWatchers: false,
      }).catch(() => null),
    ),
  );
}

export async function sendMessage(conversationId, userId, bodyOrPayload = {}) {
  const conversation = await assertConversationAccess(conversationId, userId);
  const payload = typeof bodyOrPayload === 'string' || bodyOrPayload == null
    ? { body: bodyOrPayload }
    : bodyOrPayload;

  const text = String(payload.body ?? payload.text ?? '').trim();
  const attachments = normalizeAttachments(payload.attachments).slice(0, MAX_ATTACHMENTS);
  if (!text && !attachments.length) {
    throw new AppError('Message body or attachment is required', 400, 'VALIDATION_ERROR');
  }
  if (text.length > MAX_BODY) {
    throw new AppError(`Message must be ${MAX_BODY} characters or fewer`, 400, 'VALIDATION_ERROR');
  }

  const selfId = asId(userId);
  const participants = (conversation.participantIds || []).map(asId);
  if (!participants.includes(selfId)) {
    throw new AppError('Conversation not found', 404, 'NOT_FOUND');
  }

  let replyToMessageId = null;
  let replyPreview = null;
  const replyId = asId(payload.replyToMessageId || payload.replyTo);
  if (replyId) {
    const parent = await ChatMessage.findById(replyId);
    if (!parent || asId(parent.conversationId) !== asId(conversation._id)) {
      throw new AppError('Reply target not found', 404, 'NOT_FOUND');
    }
    replyToMessageId = asId(parent._id);
    replyPreview = {
      id: asId(parent._id),
      body: parent.isDeleted ? 'Message deleted' : String(parent.body || '').slice(0, 160),
      senderId: asId(parent.senderId),
    };
  }

  const mentionUserIds = parseMentionIds(payload.mentionUserIds, participants, selfId);
  const messageType = attachments.length && !text ? 'file' : attachments.length ? 'file' : 'text';
  const nextSeq = Math.max(0, Number(conversation.messageSeq) || 0) + 1;
  const createdAt = nextMessageCreatedAt(conversation.lastMessageAt);
  const preview = text
    || (attachments[0] ? `Attachment: ${attachments[0].fileName}` : '');

  const message = await ChatMessage.create({
    conversationId: asId(conversation._id),
    senderId: selfId,
    messageType,
    body: text,
    seq: nextSeq,
    readBy: [selfId],
    replyToMessageId,
    replyPreview,
    reactions: [],
    editedAt: null,
    isDeleted: false,
    pinnedAt: null,
    pinnedBy: null,
    attachments,
    mentionUserIds,
    createdAt,
  });

  conversation.messageSeq = nextSeq;
  conversation.lastMessageAt = createdAt;
  conversation.lastMessagePreview = preview.slice(0, 160);
  conversation.lastSenderId = selfId;
  conversation.typingBy = (Array.isArray(conversation.typingBy) ? conversation.typingBy : [])
    .filter((row) => asId(row?.userId) !== selfId);
  await conversation.save();

  await notifyMentions({
    mentionIds: mentionUserIds,
    conversationId: conversation._id,
    messageId: message._id,
    senderId: selfId,
    preview,
  });

  return serializeMessage(message);
}

export async function editMessage(conversationId, messageId, userId, body) {
  const conversation = await assertConversationAccess(conversationId, userId);
  const selfId = asId(userId);
  const message = await ChatMessage.findById(asId(messageId));
  if (!message || asId(message.conversationId) !== asId(conversation._id)) {
    throw new AppError('Message not found', 404, 'NOT_FOUND');
  }
  if (asId(message.senderId) !== selfId) {
    throw new AppError('Only the sender can edit this message', 403, 'FORBIDDEN');
  }
  if (message.isDeleted) {
    throw new AppError('Deleted messages cannot be edited', 400, 'VALIDATION_ERROR');
  }
  const createdMs = Date.parse(String(message.createdAt || ''));
  if (Number.isFinite(createdMs) && Date.now() - createdMs > EDIT_WINDOW_MS) {
    throw new AppError('Edit window has expired', 400, 'VALIDATION_ERROR');
  }
  const text = String(body || '').trim();
  if (!text) throw new AppError('Message body is required', 400, 'VALIDATION_ERROR');
  if (text.length > MAX_BODY) {
    throw new AppError(`Message must be ${MAX_BODY} characters or fewer`, 400, 'VALIDATION_ERROR');
  }

  message.body = text;
  message.editedAt = new Date().toISOString();
  message.messageType = Array.isArray(message.attachments) && message.attachments.length ? 'file' : 'text';
  await message.save();

  if (asId(conversation.lastSenderId) === selfId
    && String(conversation.lastMessageAt || '') === String(message.createdAt || '')) {
    conversation.lastMessagePreview = text.slice(0, 160);
    await conversation.save();
  }

  return serializeMessage(message);
}

export async function softDeleteMessage(
  conversationId,
  messageId,
  userId,
  { isAdmin = false, req = null, deletionReason: providedReason = null } = {},
) {
  const conversation = await assertConversationAccess(conversationId, userId);
  const selfId = asId(userId);
  const message = await ChatMessage.findById(asId(messageId));
  if (!message || asId(message.conversationId) !== asId(conversation._id)) {
    throw new AppError('Message not found', 404, 'NOT_FOUND');
  }
  if (asId(message.senderId) !== selfId && !isAdmin) {
    throw new AppError('Only the sender can delete this message', 403, 'FORBIDDEN');
  }
  const before = message.toObject ? message.toObject() : { ...message };
  const { commitUserSoftDeletion, requireDeletionReason } = await import(
    '../deletion/deletionRemark.js'
  );
  const deletionReason =
    providedReason || (req ? requireDeletionReason(req) : null);
  if (!deletionReason) {
    throw new AppError('Deletion remark is required', 400, 'DELETION_REASON_REQUIRED');
  }
  await commitUserSoftDeletion({
    req: req || { user: { _id: userId }, body: { deletionReason } },
    collection: 'chat_messages',
    doc: message,
    before,
    module: 'chat',
    entityType: 'ChatMessage',
    action: 'CHAT.MESSAGE.DELETE',
    deletionReason,
    mutate: (doc) => {
      doc.body = '';
      doc.attachments = [];
      doc.reactions = [];
      doc.mentionUserIds = [];
    },
  });

  if (asId(conversation.pinnedMessageId) === asId(message._id)) {
    conversation.pinnedMessageId = null;
    await conversation.save();
  }

  return serializeMessage(message);
}

export async function toggleReaction(conversationId, messageId, userId, emoji, { remove = false } = {}) {
  const conversation = await assertConversationAccess(conversationId, userId);
  const selfId = asId(userId);
  const reaction = String(emoji || '').trim();
  if (!ALLOWED_REACTIONS.has(reaction)) {
    throw new AppError('Unsupported reaction', 400, 'VALIDATION_ERROR');
  }
  const message = await ChatMessage.findById(asId(messageId));
  if (!message || asId(message.conversationId) !== asId(conversation._id) || message.isDeleted) {
    throw new AppError('Message not found', 404, 'NOT_FOUND');
  }

  let reactions = normalizeReactions(message.reactions);
  const existing = reactions.find((row) => row.emoji === reaction);
  if (remove) {
    if (existing) {
      existing.userIds = existing.userIds.filter((id) => id !== selfId);
    }
  } else if (existing) {
    if (!existing.userIds.includes(selfId)) existing.userIds.push(selfId);
  } else {
    reactions.push({ emoji: reaction, userIds: [selfId] });
  }
  reactions = reactions.filter((row) => row.userIds.length);
  message.reactions = reactions;
  await message.save();
  return serializeMessage(message);
}

export async function pinMessage(conversationId, messageId, userId, { unpin = false } = {}) {
  const conversation = await assertConversationAccess(conversationId, userId);
  const selfId = asId(userId);
  const message = await ChatMessage.findById(asId(messageId));
  if (!message || asId(message.conversationId) !== asId(conversation._id) || message.isDeleted) {
    throw new AppError('Message not found', 404, 'NOT_FOUND');
  }

  if (unpin) {
    if (asId(conversation.pinnedMessageId) === asId(message._id)) {
      conversation.pinnedMessageId = null;
      await conversation.save();
    }
    message.pinnedAt = null;
    message.pinnedBy = null;
    await message.save();
    return serializeMessage(message);
  }

  if (conversation.pinnedMessageId && asId(conversation.pinnedMessageId) !== asId(message._id)) {
    const prev = await ChatMessage.findById(asId(conversation.pinnedMessageId));
    if (prev) {
      prev.pinnedAt = null;
      prev.pinnedBy = null;
      await prev.save();
    }
  }

  const now = new Date().toISOString();
  message.pinnedAt = now;
  message.pinnedBy = selfId;
  await message.save();
  conversation.pinnedMessageId = asId(message._id);
  await conversation.save();
  return serializeMessage(message);
}

export async function setTyping(conversationId, userId) {
  const conversation = await assertConversationAccess(conversationId, userId);
  const selfId = asId(userId);
  const now = Date.now();
  const next = (Array.isArray(conversation.typingBy) ? conversation.typingBy : [])
    .filter((row) => {
      const at = Date.parse(String(row?.at || ''));
      const uid = asId(row?.userId);
      if (!uid || uid === selfId) return false;
      return Number.isFinite(at) && now - at <= TYPING_TTL_MS;
    });
  next.push({ userId: selfId, at: new Date(now).toISOString() });
  conversation.typingBy = next;
  await conversation.save();
  return { typingUserIds: activeTypingUserIds(conversation, selfId) };
}

export async function getTyping(conversationId, userId) {
  const conversation = await assertConversationAccess(conversationId, userId);
  return { typingUserIds: activeTypingUserIds(conversation, asId(userId)) };
}

export async function markConversationRead(conversationId, userId) {
  const conversation = await assertConversationAccess(conversationId, userId);
  const selfId = asId(userId);
  let updated = 0;
  // Clear in batches so large unread backlogs do not stick after one call.
  for (let i = 0; i < 10; i += 1) {
    const unread = await ChatMessage.find({
      conversationId: asId(conversation._id),
      senderId: { $ne: selfId },
      readBy: { $nin: [selfId] },
    }).limit(500);
    if (!unread.length) break;
    for (const message of unread) {
      const readBy = Array.isArray(message.readBy) ? message.readBy.map(asId) : [];
      if (!readBy.includes(selfId)) {
        message.readBy = [...readBy, selfId];
        await message.save();
        updated += 1;
      }
    }
    if (unread.length < 500) break;
  }
  return { updated };
}

export async function unreadTotalForUser(userId) {
  const selfId = asId(userId);
  const conversations = await ChatConversation.find({
    type: 'dm',
    participantIds: { $in: [selfId] },
  }).select('_id');
  if (!conversations.length) return 0;
  const ids = conversations.map((row) => asId(row._id));
  return ChatMessage.countDocuments({
    conversationId: { $in: ids },
    senderId: { $ne: selfId },
    readBy: { $nin: [selfId] },
    isDeleted: { $ne: true },
  });
}

export { ALLOWED_REACTIONS, TYPING_TTL_MS, EDIT_WINDOW_MS };
