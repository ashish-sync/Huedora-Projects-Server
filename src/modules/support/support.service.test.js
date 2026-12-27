import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configurePersistence } from '../../store/persistence.js';
import { EmailDelivery } from '../emailCenter/emailCenter.model.js';
import {
  SUPPORT_CATEGORIES,
  categoryRequiresAuth,
} from './support.constants.js';
import { createSupportRequest, listSupportMeta, supportSubmitFingerprint } from './support.service.js';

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

test('both support emails use the shared design and show typed text as text', async () => {
  configurePersistence({ backend: 'file', dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-support-')) });
  await createSupportRequest({
    category: 'general', module: 'camp_one', subject: 'Report <b>missing</b>', description: 'The report <a href="https://bad.example">is missing</a> today.', requesterName: 'Asha <img src=x>', requesterEmail: 'asha@example.com',
  });
  const emails = await EmailDelivery.find({ isDeleted: false });
  assert.equal(emails.length, 2);
  for (const { html } of emails) {
    assert.match(html, /cid:tylo-logo/);
    assert.match(html, /Asha &lt;img src=x&gt;/);
    assert.doesNotMatch(html, /<img src=x>|<b>missing|<a href="https:\/\/bad/);
  }
});
