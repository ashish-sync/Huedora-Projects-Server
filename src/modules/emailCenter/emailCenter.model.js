import { defineCollection } from '../../store/filedb.js';
import { softDelete } from '../common/counter.model.js';

export const EmailCenterSettings = defineCollection('email_center_settings', {
  ...softDelete,
  enabled: false,
  dailyQuota: 100,
  digest: {
    daily: true,
    weekly: true,
    monthly: true,
  },
  adminNotes: '',
  directAdmin: {
    dailyLimit: 0,
    checkedAt: null,
    checkedBy: null,
    notes: '',
  },
  createdBy: null,
  updatedBy: null,
});

export const EmailTemplate = defineCollection('email_templates', {
  ...softDelete,
  code: '',
  name: '',
  description: '',
  category: 'critical',
  subject: '',
  html: '',
  text: '',
  placeholders: [],
  isActive: true,
  createdBy: null,
  updatedBy: null,
});

export const EmailTrigger = defineCollection('email_triggers', {
  ...softDelete,
  code: '',
  name: '',
  description: '',
  module: 'system',
  level: 'routine',
  emailMode: 'disabled',
  inAppEnabled: true,
  emailEnabled: false,
  digestCadence: 'daily',
  dedupeWindowMinutes: 60,
  recipientRule: 'actor',
  templateCode: '',
  isActive: true,
  createdBy: null,
  updatedBy: null,
});

export const EmailDelivery = defineCollection('email_deliveries', {
  ...softDelete,
  triggerCode: '',
  templateCode: '',
  dedupeKey: '',
  priority: 'important',
  status: 'queued',
  to: [],
  cc: [],
  bcc: [],
  /** Sender display name and reply address; blank uses the system ones. The From address never changes. */
  fromName: '',
  replyTo: '',
  /** [{ id, filename, contentType, size }]; the files are in email_attachments until the email is sent. */
  attachments: [],
  subject: '',
  html: '',
  text: '',
  payload: {},
  attempts: 0,
  maxAttempts: 3,
  nextAttemptAt: null,
  scheduledFor: null,
  /** For a dated email, such as a client MIS: never sent after this time. Blank keeps trying. */
  expiresAt: null,
  sentAt: null,
  /** Addresses the mail server refused although the email went to others. */
  rejected: [],
  providerMessageId: '',
  lastError: '',
  meta: {},
  createdBy: null,
  updatedBy: null,
});

export const EmailAttachment = defineCollection('email_attachments', {
  contentBase64: '',
});
