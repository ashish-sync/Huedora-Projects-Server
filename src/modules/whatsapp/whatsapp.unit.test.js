/**
 * Pure unit tests: phone handling, signature, payload parsing, error classification,
 * Meta client request/response mapping, send policy, template analysis, backoff.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { TEST_ENV } from './testing/harness.js';
import { formatPhone, maskPhone, normalizePhone, phoneHash } from './phone.js';
import { safeEqual, signPayloadForTests, verifyMetaSignature } from './webhook/signature.js';
import { extractInboundContent, parseWebhookPayload } from './webhook/parse.js';
import { classifyMetaError, classifyNetworkError, ProviderError } from './provider/errors.js';
import { createMetaCloudClient } from './provider/metaCloudClient.js';
import { buildProviderPayload, evaluateSendPolicy, PolicyViolation, validateTemplateParams } from './engine/policy.js';
import { analyzeTemplateComponents, countPositionalParams, renderTemplateText } from './templates.service.js';
import { backoffMs } from './engine/dispatcher.js';
import { WA_ERROR } from './whatsapp.constants.js';

test('normalizePhone handles Indian and international formats', () => {
  assert.equal(normalizePhone('9876543210'), '919876543210');
  assert.equal(normalizePhone('09876543210'), '919876543210');
  assert.equal(normalizePhone('+91 98765-43210'), '919876543210');
  assert.equal(normalizePhone('919876543210'), '919876543210');
  assert.equal(normalizePhone('0091 9876543210'), '919876543210');
  assert.equal(normalizePhone('+44 7700 900123'), '447700900123');
  assert.equal(normalizePhone('+1 (555) 123-4567'), '15551234567');
  // invalid
  assert.equal(normalizePhone('1234567890'), '', 'Indian mobiles start 6-9');
  assert.equal(normalizePhone('91123'), '');
  assert.equal(normalizePhone('abc'), '');
  assert.equal(normalizePhone(''), '');
  assert.equal(normalizePhone(null), '');
  assert.equal(normalizePhone('+9112345678901'), '', '91 must be followed by exactly 10 digits');
  assert.equal(normalizePhone('+1234567890123456'), '', 'longer than E.164');
});

test('maskPhone hides the middle digits; formatPhone is readable', () => {
  assert.equal(maskPhone('919876543210'), '+91 98•••••210');
  assert.equal(formatPhone('919876543210'), '+91 98765 43210');
  assert.equal(maskPhone(''), '');
  assert.ok(!maskPhone('447700900123').includes('7700900'));
});

test('phoneHash is a stable keyed HMAC', () => {
  const a = phoneHash('919876543210');
  assert.equal(a, phoneHash('919876543210'));
  assert.notEqual(a, phoneHash('919876543211'));
  assert.match(a, /^[a-f0-9]{64}$/);
  const prev = process.env.WHATSAPP_PII_PEPPER;
  process.env.WHATSAPP_PII_PEPPER = 'other-pepper';
  assert.notEqual(phoneHash('919876543210'), a, 'pepper changes the hash');
  process.env.WHATSAPP_PII_PEPPER = prev;
});

test('verifyMetaSignature accepts exact bytes only and fails closed', () => {
  // Meta escapes "/" and non-ASCII; re-stringifying the parsed body would not match.
  const raw = Buffer.from('{"object":"whatsapp_business_account","x":"a\\/b \\u0939"}');
  const sig = signPayloadForTests(raw, 'secret');
  assert.equal(verifyMetaSignature(raw, sig, 'secret'), true);
  assert.equal(verifyMetaSignature(Buffer.from(JSON.stringify(JSON.parse(raw))), sig, 'secret'), false);
  assert.equal(verifyMetaSignature(raw, sig, 'other'), false);
  assert.equal(verifyMetaSignature(raw, sig, ''), false, 'no secret → reject');
  assert.equal(verifyMetaSignature(raw, '', 'secret'), false);
  assert.equal(verifyMetaSignature(raw, 'sha256=zz', 'secret'), false);
  assert.equal(verifyMetaSignature(raw, `sha1=${'a'.repeat(40)}`, 'secret'), false);
  assert.equal(verifyMetaSignature('not-a-buffer', sig, 'secret'), false);
});

test('safeEqual is length-safe', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), false);
  assert.equal(safeEqual(undefined, 'x'), false);
});

test('parseWebhookPayload flattens messages, statuses, template updates and errors', () => {
  const payload = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'PN1', display_phone_number: '1555' },
              contacts: [{ wa_id: '919876543210', profile: { name: 'Asha' } }],
              messages: [
                { from: '919876543210', id: 'wamid.A', timestamp: '1700000000', type: 'text', text: { body: 'hi' } },
                { from: '919876543210', id: 'wamid.B', timestamp: '1700000001', type: 'image', image: { id: 'MEDIA', mime_type: 'image/jpeg', caption: 'pic' } },
                { from: '919876543210', id: 'wamid.C', timestamp: '1700000002', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'yes', title: 'Yes' } } },
                { id: 'missing-from' },
              ],
              statuses: [
                {
                  id: 'wamid.OUT', status: 'delivered', timestamp: '1700000003', recipient_id: '919876543210',
                  pricing: { billable: true, pricing_model: 'PMP', category: 'utility', type: 'regular' },
                },
                { id: 'wamid.OUT2', status: 'failed', timestamp: '1700000004', errors: [{ code: 131026, title: 'Undeliverable' }] },
              ],
              errors: [{ code: 131000, title: 'Something went wrong' }],
            },
          },
          { field: 'message_template_status_update', value: { event: 'APPROVED', message_template_name: 't', message_template_language: 'en' } },
          { field: 'account_update', value: {} },
        ],
      },
    ],
  };
  const r = parseWebhookPayload(payload);
  assert.equal(r.inbound.length, 3);
  assert.equal(r.inbound[0].profileName, 'Asha');
  assert.equal(r.inbound[0].at, new Date(1700000000 * 1000).toISOString());
  assert.equal(r.inbound[1].content.media.id, 'MEDIA');
  assert.equal(r.inbound[1].content.text, 'pic');
  assert.equal(r.inbound[2].content.interactive.id, 'yes');
  assert.equal(r.statuses.length, 2);
  assert.deepEqual(r.statuses[0].pricing, { billable: true, pricingModel: 'PMP', category: 'utility', type: 'regular' });
  assert.equal(r.statuses[1].errors[0].code, '131026');
  assert.equal(r.templateUpdates.length, 1);
  assert.equal(r.errors.length, 1);
  assert.equal(r.ignored, 1);
  assert.equal(parseWebhookPayload({ object: 'page' }).ignored, 1);
  assert.equal(parseWebhookPayload(null).ignored, 1);
});

test('extractInboundContent covers location, reaction, unknown types', () => {
  assert.equal(extractInboundContent({ type: 'location', location: { latitude: 1, longitude: 2, name: 'Clinic' } }).text, 'Clinic');
  assert.match(extractInboundContent({ type: 'reaction', reaction: { message_id: 'x', emoji: '👍' } }).text, /👍/);
  assert.equal(extractInboundContent({ type: 'unsupported' }).text, '[unsupported message]');
  assert.equal(extractInboundContent({ type: 'button', button: { text: 'STOP', payload: 'p' } }).text, 'STOP');
});

test('classifyMetaError maps codes to retry kinds', () => {
  const k = (status, code) => classifyMetaError(status, { error: { code, message: 'm' } }).kind;
  assert.equal(k(400, 130429), 'rate_limited');
  assert.equal(k(400, 131056), 'rate_limited');
  assert.equal(k(429, 1), 'rate_limited');
  assert.equal(k(500, 131000), 'retryable');
  assert.equal(k(503, 99999), 'retryable');
  assert.equal(k(401, 190), 'auth');
  assert.equal(k(400, 190), 'auth');
  assert.equal(k(400, 131026), 'permanent');
  assert.equal(k(400, 132000), 'permanent');
  assert.equal(k(400, 131047), 'permanent');
  assert.equal(classifyMetaError(400, null).kind, 'permanent');
});

test('classifyNetworkError separates pre-send failures from ambiguous ones', () => {
  assert.equal(classifyNetworkError({ cause: { code: 'ECONNREFUSED' } }).kind, 'retryable');
  assert.equal(classifyNetworkError({ cause: { code: 'ENOTFOUND' } }).kind, 'retryable');
  assert.equal(classifyNetworkError({ name: 'AbortError' }, { timedOut: true }).kind, 'ambiguous');
  assert.equal(classifyNetworkError({ cause: { code: 'ECONNRESET' } }).kind, 'ambiguous');
});

test('Meta client sends the documented request and returns the wamid', async () => {
  const calls = [];
  const client = createMetaCloudClient({
    accessToken: 'TOKEN',
    phoneNumberId: 'PN',
    graphVersion: 'v23.0',
    graphBaseUrl: 'https://graph.example',
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ contacts: [{ wa_id: '919876543210' }], messages: [{ id: 'wamid.X' }] }) };
    },
  });
  const r = await client.sendMessage({ to: '919876543210', type: 'text', text: { body: 'hi' } });
  assert.equal(r.wamid, 'wamid.X');
  assert.equal(calls[0].url, 'https://graph.example/v23.0/PN/messages');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer TOKEN');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.messaging_product, 'whatsapp');
  assert.equal(body.recipient_type, 'individual');
  assert.equal(body.to, '919876543210');
});

test('Meta client maps HTTP errors, missing wamid and timeouts', async () => {
  const errClient = createMetaCloudClient({
    accessToken: 'T', phoneNumberId: 'PN',
    fetch: async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 131026, message: 'Undeliverable' } }) }),
  });
  await assert.rejects(errClient.sendMessage({ to: '1', type: 'text', text: { body: 'x' } }), (e) => e instanceof ProviderError && e.kind === 'permanent' && e.code === '131026');

  const noId = createMetaCloudClient({ accessToken: 'T', phoneNumberId: 'PN', fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) });
  await assert.rejects(noId.sendMessage({ to: '1' }), (e) => e.kind === 'ambiguous' && e.code === 'NO_WAMID');

  const slow = createMetaCloudClient({
    accessToken: 'T', phoneNumberId: 'PN', requestTimeoutMs: 30,
    fetch: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  await assert.rejects(slow.sendMessage({ to: '1' }), (e) => e.kind === 'ambiguous' && e.code === 'TIMEOUT');

  const unconfigured = createMetaCloudClient({ accessToken: '', phoneNumberId: '' });
  await assert.rejects(unconfigured.sendMessage({ to: '1' }), (e) => e.kind === 'auth');
});

const approved = (over = {}) => ({
  name: 'camp_reminder',
  language: 'en',
  status: 'APPROVED',
  category: 'UTILITY',
  analysis: analyzeTemplateComponents([{ type: 'BODY', text: 'Hi {{1}} at {{2}}' }]),
  ...over,
});

test('evaluateSendPolicy enforces kill switch, window, opt-out, external and consent rules', () => {
  const base = {
    settings: { enabled: true },
    waContact: { optedOut: false, consents: {} },
    windowOpen: false,
    recipientSource: 'directory',
    purpose: 'transactional',
    type: 'template',
    template: approved(),
    canSendExternal: false,
  };
  const ok = (over) => evaluateSendPolicy({ ...base, ...over });
  assert.equal(ok({}).allowed, true);
  assert.equal(ok({ settings: { enabled: false } }).code, WA_ERROR.DISABLED);
  assert.equal(ok({ waContact: { erasedAt: 'x' } }).code, WA_ERROR.ERASED);
  assert.equal(ok({ type: 'text' }).code, WA_ERROR.SERVICE_WINDOW_CLOSED);
  assert.equal(ok({ type: 'text', windowOpen: true, purpose: 'service' }).allowed, true);
  assert.equal(ok({ purpose: 'service' }).code, WA_ERROR.SERVICE_WINDOW_CLOSED);
  assert.equal(ok({ waContact: { optedOut: true } }).code, WA_ERROR.OPTED_OUT);
  assert.equal(
    ok({ waContact: { optedOut: true }, windowOpen: true, purpose: 'service', type: 'text' }).allowed,
    true,
    'replying inside a window the person opened is allowed after STOP',
  );
  assert.equal(ok({ recipientSource: 'external' }).code, WA_ERROR.EXTERNAL_NOT_ALLOWED);
  assert.equal(ok({ recipientSource: 'external', canSendExternal: true }).code, WA_ERROR.CONSENT_REQUIRED);
  assert.equal(ok({ recipientSource: 'external', canSendExternal: true, attestation: { basis: 'explicit_consent' } }).allowed, true);
  assert.equal(
    ok({ recipientSource: 'external', canSendExternal: true, waContact: { consents: { transactional: { status: 'granted' } } } }).allowed,
    true,
    'recorded consent replaces attestation',
  );
  assert.equal(ok({ recipientSource: 'external', windowOpen: true, purpose: 'service', type: 'text' }).allowed, true);
  assert.equal(ok({ purpose: 'marketing' }).code, WA_ERROR.CONSENT_REQUIRED);
  assert.equal(ok({ purpose: 'marketing', waContact: { consents: { marketing: { status: 'granted' } } } }).allowed, true);
  assert.equal(ok({ template: approved({ category: 'MARKETING' }) }).code, WA_ERROR.CONSENT_REQUIRED);
  assert.equal(ok({ template: null }).code, WA_ERROR.TEMPLATE_NOT_FOUND);
  assert.equal(ok({ template: approved({ status: 'PENDING' }) }).code, WA_ERROR.TEMPLATE_NOT_APPROVED);
  assert.equal(ok({ template: approved({ remoteMissingAt: 'x' }) }).code, WA_ERROR.TEMPLATE_NOT_APPROVED);
});

test('validateTemplateParams checks count and Meta formatting rules', () => {
  const t = approved();
  assert.deepEqual(validateTemplateParams(t, { params: [' Asha ', 'Pune'] }).params, ['Asha', 'Pune']);
  assert.throws(() => validateTemplateParams(t, { params: ['Asha'] }), (e) => e instanceof PolicyViolation && e.code === WA_ERROR.TEMPLATE_PARAMS_MISMATCH);
  assert.throws(() => validateTemplateParams(t, { params: ['Asha', ''] }), /cannot be empty/);
  assert.throws(() => validateTemplateParams(t, { params: ['Asha', 'line\nbreak'] }), /new lines/);
  assert.throws(() => validateTemplateParams(t, { params: ['Asha', 'a     b'] }), /four spaces/);
  const named = approved({ analysis: analyzeTemplateComponents([{ type: 'BODY', text: 'Hi {{first_name}}' }]) });
  assert.throws(() => validateTemplateParams(named, { params: [] }), /not supported yet/);
});

test('template analysis and rendering', () => {
  assert.equal(countPositionalParams('a {{1}} b {{3}} c {{2}}'), 3);
  assert.equal(countPositionalParams('none'), 0);
  assert.equal(renderTemplateText('Hi {{1}} at {{2}}', ['Asha']), 'Hi Asha at {{2}}');
  const a = analyzeTemplateComponents([
    { type: 'HEADER', format: 'IMAGE' },
    { type: 'BODY', text: 'x {{1}}' },
  ]);
  assert.equal(a.supportedInPhase1, true);
  assert.equal(a.imageHeader, true, 'the sender must name the picture');
  assert.equal(analyzeTemplateComponents([{ type: 'HEADER', format: 'VIDEO' }, { type: 'BODY', text: 'x' }]).supportedInPhase1, false);
  const b = analyzeTemplateComponents([
    { type: 'BODY', text: 'x' },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Open', url: 'https://x/{{1}}' }] },
  ]);
  assert.equal(b.supportedInPhase1, true);
  assert.deepEqual(b.linkButton, { index: 0, base: 'https://x/' });
  const two = { type: 'URL', text: 'Open', url: 'https://x/{{1}}' };
  assert.equal(analyzeTemplateComponents([{ type: 'BODY', text: 'x' }, { type: 'BUTTONS', buttons: [two, two] }]).supportedInPhase1, false);
});

test('a link button is sent with its own ending, and only to the approved site', () => {
  const tpl = {
    name: 't',
    analysis: analyzeTemplateComponents([
      { type: 'BODY', text: 'Hi {{1}}.' },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Ask' }, { type: 'URL', text: 'Open', url: 'https://x.in/e/{{1}}' }] },
    ]),
  };
  const ok = validateTemplateParams(tpl, { params: ['Asha'], buttonUrl: 'https://x.in/e/ab.cd' });
  assert.deepEqual(buildProviderPayload({ toPhone: '91', type: 'template', template: { name: 't', language: 'en', ...ok } }).template.components[1], {
    type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: 'ab.cd' }],
  });
  for (const buttonUrl of [undefined, '', 'https://x.in/e/', 'https://evil.in/e/ab', 'https://x.in/e/a b']) {
    assert.throws(() => validateTemplateParams(tpl, { params: ['Asha'], buttonUrl }), PolicyViolation);
  }
});

test('buildProviderPayload builds text and template bodies', () => {
  assert.deepEqual(buildProviderPayload({ toPhone: '91', type: 'text', text: 'see https://x' }), {
    to: '91', type: 'text', text: { body: 'see https://x', preview_url: true },
  });
  const p = buildProviderPayload({
    toPhone: '91',
    type: 'template',
    template: { name: 'n', language: 'en', params: ['a'], headerParams: ['h'] },
    contextWamid: 'wamid.CTX',
  });
  assert.equal(p.template.language.code, 'en');
  assert.deepEqual(p.template.components[0], { type: 'header', parameters: [{ type: 'text', text: 'h' }] });
  assert.deepEqual(p.template.components[1], { type: 'body', parameters: [{ type: 'text', text: 'a' }] });
  assert.deepEqual(p.context, { message_id: 'wamid.CTX' });
});

test('backoff grows exponentially with jitter and caps at 15 minutes', () => {
  const mid = () => 0.5;
  assert.equal(backoffMs(1, 'retryable', mid), 2000);
  assert.equal(backoffMs(3, 'retryable', mid), 8000);
  assert.equal(backoffMs(1, 'rate_limited', mid), 30000);
  assert.equal(backoffMs(20, 'retryable', mid), 15 * 60_000);
  assert.ok(backoffMs(1, 'retryable', () => 0) >= 1600);
  assert.ok(backoffMs(1, 'retryable', () => 1) <= 2400);
});

test('test env is isolated', () => {
  assert.equal(process.env.WHATSAPP_PROVIDER, TEST_ENV.WHATSAPP_PROVIDER);
});
