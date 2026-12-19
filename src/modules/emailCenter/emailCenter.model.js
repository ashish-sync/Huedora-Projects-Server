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

/** Holds the wording an admin changed. The originals are in DEFAULT_EMAIL_TEMPLATES. */
export const EmailTemplate = defineCollection('email_templates', {
  ...softDelete,
  code: '',
  name: '',
  subject: '',
  html: '',
  text: '',
  customized: false,
  createdBy: null,
  updatedBy: null,
});

/** Holds the on/off switch of each rule in DEFAULT_EMAIL_TRIGGERS. */
export const EmailTrigger = defineCollection('email_triggers', {
  ...softDelete,
  code: '',
  name: '',
  emailEnabled: true,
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
