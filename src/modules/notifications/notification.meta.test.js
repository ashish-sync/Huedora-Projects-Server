import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildNotificationMeta, APPROVAL_TITLE_RE } from './notification.meta.js';
import {
  APPROVAL_REQUEST_TYPES,
  listEventMeta,
} from './notificationCatalog.js';

describe('notification.meta (W5 NOTIF-01 / 03 / 04)', () => {
  it('exposes event registry and approval types including calendar', () => {
    const meta = buildNotificationMeta();
    assert.equal(meta.version, 'notifications-meta-w5');
    assert.ok(meta.eventRegistry.CAMP_REVIEW);
    assert.deepEqual(meta.eventRegistry, listEventMeta());
    assert.ok(meta.approvalRequestTypes.includes('CALENDAR_AVAILABILITY_REQUEST'));
    assert.deepEqual(meta.approvalRequestTypes, [...APPROVAL_REQUEST_TYPES]);
  });

  it('documents title regex and link capabilities', () => {
    const meta = buildNotificationMeta();
    assert.equal(meta.approvalTitleRegex, APPROVAL_TITLE_RE);
    assert.ok(meta.linkCapabilities.inboxDecisionTypes.includes('COMMERCIAL_SUBMIT'));
    assert.ok(meta.linkCapabilities.entityPathByType.AssetRequest);
  });
});
