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
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
  assert.equal(isLocalRequest(req('127.0.0.1')), true);
  assert.equal(isLocalRequest(req('::ffff:127.0.0.1')), true);
  assert.equal(isLocalRequest(req('::1')), true);
  assert.equal(isLocalRequest(req('203.0.113.9')), false);
  assert.equal(isLocalRequest({}), false);
});

test('visitors forwarded by Nginx are never local, even without trust proxy', () => {
  const viaNginx = (headers) => ({ socket: { remoteAddress: '127.0.0.1' }, ip: '127.0.0.1', headers });
  assert.equal(isLocalRequest(viaNginx({ 'x-forwarded-for': '203.0.113.9' })), false);
  assert.equal(isLocalRequest(viaNginx({ 'x-real-ip': '203.0.113.9' })), false);
  assert.equal(isLocalRequest(viaNginx({ forwarded: 'for=203.0.113.9' })), false);
});
