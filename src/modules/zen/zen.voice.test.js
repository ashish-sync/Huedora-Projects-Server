import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { PERMISSIONS } from '../../config/constants.js';
import { errorHandler } from '../../middleware/error.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { User } from '../users/user.model.js';
import zenVoiceRoutes from './zen.voice.routes.js';

let tempDir = '';
let token = '';
let userId = '';
let engine;
let api;
let apiServer;
const seen = [];
const savedUrl = env.zenVoiceUrl;
const savedKey = env.zenVoiceKey;

const listen = (server) => new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server.address().port)));

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-voice-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  const user = await User.create({
    email: `voice-${Date.now()}@tylo.local`,
    username: `voice-${Date.now()}@tylo.local`,
    fullName: 'Voice Tester',
    passwordHash: 'x',
    isActive: true,
    tokenVersion: 0,
    roleIds: [],
    grantedPermissions: [PERMISSIONS.NOTIFICATIONS_READ],
  });
  userId = user._id.toString();
  token = jwt.sign({ sub: userId, email: user.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });

  // A stand-in for the zen-tts engine.
  engine = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, fwd: req.headers['x-forwarded-for'], auth: req.headers.authorization, body });
      if (req.url === '/api/voices') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ voices: [{ id: 'aditi', name: 'Aditi', gender: 'Female' }], speed: { min: 0.5, max: 2, default: 1 }, maxChars: 3000 }));
      } else if (JSON.parse(body || '{}').text === 'busy') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Zen Voice is busy. Please try again in a moment.' }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Sample-Rate': '24000' });
        res.write(Buffer.from([65, 2, 0, 0, 0, 1, 2]));
        setTimeout(() => res.end(Buffer.from([68, 0, 0, 0, 0])), 20);
      }
    });
  });
  env.zenVoiceUrl = `http://127.0.0.1:${await listen(engine)}`;
  env.zenVoiceKey = 'engine-secret';

  const app = express();
  app.use(express.json());
  app.use('/api/v1/zen-voice', zenVoiceRoutes);
  app.use(errorHandler);
  apiServer = http.createServer(app);
  api = `http://127.0.0.1:${await listen(apiServer)}/api/v1/zen-voice`;
});

test.after(() => {
  env.zenVoiceUrl = savedUrl;
  env.zenVoiceKey = savedKey;
  engine?.close();
  apiServer?.closeAllConnections?.();
  apiServer?.close();
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});


test('Zen Voice needs a Tylo One login', async () => {
  const s = await fetch(`${api}/status`);
  assert.equal(s.status, 401);
  const r = await fetch(`${api}/stream`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"hi"}' });
  assert.equal(r.status, 401);
  assert.equal(seen.length, 0, 'nothing reaches the engine without a login');
});

test('an account with no Tylo One role is refused', async () => {
  const bare = await User.create({
    email: `voice-bare-${Date.now()}@tylo.local`,
    username: `voice-bare-${Date.now()}@tylo.local`,
    fullName: 'No Role',
    passwordHash: 'x',
    isActive: true,
    tokenVersion: 0,
    roleIds: [],
    grantedPermissions: [],
  });
  const bareToken = jwt.sign({ sub: bare._id.toString(), email: bare.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  const r = await fetch(`${api}/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bareToken}` },
    body: '{"text":"hi"}',
  });
  assert.equal(r.status, 403);
  assert.equal(seen.length, 0);
});

test('status lists the voices for a signed-in user', async () => {
  const r = await fetch(`${api}/status`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(r.status, 200);
  const { data } = await r.json();
  assert.equal(data.available, true);
  assert.equal(data.voices[0].id, 'aditi');
});

test('stream passes the user through and returns the engine audio unchanged', async () => {
  seen.length = 0;
  const r = await fetch(`${api}/stream`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Namaste', voice: 'aditi', speed: 1.2 }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-sample-rate'), '24000');
  assert.equal(r.headers.get('x-accel-buffering'), 'no');
  const bytes = Buffer.from(await r.arrayBuffer());
  assert.deepEqual([...bytes], [65, 2, 0, 0, 0, 1, 2, 68, 0, 0, 0, 0]);
  const call = seen.find((s) => s.url === '/api/tts/stream');
  assert.equal(call.fwd, `user:${userId}`, 'the engine limits per Tylo One user');
  assert.equal(call.auth, 'Bearer engine-secret');
  assert.deepEqual(JSON.parse(call.body), { text: 'Namaste', voice: 'aditi', speed: 1.2 });
});

test('private text (store: false) reaches the engine so it skips the cache', async () => {
  seen.length = 0;
  const r = await fetch(`${api}/stream`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Your answer', voice: 'arjun', speed: 1, store: false }),
  });
  assert.equal(r.status, 200);
  await r.arrayBuffer();
  const call = seen.find((s) => s.url === '/api/tts/stream');
  assert.deepEqual(JSON.parse(call.body), { text: 'Your answer', voice: 'arjun', speed: 1, store: false });
});

test('engine busy and empty text come back as clear errors', async () => {
  const busy = await fetch(`${api}/stream`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'busy' }),
  });
  assert.equal(busy.status, 503);
  assert.equal((await busy.json()).error.code, 'VOICE_BUSY');
  const empty = await fetch(`${api}/stream`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '  ' }),
  });
  assert.equal(empty.status, 400);
});

test('engine down: status says unavailable', async () => {
  const saved = env.zenVoiceUrl;
  env.zenVoiceUrl = 'http://127.0.0.1:1';
  const r = await fetch(`${api}/status`, { headers: { Authorization: `Bearer ${token}` } });
  env.zenVoiceUrl = saved;
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.code, 'VOICE_UNAVAILABLE');
});
