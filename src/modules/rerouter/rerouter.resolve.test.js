import test from 'node:test';
import assert from 'node:assert/strict';
import { preserveQueryParams } from './rerouter.resolve.js';
import { normalizeReroutePayload, parseRedirectUrl, parseExpiry } from './rerouter.model.js';

test('parseRedirectUrl normalizes paths and strips query from source key', () => {
  const pathOnly = parseRedirectUrl('/c/old-token?x=1');
  assert.equal(pathOnly.ok, true);
  assert.equal(pathOnly.sourceKey, '/c/old-token');
  assert.equal(pathOnly.search, '?x=1');

  const absolute = parseRedirectUrl('https://tylo.systems/c/old-token/?ref=a');
  assert.equal(absolute.ok, true);
  assert.equal(absolute.sourceKey, '/c/old-token');
  assert.equal(absolute.isAbsolute, true);
});

test('preserveQueryParams keeps incoming params without clobbering destination keys', () => {
  assert.equal(
    preserveQueryParams('/c/new?keep=1', '?keep=2&extra=3'),
    '/c/new?keep=1&extra=3',
  );
  assert.equal(
    preserveQueryParams('https://example.com/go', '?a=1'),
    'https://example.com/go?a=1',
  );
});

test('normalizeReroutePayload requires reason and valid URLs', () => {
  const bad = normalizeReroutePayload({
    sourceUrl: '/c/old',
    destinationUrl: '/c/new',
  });
  assert.equal(bad.ok, true);
  assert.equal(bad.reason, '');

  const good = normalizeReroutePayload({
    sourceUrl: 'https://tylo.systems/c/old',
    destinationUrl: '/c/new',
    reason: 'Token rotated',
    expiresAt: '2099-01-15',
  });
  assert.equal(good.ok, true);
  assert.equal(good.sourceKey, '/c/old');
  assert.equal(good.destinationKey, '/c/new');
  assert.ok(String(good.expiresAt).includes('2099-01-15'));
});

test('parseExpiry rejects invalid dates', () => {
  assert.equal(parseExpiry(''), null);
  assert.throws(() => parseExpiry('not-a-date'));
});
