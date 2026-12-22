import test from 'node:test';
import assert from 'node:assert/strict';
import { hideInternalMessage } from './error.js';
import { AppError } from '../utils/helpers.js';
import { isLocalRequest } from '../app.js';

test('production hides unexpected error text but keeps deliberate messages', () => {
  assert.equal(hideInternalMessage(new Error('E11000 duplicate key tylo_users'), true), true);
  assert.equal(hideInternalMessage(new AppError('Service unavailable', 503), true), false);
  const exposed = Object.assign(new Error('Needs LibreOffice'), { expose: true });
  assert.equal(hideInternalMessage(exposed, true), false);
  assert.equal(hideInternalMessage(new Error('anything'), false), false, 'development keeps the detail');
});

test('only callers on this machine count as local for /ready details', () => {
  assert.equal(isLocalRequest({ ip: '127.0.0.1' }), true);
  assert.equal(isLocalRequest({ ip: '::ffff:127.0.0.1' }), true);
  assert.equal(isLocalRequest({ ip: '::1' }), true);
  assert.equal(isLocalRequest({ ip: '203.0.113.9' }), false);
  assert.equal(isLocalRequest({}), false);
});
