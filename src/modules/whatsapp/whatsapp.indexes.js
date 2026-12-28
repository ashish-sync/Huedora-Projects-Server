/**
 * Mongo index specs for WhatsApp collections (ADR-006). Pure data — imported by
 * store/persistence.js#ensureListIndexes, so it must not import anything.
 * Unique indexes are blocking: production boot fails loudly if they cannot be built.
 */
export const WHATSAPP_INDEX_SPECS = [
  {
    name: 'whatsapp_contacts',
    indexes: [
      { key: { phoneHash: 1 }, name: 'uniq_phoneHash', unique: true },
      { key: { contactId: 1 }, name: 'by_contactId', sparse: true },
      { key: { userId: 1 }, name: 'by_userId', sparse: true },
      { key: { optedOut: 1, updatedAt: -1 }, name: 'by_optout_updated' },
    ],
  },
  {
    name: 'whatsapp_consent_events',
    indexes: [{ key: { waContactId: 1, at: -1 }, name: 'by_contact_at' }],
  },
  {
    name: 'whatsapp_conversations',
    indexes: [
      { key: { lastMessageAt: -1 }, name: 'by_lastMessageAt' },
      { key: { waContactId: 1 }, name: 'by_waContactId' },
      { key: { updatedAt: -1 }, name: 'by_updatedAt' },
    ],
  },
  {
    name: 'whatsapp_messages',
    indexes: [
      {
        key: { wamid: 1 },
        name: 'uniq_wamid',
        unique: true,
        partialFilterExpression: { wamid: { $type: 'string' } },
      },
      { key: { conversationId: 1, createdAt: -1 }, name: 'by_conversation_created' },
      { key: { status: 1, nextAttemptAt: 1 }, name: 'dispatch_status_due' },
      { key: { status: 1, leaseUntil: 1 }, name: 'dispatch_status_lease' },
      { key: { sourceModule: 1, sourceRef: 1 }, name: 'by_source' },
      { key: { createdAt: -1 }, name: 'by_created' },
      { key: { createdBy: 1, waContactId: 1 }, name: 'by_sender_contact' },
    ],
  },
  {
    name: 'whatsapp_message_events',
    indexes: [
      { key: { wamid: 1, at: 1 }, name: 'by_wamid_at' },
      { key: { orphan: 1, createdAt: 1 }, name: 'by_orphan_created' },
    ],
  },
  {
    name: 'whatsapp_webhook_events',
    indexes: [{ key: { status: 1, nextAttemptAt: 1 }, name: 'drain_status_due' }],
  },
  {
    name: 'whatsapp_templates',
    indexes: [{ key: { name: 1, language: 1 }, name: 'uniq_name_language', unique: true }],
  },
];

/** Collections that grow with message volume — never keep them in the process cache. */
export const WHATSAPP_NEVER_CACHE = [
  'whatsapp_messages',
  'whatsapp_message_events',
  'whatsapp_webhook_events',
  'whatsapp_consent_events',
  'whatsapp_contacts',
  'whatsapp_conversations',
];
