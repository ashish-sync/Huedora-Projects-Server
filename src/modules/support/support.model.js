import { defineCollection } from '../../store/filedb.js';

/**
 * Support requests submitted from the public/authenticated Support page.
 * Ticket references are shown once to the requester; staff triage is email-driven.
 */
export const SupportRequest = defineCollection('support_requests', {
  ticketRef: '',
  status: 'received',
  category: '',
  module: '',
  subject: '',
  description: '',
  requesterName: '',
  requesterEmail: '',
  requesterPhone: '',
  accountSpecific: false,
  userId: null,
  userEmail: '',
  attachment: null,
  ip: '',
  userAgent: '',
  ackEmailQueued: false,
  staffEmailQueued: false,
  isDeleted: false,
});
