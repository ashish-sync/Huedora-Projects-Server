/**
 * WhatsApp Centre shared constants. Pure data — safe to import anywhere.
 * See docs/whatsapp-centre/01-adr.md for the reasoning behind each value.
 */

export const WA_MODULE_ID = 'whatsapp';

/** Who a conversation is with, as the inbox tabs show it. */
export const CONVERSATION_GROUPS = Object.freeze(['hcw', 'client', 'internal', 'unknown']);

/** Collection names (ADR-006). */
export const WA_COLLECTIONS = Object.freeze({
  SETTINGS: 'whatsapp_settings',
  CONTACTS: 'whatsapp_contacts',
  CONSENT_EVENTS: 'whatsapp_consent_events',
  CONVERSATIONS: 'whatsapp_conversations',
  MESSAGES: 'whatsapp_messages',
  MESSAGE_EVENTS: 'whatsapp_message_events',
  WEBHOOK_EVENTS: 'whatsapp_webhook_events',
  TEMPLATES: 'whatsapp_templates',
});

export const DIRECTION = Object.freeze({ OUTBOUND: 'outbound', INBOUND: 'inbound' });

/**
 * Outbound lifecycle.
 * queued → sending → accepted → sent → delivered → read
 *                 ↘ queued (retry)   ↘ failed
 *                 ↘ ambiguous (timeout after send; never auto-resent — ADR-004)
 * blocked = refused by policy before reaching Meta (kept for traceability).
 */
export const MESSAGE_STATUS = Object.freeze({
  QUEUED: 'queued',
  SENDING: 'sending',
  ACCEPTED: 'accepted',
  SENT: 'sent',
  DELIVERED: 'delivered',
  READ: 'read',
  FAILED: 'failed',
  AMBIGUOUS: 'ambiguous',
  BLOCKED: 'blocked',
  CANCELLED: 'cancelled',
  RECEIVED: 'received',
});

/** Forward-only rank for delivery statuses coming from Meta (ADR-005). */
export const DELIVERY_RANK = Object.freeze({
  queued: 0,
  sending: 0,
  ambiguous: 0,
  accepted: 1,
  sent: 2,
  delivered: 3,
  read: 4,
});

export const TERMINAL_OUTBOUND = new Set(['failed', 'blocked', 'cancelled', 'read']);

export const PURPOSE = Object.freeze({
  SERVICE: 'service',
  TRANSACTIONAL: 'transactional',
  MARKETING: 'marketing',
  AUTHENTICATION: 'authentication',
});
export const PURPOSES = Object.values(PURPOSE);

/** Message payload types supported by the engine. Photos and documents are sent only by Tylo One itself. */
export const MESSAGE_TYPE = Object.freeze({
  TEXT: 'text',
  TEMPLATE: 'template',
  IMAGE: 'image',
  DOCUMENT: 'document',
});
/** What a caller asks for. "file" becomes a photo or a document, depending on the file. */
export const SEND_TYPES = new Set([MESSAGE_TYPE.TEXT, MESSAGE_TYPE.TEMPLATE, 'file']);

export const RECIPIENT_SOURCE = Object.freeze({
  DIRECTORY: 'directory',
  EXTERNAL: 'external',
  INBOUND: 'inbound',
  USER: 'user',
});

export const CONSENT_STATUS = Object.freeze({
  GRANTED: 'granted',
  WITHDRAWN: 'withdrawn',
  UNKNOWN: 'unknown',
});

/** Lawful bases an operator can attest to when messaging an external number. */
export const CONSENT_BASES = Object.freeze([
  'explicit_consent',
  'requested_by_recipient',
  'contractual_engagement',
]);

export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Inbound keywords that withdraw / restore consent (case-insensitive, trimmed). */
export const DEFAULT_OPT_OUT_KEYWORDS = Object.freeze([
  'stop',
  'unsubscribe',
  'opt out',
  'optout',
  'stop all',
  'band karo',
  'बंद करो',
  'बंद',
]);
export const DEFAULT_OPT_IN_KEYWORDS = Object.freeze(['start', 'subscribe', 'opt in', 'optin', 'unstop']);

export const WEBHOOK_EVENT_STATUS = Object.freeze({
  RECEIVED: 'received',
  PROCESSING: 'processing',
  PROCESSED: 'processed',
  FAILED: 'failed',
  DEAD: 'dead',
  IGNORED: 'ignored',
});

export const LIMITS = Object.freeze({
  TEXT_MAX: 4096,
  CAPTION_MAX: 1024,
  TEMPLATE_PARAM_MAX: 1024,
  TEMPLATE_PARAMS_MAX: 50,
  IDEMPOTENCY_KEY_MAX: 200,
  MAX_SEND_ATTEMPTS: 5,
  WEBHOOK_MAX_ATTEMPTS: 8,
  LEASE_MS: 60_000,
  MEDIA_MAX_BYTES: 20 * 1024 * 1024,
});

/** What WhatsApp allows on reply buttons and tap-to-choose lists. Longer ones are refused by Meta. */
export const CHOICE_LIMITS = Object.freeze({
  BUTTONS: 3, BUTTON: 20, BUTTON_BODY: 1024, ROWS: 10, ROW_TITLE: 24, ROW_DETAIL: 72, SECTION: 24, ID: 200,
});

/** Policy / validation error codes returned to callers. */
export const WA_ERROR = Object.freeze({
  DISABLED: 'WHATSAPP_DISABLED',
  NOT_CONFIGURED: 'WHATSAPP_NOT_CONFIGURED',
  INVALID_PHONE: 'INVALID_PHONE',
  OPTED_OUT: 'RECIPIENT_OPTED_OUT',
  ERASED: 'RECIPIENT_ERASED',
  CONSENT_REQUIRED: 'CONSENT_REQUIRED',
  EXTERNAL_NOT_ALLOWED: 'EXTERNAL_NUMBER_NOT_ALLOWED',
  SERVICE_WINDOW_CLOSED: 'SERVICE_WINDOW_CLOSED',
  TEMPLATE_NOT_FOUND: 'TEMPLATE_NOT_FOUND',
  TEMPLATE_NOT_APPROVED: 'TEMPLATE_NOT_APPROVED',
  TEMPLATE_PARAMS_MISMATCH: 'TEMPLATE_PARAMS_MISMATCH',
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  VALIDATION: 'VALIDATION_ERROR',
});
