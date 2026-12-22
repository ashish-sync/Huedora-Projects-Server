import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { createApiRateLimiter } from './apiRateLimit.js';

async function startApp(t) {
  const app = express();
  app.use(createApiRateLimiter({ perUser: 3, perIp: 2, windowMs: 60_000 }));
  app.get('/api/v1/thing', (_req, res) => res.json({ ok: true }));
  app.get('/api/v1/health', (_req, res) => res.json({ ok: true }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return (url, token) => fetch(`${base}${url}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} }).then((r) => r.status);
}

test('signed-out callers are limited per IP; probes are never counted', async (t) => {
  const get = await startApp(t);
  assert.deepEqual([await get('/api/v1/thing'), await get('/api/v1/thing'), await get('/api/v1/thing')], [200, 200, 429]);
  assert.equal(await get('/api/v1/health'), 200);
});

test('signed-in users each get their own allowance', async (t) => {
  const get = await startApp(t);
  const a = jwt.sign({ sub: 'user-a' }, env.jwtAccessSecret);
  const b = jwt.sign({ sub: 'user-b' }, env.jwtAccessSecret);
  for (let i = 0; i < 3; i += 1) assert.equal(await get('/api/v1/thing', a), 200);
  assert.equal(await get('/api/v1/thing', a), 429);
  assert.equal(await get('/api/v1/thing', b), 200);
});

test('a forged token counts as signed out', async (t) => {
  const get = await startApp(t);
  const fake = jwt.sign({ sub: 'user-a' }, 'not-the-secret');
  assert.deepEqual([await get('/api/v1/thing', fake), await get('/api/v1/thing', fake), await get('/api/v1/thing', fake)], [200, 200, 429]);
});
