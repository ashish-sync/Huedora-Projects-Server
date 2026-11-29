import { defineCollection } from '../../store/filedb.js';

/** Direct conversations between TYLO ONE employees (Phase 1: DMs only). */
export const ChatConversation = defineCollection('chat_conversations', {
  type: 'dm',
  participantIds: [],
  /** Sorted participant ids joined with `|` for unique DM lookup. */
  participantKey: '',
  lastMessageAt: null,
  lastMessagePreview: '',
  lastSenderId: null,
  /** Monotonic per-conversation counter used for stable message ordering. */
  messageSeq: 0,
  createdBy: null,
  /** Single pinned message id for the thread (enterprise clarity). */
  pinnedMessageId: null,
  /**
   * Ephemeral typing indicators: [{ userId, at }].
   * Entries older than TYPING_TTL_MS are ignored by readers.
   */
  typingBy: [],
});

/** Individual chat messages within a conversation. */
export const ChatMessage = defineCollection('chat_messages', {
  conversationId: null,
  senderId: null,
  /** text | file | system */
  messageType: 'text',
  body: '',
  /** Per-conversation sequence (1..n) for stable chronological ordering. */
  seq: 0,
  /** Array of user ids who have read this message. */
  readBy: [],
  replyToMessageId: null,
  replyPreview: null,
  /** [{ emoji, userIds: string[] }] */
  reactions: [],
  editedAt: null,
  isDeleted: false,
  pinnedAt: null,
  pinnedBy: null,
  /** [{ fileId, fileName, mimeType, size, urlKey }] */
  attachments: [],
  mentionUserIds: [],
});
