import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUPPORT_CATEGORIES,
  categoryRequiresAuth,
} from './support.constants.js';
import { listSupportMeta, supportSubmitFingerprint } from './support.service.js';

test('support meta exposes categories and modules without inventing inbox domains', () => {
  const meta = listSupportMeta();
  assert.ok(meta.categories.some((c) => c.id === 'security_privacy'));
  assert.ok(meta.modules.some((m) => m.id === 'camp_one'));
  assert.match(meta.supportEmail, /@/);
});

test('account-specific categories require authentication', () => {
  assert.equal(categoryRequiresAuth('account_data'), true);
  assert.equal(categoryRequiresAuth('general'), false);
  assert.equal(categoryRequiresAuth('login_access'), false);
  assert.equal(SUPPORT_CATEGORIES.filter((c) => c.accountSpecific).length >= 1, true);
});

test('submit fingerprint is stable for email+ip', () => {
  assert.equal(
    supportSubmitFingerprint('a@example.com', '1.2.3.4'),
    supportSubmitFingerprint('A@example.com', '1.2.3.4'),
  );
  assert.notEqual(
    supportSubmitFingerprint('a@example.com', '1.2.3.4'),
    supportSubmitFingerprint('b@example.com', '1.2.3.4'),
  );
});
