/**
 * HTTP-level tests through the real Express app: authentication, RBAC, idempotency header,
 * PII masking, webhook verification and signature enforcement (file store).
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import jwt from 'jsonwebtoken';
import { freshWorld, inboundText, metaPayload, TEST_ENV, waitFor } from './testing/harness.js';
import { createApp } from '../../app.js';
import { env } from '../../config/env.js';
import { User } from '../users/user.model.js';
import { Contact } from '../contacts/contact.model.js';
import { signPayloadForTests } from './webhook/signature.js';
import { dispatchDue } from './engine/dispatcher.js';
import { findMany, findById } from './whatsapp.atomic.js';
import { WA_COLLECTIONS } from './whatsapp.constants.js';
import { AuditLog } from '../audit/audit.model.js';

let server;
let base;

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer(createApp());
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

before(async () => {
  await startServer();
});

test.after(() => new Promise((r) => server.close(r)));

async function makeUser(perms, suffix) {
  const user = await User.create({
    email: `wa.${suffix}@tylo.test`,
    username: `wa_${suffix}`,
    fullName: `WA ${suffix}`,
    isActive: true,
    isDeleted: false,
    passwordHash: 'x',
    roleIds: [],
    grantedPermissions: perms,
    tokenVersion: 0,
  });
  const token = jwt.sign({ sub: String(user._id), tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  return { user, token };
}

async function call(method, path, { token, body, headers = {}, raw } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body || raw ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

test('WhatsApp Centre HTTP API', async (t) => {
  const world = await freshWorld('file');
  const sender = await makeUser(['whatsapp:read', 'whatsapp:send'], 'sender');
  const reader = await makeUser(['whatsapp:read'], 'reader');
  const piiAdmin = await makeUser(['whatsapp:read', 'whatsapp:send', 'whatsapp:manage', 'whatsapp:pii'], 'admin');
  const outsider = await makeUser(['camps:read'], 'outsider');
  const contact = await Contact.create({ name: 'Ravi Kumar', contact: '9876501234', contactCategory: 'Healthcare Worker', isDeleted: false });

  const sendBody = {
    to: { contactId: String(contact._id) },
    type: 'template',
    template: { name: 'camp_reminder', language: 'en', params: ['Ravi', 'Nashik', '20 Dec 2026'] },
    purpose: 'transactional',
  };

  await t.test('authentication and permissions are enforced', async () => {
    assert.equal((await call('GET', '/api/v1/whatsapp/overview')).status, 401);
    assert.equal((await call('GET', '/api/v1/whatsapp/overview', { token: outsider.token })).status, 403);
    assert.equal((await call('GET', '/api/v1/whatsapp/overview', { token: reader.token })).status, 200);
    assert.equal((await call('POST', '/api/v1/whatsapp/messages', { token: reader.token, body: sendBody, headers: { 'Idempotency-Key': 'x' } })).status, 403);
    assert.equal((await call('PATCH', '/api/v1/whatsapp/settings', { token: sender.token, body: { enabled: false } })).status, 403);
    assert.equal((await call('POST', '/api/v1/whatsapp/templates/sync', { token: sender.token })).status, 403);
  });

  await t.test('send requires an Idempotency-Key and replays safely', async () => {
    const missing = await call('POST', '/api/v1/whatsapp/messages', { token: sender.token, body: sendBody });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error.code, 'IDEMPOTENCY_KEY_REQUIRED');

    const first = await call('POST', '/api/v1/whatsapp/messages', { token: sender.token, body: sendBody, headers: { 'Idempotency-Key': 'ui-1' } });
    assert.equal(first.status, 201);
    assert.equal(first.json.data.status, 'queued');
    assert.equal('phone' in first.json.data, false, 'messages never carry the full number');
    assert.equal(first.json.data.phoneMasked, '+91 98•••••234');

    const replay = await call('POST', '/api/v1/whatsapp/messages', { token: sender.token, body: sendBody, headers: { 'Idempotency-Key': 'ui-1' } });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.meta.replayed, true);
    assert.equal(replay.json.data.id, first.json.data.id);

    const reused = await call('POST', '/api/v1/whatsapp/messages', {
      token: sender.token,
      body: { ...sendBody, template: { ...sendBody.template, params: ['Other', 'Nashik', 'x'] } },
      headers: { 'Idempotency-Key': 'ui-1' },
    });
    assert.equal(reused.status, 409);

    await dispatchDue();
    assert.equal(world.provider.sent.length, 1);

    const audit = await AuditLog.find({ action: 'WHATSAPP.MESSAGE.QUEUE' });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].module, 'whatsapp');
    assert.ok(!JSON.stringify(audit[0]).includes('9876501234'), 'no raw phone in the audit row');
  });

  await t.test('policy blocks return 422 with the recorded message id', async () => {
    const r = await call('POST', '/api/v1/whatsapp/messages', {
      token: sender.token,
      body: { to: { phone: '9123400000' }, type: 'template', template: sendBody.template, purpose: 'transactional' },
      headers: { 'Idempotency-Key': 'ext-1' },
    });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.code, 'EXTERNAL_NUMBER_NOT_ALLOWED');
    assert.ok(r.json.error.details.messageId);
  });

  await t.test('template value errors are 422 with a field', async () => {
    const r = await call('POST', '/api/v1/whatsapp/messages', {
      token: sender.token,
      body: { ...sendBody, template: { ...sendBody.template, params: ['one'] } },
      headers: { 'Idempotency-Key': 'bad-1' },
    });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.code, 'TEMPLATE_PARAMS_MISMATCH');
    assert.equal(r.json.error.details.field, 'template.params');
  });

  await t.test('webhook GET verification uses the verify token', async () => {
    const ok = await call('GET', `/api/v1/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${TEST_ENV.WHATSAPP_VERIFY_TOKEN}&hub.challenge=12345`);
    assert.equal(ok.status, 200);
    assert.equal(ok.text, '12345');
    assert.equal((await call('GET', '/api/v1/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1')).status, 403);
  });

  await t.test('webhook POST: unsigned and tampered requests are rejected; signed ones processed', async () => {
    const payload = metaPayload({
      contacts: [{ wa_id: '919876501234', profile: { name: 'Ravi' } }],
      messages: [inboundText({ from: '919876501234', id: 'wamid.HTTP1', text: 'Kab aana hai? / when?' })],
    });
    // Byte-exact body with Meta-style escaping (\/ and \u), as Meta actually sends it.
    const raw = JSON.stringify(payload).replace(/\//g, '\\/');
    const sig = signPayloadForTests(Buffer.from(raw), TEST_ENV.WHATSAPP_APP_SECRET);

    assert.equal((await call('POST', '/api/v1/whatsapp/webhook', { raw })).status, 401);
    assert.equal((await call('POST', '/api/v1/whatsapp/webhook', { raw: raw.replace('Ravi', 'Evil'), headers: { 'X-Hub-Signature-256': sig } })).status, 401);
    const ok = await call('POST', '/api/v1/whatsapp/webhook', { raw, headers: { 'X-Hub-Signature-256': sig } });
    assert.equal(ok.status, 200);
    const again = await call('POST', '/api/v1/whatsapp/webhook', { raw, headers: { 'X-Hub-Signature-256': sig } });
    assert.equal(again.status, 200, 'replays are acknowledged (and ignored)');

    await waitFor(async () => {
      const { data } = await findMany(WA_COLLECTIONS.MESSAGES, { wamid: 'wamid.HTTP1' }, { limit: 5 });
      return data.length === 1 ? data[0] : null;
    });
    const { data: events } = await findMany(WA_COLLECTIONS.WEBHOOK_EVENTS, {}, { limit: 10 });
    assert.equal(events.length, 1);
  });

  await t.test('conversations list masks numbers unless the viewer has PII access', async () => {
    const asReader = await call('GET', '/api/v1/whatsapp/conversations', { token: reader.token });
    assert.equal(asReader.status, 200);
    const conv = asReader.json.data.find((c) => c.contact?.displayName === 'Ravi Kumar' || c.contact?.profileName === 'Ravi');
    assert.ok(conv, 'conversation listed');
    assert.equal(conv.contact.phone, '');
    assert.equal(conv.windowOpen, true);
    assert.equal(conv.unreadCount, 1);

    const asAdmin = await call('GET', '/api/v1/whatsapp/conversations', { token: piiAdmin.token });
    assert.equal(asAdmin.json.data.find((c) => c.id === conv.id).contact.phone, '919876501234');

    const thread = await call('GET', `/api/v1/whatsapp/conversations/${conv.id}/messages`, { token: reader.token });
    assert.equal(thread.status, 200);
    assert.deepEqual(thread.json.data.map((m) => m.direction), ['outbound', 'inbound'], 'chronological order');

    assert.equal((await call('POST', `/api/v1/whatsapp/conversations/${conv.id}/reveal-phone`, { token: reader.token, body: {} })).status, 403);
    const reveal = await call('POST', `/api/v1/whatsapp/conversations/${conv.id}/reveal-phone`, { token: piiAdmin.token, body: { reason: 'Call back requested' } });
    assert.equal(reveal.json.data.phone, '919876501234');
    assert.equal((await AuditLog.find({ action: 'WHATSAPP.PII.REVEAL' })).length, 1);

    await call('POST', `/api/v1/whatsapp/conversations/${conv.id}/read`, { token: reader.token });
    assert.equal((await findById(WA_COLLECTIONS.CONVERSATIONS, conv.id)).unreadCount, 0);
  });

  await t.test('recipient search returns directory people without KYC fields', async () => {
    const r = await call('GET', '/api/v1/whatsapp/recipients/search?q=ravi', { token: sender.token });
    assert.equal(r.status, 200);
    assert.equal(r.json.data[0].name, 'Ravi Kumar');
    assert.equal(r.json.data[0].phoneMasked, '+91 98•••••234');
    assert.equal(r.json.data[0].hasValidPhone, true);
    assert.ok(!('aadhaarNumber' in r.json.data[0]));
    const preview = await call('POST', '/api/v1/whatsapp/recipients/preview', { token: sender.token, body: { to: { contactId: String(contact._id) } } });
    assert.equal(preview.json.data.recipientSource, 'directory');
    assert.equal(preview.json.data.windowOpen, true);
    assert.equal(preview.json.data.canSendText, true);
  });

  await t.test('settings: manage permission, validation and audit', async () => {
    const bad = await call('PATCH', '/api/v1/whatsapp/settings', { token: piiAdmin.token, body: { retentionDays: 5 } });
    assert.equal(bad.status, 400);
    const ok = await call('PATCH', '/api/v1/whatsapp/settings', { token: piiAdmin.token, body: { enabled: false } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.data.enabled, false);
    const overview = await call('GET', '/api/v1/whatsapp/overview', { token: reader.token });
    assert.equal(overview.json.data.readyToSend, false);
    assert.equal(overview.json.data.config.accessTokenConfigured, false);
    assert.ok(!JSON.stringify(overview.json).includes(TEST_ENV.WHATSAPP_APP_SECRET), 'secrets never returned');
  });

  await t.test('templates list and sync', async () => {
    const sync = await call('POST', '/api/v1/whatsapp/templates/sync', { token: piiAdmin.token });
    assert.equal(sync.status, 200);
    const list = await call('GET', '/api/v1/whatsapp/templates', { token: reader.token });
    const reminder = list.json.data.find((x) => x.name === 'camp_reminder');
    assert.equal(reminder.usable, true);
    assert.equal(reminder.analysis.bodyParamCount, 3);
    assert.equal(list.json.data.find((x) => x.name === 'festive_offer').usable, false);
  });
});
