import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express from 'express';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import zenRoutes, { guestResolvers } from './zen.routes.js';
import {
  GUEST_GUIDES,
  GUEST_PAGES,
  buildGuestSystemPrompt,
  findGuestGuides,
  guestGuideAnswer,
  verifyGuestPass,
} from './zen.guest.js';

const saved = {
  openaiApiKey: env.openaiApiKey,
  zenAiEnabled: env.zenAiEnabled,
  geminiApiKey: env.geminiApiKey,
  zenProvider: env.zenProvider,
  fetch: globalThis.fetch,
  resolvers: { ...guestResolvers },
};
const GOOD = 'good-token';

test.beforeEach(() => {
  env.geminiApiKey = '';
  env.zenProvider = '';
  env.openaiApiKey = '';
  for (const page of Object.keys(GUEST_PAGES)) {
    guestResolvers[page] = async (token) => {
      if (token !== GOOD) throw new Error('bad link');
    };
  }
});

test.after(() => {
  env.openaiApiKey = saved.openaiApiKey;
  env.zenAiEnabled = saved.zenAiEnabled;
  env.geminiApiKey = saved.geminiApiKey;
  env.zenProvider = saved.zenProvider;
  globalThis.fetch = saved.fetch;
  Object.assign(guestResolvers, saved.resolvers);
});

function post(body, pass) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/zen', zenRoutes);
  app.use(errorHandler);
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const payload = JSON.stringify(body);
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: server.address().port,
          path: '/api/v1/zen/guest/chat',
          method: 'POST',
          headers: {
            connection: 'close',
            'content-type': 'application/json',
            ...(pass ? { 'x-zen-pass': pass } : {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
          });
        },
      );
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
      req.write(payload);
      req.end();
    });
  });
}

const ask = (content) => ({ messages: [{ role: 'user', content }] });
const lastLine = (body) => JSON.parse(body.trim().split('\n').pop());

function sse(pieces) {
  const encoder = new TextEncoder();
  const events = [
    ...pieces.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`),
    'data: [DONE]\n\n',
  ];
  return new Response(new ReadableStream({
    start(c) {
      c.enqueue(encoder.encode(events.join('')));
      c.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('every outside page has guides, and they are short and plain', () => {
  for (const page of Object.keys(GUEST_PAGES)) {
    assert.ok(GUEST_GUIDES.filter((g) => g.page === page).length >= 3, `${page} needs guides`);
  }
  for (const g of GUEST_GUIDES) {
    assert.ok(g.text.length <= 600, `${g.id} is too long`);
    assert.doesNotMatch(g.text, /\*\*|`|#/, `${g.id} uses Markdown`);
  }
});

test('guest guides match common questions on the right page only', () => {
  const cases = [
    ['request-form', 'Why does it say the camp must be booked in advance?', 'rf-date'],
    ['request-form', 'how do I submit this form', 'rf-fill'],
    ['activity-form', 'camera not working for gps selfie', 'af-selfie'],
    ['activity-form', 'where do I upload the patient form', 'af-documents'],
    ['activity-form', 'the link says unavailable', 'af-problems'],
    ['client-one', 'how do I download an invoice', 'co-docs'],
    ['client-one', 'I forgot my PIN', 'co-pin'],
    ['client-one', 'how to export camps', 'co-camps'],
  ];
  for (const [page, q, id] of cases) assert.equal(findGuestGuides(q, page)[0]?.id, id, q);
  assert.ok(findGuestGuides('gps selfie', 'client-one').every((g) => g.page === 'client-one'));
});

test('the guest prompt never carries staff modules or data', () => {
  const prompt = buildGuestSystemPrompt('activity-form', 'how do I take the gps selfie');
  assert.match(prompt, /GPS Selfie/);
  assert.match(prompt, /cannot see or look up any records/);
  for (const staff of ['Finance One', 'Payout Queue', 'Master One', 'Access Control', 'Live data']) {
    assert.ok(!prompt.includes(staff), `guest prompt mentions ${staff}`);
  }
});

test('a pass must name a known page and a link that still works', async () => {
  assert.equal((await verifyGuestPass(`client-one ${GOOD}`, guestResolvers)).page, 'client-one');
  for (const bad of ['', 'client-one', `staff ${GOOD}`, 'request-form wrong', `activity-form ${'x'.repeat(3000)}`]) {
    await assert.rejects(verifyGuestPass(bad, guestResolvers), (err) => err.status === 401);
  }
});

test('guest chat: refused without a working link, guide answer when AI is off', async () => {
  assert.equal((await post(ask('help'), null)).status, 401);
  assert.equal((await post(ask('help'), 'request-form wrong')).status, 401);

  env.zenAiEnabled = false;
  const res = await post(ask('how do I upload the doctor form'), `activity-form ${GOOD}`);
  assert.equal(res.status, 200);
  const done = lastLine(res.body);
  assert.equal(done.source, 'guide');
  assert.match(done.text, /Doctor Form \(DF\)/);
  assert.equal(guestGuideAnswer('xyzzy', 'client-one').includes('TYLO ONE contact'), true);
});

test('guest chat streams from the AI with the guest prompt, and falls back to a guide when busy', async () => {
  env.openaiApiKey = 'test-key';
  env.zenAiEnabled = true;
  process.env.ZEN_FALLBACK_MODEL = 'none';
  const warn = console.warn;
  console.warn = () => {};
  let sent = null;
  try {
    globalThis.fetch = async (_url, init) => {
      sent = JSON.parse(init.body);
      return sse(['Open ', 'Incoming Docs.']);
    };
    const res = await post(ask('Where are my invoices? Call me on 9876543210'), `client-one ${GOOD}`);
    assert.equal(res.status, 200);
    assert.equal(lastLine(res.body).text, 'Open Incoming Docs.');
    assert.match(sent.messages[0].content, /help assistant on the TYLO ONE Client One page/);
    assert.ok(!sent.messages[0].content.includes('Payout Queue'));
    assert.ok(!JSON.stringify(sent).includes('9876543210'), 'phone numbers never reach the AI');

    globalThis.fetch = async () => new Response('{}', { status: 503 });
    const busy = await post(ask('how do I export camps'), `client-one ${GOOD}`);
    const done = lastLine(busy.body);
    assert.equal(done.source, 'guide');
    assert.match(done.text, /^Zen’s AI is busy right now/);
    assert.match(done.text, /Export/);
  } finally {
    console.warn = warn;
    delete process.env.ZEN_FALLBACK_MODEL;
  }
});
