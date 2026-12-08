import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_CERTIFICATE_PREVIEW_VALUE,
  applySystemPlaceholderDefaults,
  isAutoCertificateIdPlaceholder,
  isTodayDatePlaceholder,
} from './systemPlaceholders.js';

test('detects Auto and Today even when key and label match', () => {
  assert.equal(isAutoCertificateIdPlaceholder({ key: 'Auto', label: 'Auto' }), true);
  assert.equal(isTodayDatePlaceholder({ key: 'Today', label: 'Today' }), true);
});

test('applySystemPlaceholderDefaults fills blank Auto / Today', () => {
  const next = applySystemPlaceholderDefaults(
    [
      { key: 'Name Here', label: 'Name Here' },
      { key: 'Auto', label: 'Auto' },
      { key: 'Today', label: 'Today' },
    ],
    { 'Name Here': 'Priya Sharma' },
    { today: '2026-12-08' }
  );
  assert.equal(next['Name Here'], 'Priya Sharma');
  assert.equal(next.Auto, AUTO_CERTIFICATE_PREVIEW_VALUE);
  assert.equal(next.Today, '2026-12-08');
});
