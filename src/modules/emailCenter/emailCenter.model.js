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
  subject: '',
  html: '',
  text: '',
  payload: {},
  attempts: 0,
  maxAttempts: 3,
  nextAttemptAt: null,
  scheduledFor: null,
  sentAt: null,
  providerMessageId: '',
  lastError: '',
  meta: {},
  createdBy: null,
  updatedBy: null,
});
