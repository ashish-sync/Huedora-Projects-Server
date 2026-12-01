/**
 * NOTIF-01 / NOTIF-03 / NOTIF-04 — Notification meta (W5).
 */

import {
  NOTIFICATION_PRIORITIES,
  GROUP_WINDOW_MS,
  NOTIFICATION_FYI_TTL_DAYS,
  NOTIFICATION_APPROVAL_TTL_DAYS,
  APPROVAL_REQUEST_TYPES,
  CAMP_FYI_NOTIFICATION_TYPES,
  listEventMeta,
} from './notificationCatalog.js';

/** Mirror of notificationQuery APPROVAL_TITLE_RE (exported for meta/clients). */
export const APPROVAL_TITLE_RE =
  'needs (approval|review)|approval required|awaiting approval|pending approval';

/**
 * Deep-link + inbox decision capability map (NOTIF-04).
 * Paths match Client notificationLinks / notificationDecision today.
 */
export const NOTIFICATION_LINK_CAPABILITIES = Object.freeze({
  entityPathByType: {
    camp_ops_camp: '/camps/:id',
    Camp: '/camps/:id',
    AssetRequest: '/request-one/:id',
    Movement: '/request-one/:id',
    Asset: '/assets/:id',
    Agreement: '/agreements/:id',
    VerificationRecord: '/verifications',
    FinanceCommercialDocument: '/finance/documents/:id',
    FinanceInvoice: '/finance/vendor-bills/:id',
    PicklistSuggestion: '/masters/picklists',
  },
  deepLinkHints: ['camp_manage', 'verification_one'],
  inboxDecisionTypes: [
    'PICKLIST_SUGGESTION',
    'CAMP_HCW_GAP_APPROVAL',
    'CAMP_T2_APPROVAL',
    'COMMERCIAL_SUBMIT',
    'ASSET_REQUEST_APPROVAL',
    'MOVEMENT_APPROVAL',
  ],
});

export function buildNotificationMeta() {
  return {
    version: 'notifications-meta-w5',
    priorities: NOTIFICATION_PRIORITIES,
    groupWindowMs: GROUP_WINDOW_MS,
    ttl: {
      fyiDays: NOTIFICATION_FYI_TTL_DAYS,
      approvalDays: NOTIFICATION_APPROVAL_TTL_DAYS,
    },
    eventRegistry: listEventMeta(),
    approvalRequestTypes: [...APPROVAL_REQUEST_TYPES],
    campFyiNotificationTypes: [...CAMP_FYI_NOTIFICATION_TYPES],
    approvalTitleRegex: APPROVAL_TITLE_RE,
    linkCapabilities: NOTIFICATION_LINK_CAPABILITIES,
  };
}
