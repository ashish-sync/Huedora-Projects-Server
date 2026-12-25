import test from 'node:test';
import assert from 'node:assert/strict';
import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { createRefreshRateLimiter } from './refreshRateLimit.js';

async function startApp(t) {
  const app = express();
  app.use(express.json(), cookieParser());
  app.post('/refresh', createRefreshRateLimiter({ limit: 2, windowMs: 60_000 }), (_req, res) => res.json({ ok: true }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => server.close());
  return (token) => fetch(`http://127.0.0.1:${server.address().port}/refresh`, {
    method: 'POST',
    headers: token ? { Cookie: `refreshToken=${token}` } : {},
  }).then((r) => r.status);
}

const tokenFor = (sub, secret = env.jwtRefreshSecret) => jwt.sign({ sub, typ: 'refresh' }, secret);

test('people sharing one address each get their own refresh allowance', async (t) => {
  const refresh = await startApp(t);
  const a = tokenFor('user-a');
  assert.deepEqual([await refresh(a), await refresh(a), await refresh(a)], [200, 200, 429]);
  assert.equal(await refresh(tokenFor('user-b')), 200);
});

test('missing and forged tokens share the address allowance', async (t) => {
  const refresh = await startApp(t);
  assert.equal(await refresh(), 200);
  assert.equal(await refresh(tokenFor('user-a', 'not-the-secret')), 200);
  assert.equal(await refresh(tokenFor('user-b', 'not-the-secret')), 429);
  assert.equal(await refresh(tokenFor('user-a')), 200);
});
