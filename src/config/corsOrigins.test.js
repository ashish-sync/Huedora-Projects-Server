import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allowedClientOrigins,
  corsOriginCallback,
  isAllowedClientOrigin,
  primaryClientOrigin,
} from './corsOrigins.js';

test('allows apex and www twins for Prod', () => {
  const origins = allowedClientOrigins('https://tylo.systems');
  assert.ok(origins.includes('https://tylo.systems'));
  assert.ok(origins.includes('https://www.tylo.systems'));
  assert.equal(isAllowedClientOrigin('https://www.tylo.systems', 'https://tylo.systems'), true);
  assert.equal(isAllowedClientOrigin('https://evil.example', 'https://tylo.systems'), false);
});

test('accepts a comma-separated CLIENT_ORIGIN list', () => {
  const origins = allowedClientOrigins('https://tylo.systems, https://qa.tylo.systems');
  assert.ok(origins.includes('https://qa.tylo.systems'));
  assert.ok(origins.includes('https://www.qa.tylo.systems'));
});

test('primaryClientOrigin returns only the first configured SPA origin', () => {
  assert.equal(
    primaryClientOrigin('https://tylo.systems, https://qa.tylo.systems'),
    'https://tylo.systems',
  );
  assert.equal(primaryClientOrigin('https://qa.tylo.systems/'), 'https://qa.tylo.systems');
  assert.equal(primaryClientOrigin(''), '');
});

test('primaryClientOrigin prefers non-loopback when CLIENT_ORIGIN mixes localhost and QA', () => {
  assert.equal(
    primaryClientOrigin('http://localhost:3000, https://qa.example'),
    'https://qa.example',
  );
  assert.equal(
    primaryClientOrigin('http://127.0.0.1:5173,https://qa.tylo.systems'),
    'https://qa.tylo.systems',
  );
  assert.equal(primaryClientOrigin('http://localhost:5173'), 'http://localhost:5173');
});

test('CORS middleware callback applies the configured aliases and rejects unknown browsers', () => {
  const evaluate = (origin) => {
    let result;
    corsOriginCallback(origin, (_err, allowed) => {
      result = allowed;
    }, 'https://tylo.systems, https://qa.tylo.systems');
    return result;
  };

  assert.equal(evaluate('https://www.tylo.systems'), true);
  assert.equal(evaluate('https://qa.tylo.systems'), true);
  assert.equal(evaluate('https://evil.example'), false);
  assert.equal(evaluate(undefined), true);
});

test('allows localhost and 127.0.0.1 twins for local Vite', () => {
  const origins = allowedClientOrigins('http://localhost:5173');
  assert.ok(origins.includes('http://localhost:5173'));
  assert.ok(origins.includes('http://127.0.0.1:5173'));
  assert.equal(isAllowedClientOrigin('http://127.0.0.1:5173', 'http://localhost:5173'), true);
});

test('in development allows alternate local Vite ports when CLIENT_ORIGIN is loopback', () => {
  assert.equal(isAllowedClientOrigin('http://127.0.0.1:5174', 'http://localhost:5173'), true);
  assert.equal(isAllowedClientOrigin('http://localhost:5175', 'http://127.0.0.1:5173'), true);
  assert.equal(isAllowedClientOrigin('https://evil.example', 'http://localhost:5173'), false);
});
