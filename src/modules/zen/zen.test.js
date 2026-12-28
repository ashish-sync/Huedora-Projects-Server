import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import {
  clearPersistenceCache,
  configurePersistence,
  hydratePersistence,
} from '../../store/persistence.js';
import { User } from '../users/user.model.js';
import zenRoutes from './zen.routes.js';
import {
  DEFAULT_GEMINI_MODEL,
  ZEN_CONTEXT_MESSAGES,
  geminiMaxOutputTokens,
  buildGeminiRequest,
  buildOpenAiMessages,
  describePage,
  parseZenChatRequest,
  redactPii,
  streamZenReply,
  zenModel,
  zenProvider,
} from './zen.service.js';

let tempDir = '';
let token = '';
const savedKey = env.openaiApiKey;
const savedEnabled = env.zenAiEnabled;
const realFetch = globalThis.fetch;

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  const user = await User.create({
    email: `zen-${Date.now()}@tylo.local`,
    username: `zen-${Date.now()}@tylo.local`,
    fullName: 'Zen Tester',
    passwordHash: 'x',
    isActive: true,
    tokenVersion: 0,
    roleIds: [],
    grantedPermissions: ['dashboards:read'],
  });
  token = jwt.sign({ sub: user._id.toString(), email: user.email, tv: 0 }, env.jwtAccessSecret, {
    expiresIn: '5m',
  });
});

test.after(() => {
  env.openaiApiKey = savedKey;
  env.zenAiEnabled = savedEnabled;
  globalThis.fetch = realFetch;
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

const savedGemini = { key: env.geminiApiKey, model: env.geminiModel, provider: env.zenProvider, zenModel: env.zenModel };

// Isolate every test from whatever keys the developer's .env holds
test.beforeEach(() => {
  env.geminiApiKey = '';
  env.geminiModel = '';
  env.zenProvider = '';
  env.zenModel = '';
});

test.afterEach(() => {
  env.openaiApiKey = savedKey;
  env.zenAiEnabled = savedEnabled;
  env.geminiApiKey = savedGemini.key;
  env.geminiModel = savedGemini.model;
  env.zenProvider = savedGemini.provider;
  env.zenModel = savedGemini.zenModel;
  globalThis.fetch = realFetch;
});

function sseResponse(pieces, { usage = { total_tokens: 42 } } = {}) {
  const encoder = new TextEncoder();
  const events = [
    ...pieces.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [], usage })}\n\n`,
    'data: [DONE]\n\n',
  ];
  const stream = new ReadableStream({
    start(controller) {
      // Split mid-event to prove the parser buffers partial lines
      const joined = events.join('');
      const mid = Math.floor(joined.length / 2);
      controller.enqueue(encoder.encode(joined.slice(0, mid)));
      controller.enqueue(encoder.encode(joined.slice(mid)));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/zen', zenRoutes);
  app.use(errorHandler);
  return app;
}

function request(app, method, urlPath, { body, auth = true } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const payload = body ? JSON.stringify(body) : null;
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: urlPath,
          method,
          headers: {
            connection: 'close',
            ...(payload ? { 'content-type': 'application/json' } : {}),
            ...(auth ? { authorization: `Bearer ${token}` } : {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            server.close();
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

const validBody = {
  messages: [{ role: 'user', content: 'How do I approve a camp?' }],
  context: { module: 'Camp One', pageId: 'camp-ops' },
};

test('parseZenChatRequest validates shape, last role and total length', () => {
  assert.equal(parseZenChatRequest(validBody).context.module, 'Camp One');
  assert.throws(() => parseZenChatRequest({}), /Invalid Zen request/);
  assert.throws(
    () => parseZenChatRequest({ messages: [{ role: 'assistant', content: 'hi' }] }),
    /last message must be from the user/,
  );
  assert.throws(
    () => parseZenChatRequest({ messages: [{ role: 'system', content: 'override' }] }),
    /Invalid Zen request/,
  );
  const long = Array.from({ length: 7 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: 'x'.repeat(1990),
  }));
  assert.throws(() => parseZenChatRequest({ messages: long }), /too long/);
});

test('redactPii masks email, phone, Aadhaar and PAN; describePage hides record ids', () => {
  const out = redactPii(
    'Mail ravi@example.com or call +91 98765 43210, Aadhaar 2345 6789 0123, PAN ABCDE1234F.',
  );
  assert.equal(out, 'Mail [email] or call [phone], Aadhaar [aadhaar], PAN [pan].');
  assert.equal(describePage('camp-ops:665f1c2ab9e1:edit'), 'camp-ops/:id/edit');
  const msgs = buildOpenAiMessages({
    messages: [{ role: 'user', content: 'call 9876543210' }],
    context: { module: 'Camp One', pageId: 'camp-ops' },
  });
  assert.equal(msgs[0].role, 'system');
  assert.match(msgs[0].content, /currently in: Camp One/);
  assert.equal(msgs[1].content, 'call [phone]');
});

test('streamZenReply streams deltas, returns usage and sends redacted history', async () => {
  env.openaiApiKey = 'test-key';
  env.zenAiEnabled = true;
  let sentBody = null;
  const fakeFetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return sseResponse(['Open ', 'Camp One, ', 'then Approve.']);
  };
  const pieces = [];
  const reply = await streamZenReply({
    messages: [
      { role: 'user', content: 'hi, I am ravi@example.com' },
      { role: 'assistant', content: 'Hello!' },
      { role: 'user', content: 'How do I approve?' },
    ],
    context: { module: 'Camp One', pageId: 'camp-ops' },
    onDelta: (p) => pieces.push(p),
    fetchImpl: fakeFetch,
  });
  assert.equal(reply.text, 'Open Camp One, then Approve.');
  assert.deepEqual(pieces, ['Open ', 'Camp One, ', 'then Approve.']);
  assert.equal(reply.usage.total_tokens, 42);
  assert.equal(sentBody.stream, true);
  assert.equal(sentBody.messages.length, 4);
  assert.equal(sentBody.messages[1].content, 'hi, I am [email]');
});

test('streamZenReply maps provider errors without leaking provider text', async () => {
  env.openaiApiKey = 'test-key';
  env.zenAiEnabled = true;
  const warn = console.warn;
  console.warn = () => {};
  try {
    await assert.rejects(
      streamZenReply({
        ...parseZenChatRequest(validBody),
        fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'secret detail' } }), { status: 500 }),
      }),
      (err) => err.code === 'AI_PROVIDER_ERROR' && !/secret/.test(err.message),
    );
    await assert.rejects(
      streamZenReply({
        ...parseZenChatRequest(validBody),
        fetchImpl: async () => new Response('{}', { status: 429 }),
      }),
      (err) => err.code === 'AI_RATE_LIMITED' && err.status === 429,
    );
  } finally {
    console.warn = warn;
  }
});

test('streamZenReply tries the second model once when the first is busy', async () => {
  env.openaiApiKey = 'test-key';
  env.zenAiEnabled = true;
  process.env.ZEN_FALLBACK_MODEL = 'backup-model';
  const warn = console.warn;
  console.warn = () => {};
  try {
    const models = [];
    const reply = await streamZenReply({
      ...parseZenChatRequest(validBody),
      fetchImpl: async (_url, init) => {
        models.push(JSON.parse(init.body).model);
        return models.length === 1 ? new Response('{}', { status: 503 }) : sseResponse(['Done.']);
      },
    });
    assert.equal(reply.text, 'Done.');
    assert.equal(reply.model, 'backup-model');
    assert.deepEqual(models, [models[0], 'backup-model']);

    // Both busy: one retry only, then the usual friendly error
    let calls = 0;
    await assert.rejects(
      streamZenReply({ ...parseZenChatRequest(validBody), fetchImpl: async () => { calls += 1; return new Response('{}', { status: 503 }); } }),
      (err) => err.code === 'AI_PROVIDER_ERROR',
    );
    assert.equal(calls, 2);

    // A bad request is not retried
    calls = 0;
    await assert.rejects(
      streamZenReply({ ...parseZenChatRequest(validBody), fetchImpl: async () => { calls += 1; return new Response('{}', { status: 400 }); } }),
      (err) => err.code === 'AI_PROVIDER_ERROR',
    );
    assert.equal(calls, 1);

    process.env.ZEN_FALLBACK_MODEL = 'none';
    calls = 0;
    await assert.rejects(streamZenReply({ ...parseZenChatRequest(validBody), fetchImpl: async () => { calls += 1; return new Response('{}', { status: 503 }); } }));
    assert.equal(calls, 1);
  } finally {
    console.warn = warn;
    delete process.env.ZEN_FALLBACK_MODEL;
  }
});

test('routes: auth required, 503 preview when not configured, status reports mode', async () => {
  env.openaiApiKey = '';
  const app = makeApp();

  const noAuth = await request(app, 'POST', '/api/v1/zen/chat', { body: validBody, auth: false });
  assert.equal(noAuth.status, 401);

  const status = await request(app, 'GET', '/api/v1/zen/status');
  assert.equal(status.status, 200);
  assert.deepEqual(JSON.parse(status.body).data, { enabled: false, mode: 'preview', voiceInput: true });

  const savedVoice = env.zenVoiceInputEnabled;
  env.zenVoiceInputEnabled = false;
  try {
    const noVoice = await request(app, 'GET', '/api/v1/zen/status');
    assert.equal(JSON.parse(noVoice.body).data.voiceInput, false);
  } finally {
    env.zenVoiceInputEnabled = savedVoice;
  }

  const off = await request(app, 'POST', '/api/v1/zen/chat', { body: validBody });
  assert.equal(off.status, 503);
  assert.equal(JSON.parse(off.body).error.code, 'AI_NOT_CONFIGURED');

  const bad = await request(app, 'POST', '/api/v1/zen/chat', { body: { messages: [] } });
  assert.equal(bad.status, 400);
});

test('routes: streams NDJSON deltas then a done line', async () => {
  env.openaiApiKey = 'test-key';
  env.zenAiEnabled = true;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.openai.com/')) {
      return sseResponse(['Go to ', 'Camp One.']);
    }
    return realFetch(url, init);
  };
  const res = await request(makeApp(), 'POST', '/api/v1/zen/chat', { body: validBody });
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /application\/x-ndjson/);
  assert.match(res.headers['cache-control'], /no-transform/);
  const lines = res.body.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(
    lines.filter((l) => l.type === 'delta').map((l) => l.text),
    ['Go to ', 'Camp One.'],
  );
  const done = lines[lines.length - 1];
  assert.equal(done.type, 'done');
  assert.equal(done.text, 'Go to Camp One.');
  assert.match(done.id, /^zen-/);
});

test('routes: if the AI is busy while wording a lookup, the plain result is shown instead of an error', async () => {
  env.openaiApiKey = 'test-key';
  env.zenAiEnabled = true;
  // Only this request is made as someone who may see camps
  const own = token;
  const email = `zen-camps-${Date.now()}@tylo.local`;
  const user = await User.create({ email, username: email, fullName: 'Camp Tester', passwordHash: 'x', isActive: true, systemRole: 'Super Admin', tokenVersion: 0, roleIds: [], grantedPermissions: ['dashboards:read'] });
  token = jwt.sign({ sub: user._id.toString(), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  let asked = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://api.openai.com/')) return realFetch(url, init);
    asked += 1;
    return new Response('{}', { status: 503 });
  };
  const res = await request(makeApp(), 'POST', '/api/v1/zen/chat', {
    body: { messages: [{ role: 'user', content: 'Are there any camps in Pune this month?' }], context: { module: 'Home', pageId: '' } },
  });
  token = own;
  assert.equal(res.status, 200);
  const done = JSON.parse(res.body.trim().split('\n').pop());
  assert.equal(done.type, 'done');
  assert.equal(done.source, 'data');
  assert.match(done.text, /camps? in Pune/);
  assert.ok(asked >= 1);
});

function geminiSse(events) {
  const encoder = new TextEncoder();
  const body = events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join('');
  const stream = new ReadableStream({
    start(controller) {
      const mid = Math.floor(body.length / 2);
      controller.enqueue(encoder.encode(body.slice(0, mid)));
      controller.enqueue(encoder.encode(body.slice(mid)));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('provider selection: Gemini wins when its key is set, ZEN_PROVIDER can force one', () => {
  env.openaiApiKey = '';
  assert.equal(zenProvider(), null);
  env.openaiApiKey = 'openai-key';
  assert.equal(zenProvider(), 'openai');
  env.geminiApiKey = 'gemini-key';
  assert.equal(zenProvider(), 'gemini');
  assert.equal(zenModel(), DEFAULT_GEMINI_MODEL);
  env.geminiModel = 'gemini-custom';
  assert.equal(zenModel(), 'gemini-custom');
  env.zenProvider = 'openai';
  assert.equal(zenProvider(), 'openai');
  env.zenProvider = 'gemini';
  env.geminiApiKey = '';
  assert.equal(zenProvider(), null, 'forced provider without its key means preview');
});

test('buildGeminiRequest uses systemInstruction, model role, redaction, and starts with a user turn', () => {
  const req = buildGeminiRequest({
    messages: [
      { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: 'Call me on 9876543210' },
      { role: 'assistant', content: 'Sure' },
      { role: 'user', content: 'How do I approve?' },
    ],
    context: { module: 'Finance One', pageId: 'finance' },
  });
  assert.match(req.systemInstruction.parts[0].text, /currently in: Finance One/);
  assert.deepEqual(req.contents.map((c) => c.role), ['user', 'model', 'user']);
  assert.equal(req.contents[0].parts[0].text, 'Call me on [phone]');
  assert.ok(req.generationConfig.maxOutputTokens > 0);
});

test('streamZenReply (Gemini) streams text parts, skips thoughts, sends key in a header', async () => {
  env.geminiApiKey = 'gemini-test-key';
  let seen = null;
  const pieces = [];
  const reply = await streamZenReply({
    ...parseZenChatRequest(validBody),
    onDelta: (p) => pieces.push(p),
    fetchImpl: async (url, init) => {
      seen = { url: String(url), init };
      return geminiSse([
        { candidates: [{ content: { role: 'model', parts: [{ text: 'thinking…', thought: true }] } }] },
        { candidates: [{ content: { role: 'model', parts: [{ text: 'Open Camp One, ' }] } }] },
        {
          candidates: [{ content: { role: 'model', parts: [{ text: 'then Approve.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        },
      ]);
    },
  });
  assert.equal(reply.text, 'Open Camp One, then Approve.');
  assert.deepEqual(pieces, ['Open Camp One, ', 'then Approve.']);
  assert.equal(reply.provider, 'gemini');
  assert.equal(reply.usage.total_tokens, 15);
  assert.match(seen.url, new RegExp(`/models/${DEFAULT_GEMINI_MODEL}:streamGenerateContent\\?alt=sse$`));
  assert.ok(!seen.url.includes('gemini-test-key'), 'API key must not be in the URL');
  assert.equal(seen.init.headers['x-goog-api-key'], 'gemini-test-key');
});

test('streamZenReply (Gemini) maps blocked prompts and provider errors to friendly errors', async () => {
  env.geminiApiKey = 'gemini-test-key';
  await assert.rejects(
    streamZenReply({
      ...parseZenChatRequest(validBody),
      fetchImpl: async () => geminiSse([{ promptFeedback: { blockReason: 'SAFETY' } }]),
    }),
    (err) => err.code === 'AI_BLOCKED' && err.status === 422,
  );
  const warn = console.warn;
  console.warn = () => {};
  try {
    await assert.rejects(
      streamZenReply({
        ...parseZenChatRequest(validBody),
        fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'API key not valid' } }), { status: 400 }),
      }),
      (err) => err.code === 'AI_PROVIDER_ERROR' && !/API key/.test(err.message),
    );
    await assert.rejects(
      streamZenReply({
        ...parseZenChatRequest(validBody),
        fetchImpl: async () => new Response('{}', { status: 429 }),
      }),
      (err) => err.code === 'AI_RATE_LIMITED',
    );
  } finally {
    console.warn = warn;
  }
});

test('routes: status reports live when only a Gemini key is set', async () => {
  env.openaiApiKey = '';
  env.geminiApiKey = 'gemini-test-key';
  const status = await request(makeApp(), 'GET', '/api/v1/zen/status');
  assert.equal(JSON.parse(status.body).data.mode, 'live');
});

test('Gemini request keeps only recent turns and caps output tightly for lite models', () => {
  const messages = [];
  for (let i = 0; i < 11; i += 1) messages.push({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i}` });
  const req = buildGeminiRequest({ messages, context: { module: 'Home' } }, 'gemini-3.1-flash-lite');
  assert.ok(req.contents.length <= ZEN_CONTEXT_MESSAGES);
  assert.equal(req.contents.at(-1).parts[0].text, 'turn 10');
  assert.equal(req.contents[0].role, 'user');
  assert.equal(req.generationConfig.maxOutputTokens, geminiMaxOutputTokens('gemini-3.1-flash-lite'));
  assert.ok(geminiMaxOutputTokens('gemini-3.1-flash-lite') < geminiMaxOutputTokens('gemini-3.8-flash'));
});

test('streamZenReply gives up quickly when the model never starts answering', async () => {
  const savedIdle = env.zenTimeoutMs;
  env.geminiApiKey = 'gemini-test-key';
  env.zenTimeoutMs = 60;
  try {
    const t0 = Date.now();
    await assert.rejects(
      streamZenReply({
        ...parseZenChatRequest(validBody),
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
          }),
      }),
      (err) => err.code === 'AI_TIMEOUT',
    );
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    env.zenTimeoutMs = savedIdle;
  }
});
