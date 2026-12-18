/**
 * Zen AI benchmark. Run from the server folder:
 *   node scripts/bench-zen-ai.js [model ...]
 * For each model it asks the same operational questions two ways:
 *   raw  - straight to Gemini with Zen's real request body (isolates Google's time)
 *   zen  - through Zen's real /api/v1/zen/chat route in-process (adds Zen's overhead)
 * and reports time to response headers, time to first text, total time and tokens.
 * Never prints the API key. Each request is capped at 45 s so a stuck model can't hang it.
 */
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';
import { configurePersistence, hydratePersistence } from '../src/store/persistence.js';
import { User } from '../src/modules/users/user.model.js';
import { env } from '../src/config/env.js';
import { buildGeminiRequest, parseZenChatRequest } from '../src/modules/zen/zen.service.js';
import * as zenService from '../src/modules/zen/zen.service.js';

const QUESTIONS = [
  ['Camp One', 'camp-ops', 'How do I find pending camp approvals?'],
  ['Master One', 'master-one', 'How do I add a new client contact?'],
  ['Movement One', 'movement-one', 'How do I record a goods receipt?'],
  ['Finance One', 'finance', 'Where do I see vendor bills?'],
  ['Home', 'home', 'How do I change user permissions?'],
];
const CAP_MS = 45000;
const models = process.argv.slice(2).length ? process.argv.slice(2) : [env.geminiModel || zenService.DEFAULT_GEMINI_MODEL];

if (!env.geminiApiKey) {
  console.log('GEMINI_API_KEY is not set in Tylo One - Server/.env');
  process.exit(1);
}

async function rawRun(model, module, pageId, question) {
  const body = buildGeminiRequest(parseZenChatRequest({
    messages: [{ role: 'user', content: question }],
    context: { module, pageId },
  }));
  const ctrl = new AbortController();
  const cap = setTimeout(() => ctrl.abort(), CAP_MS);
  const t0 = performance.now();
  let headersMs = null;
  let firstMs = null;
  let usage = null;
  let text = '';
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'x-goog-api-key': env.geminiApiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    headersMs = performance.now() - t0;
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      return { error: `HTTP ${res.status} ${String(j?.error?.message || '').slice(0, 80)}` };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const evt = JSON.parse(line.slice(5));
        const piece = (evt.candidates?.[0]?.content?.parts || [])
          .filter((p) => !p.thought)
          .map((p) => p.text || '')
          .join('');
        if (piece) {
          if (firstMs == null) firstMs = performance.now() - t0;
          text += piece;
        }
        if (evt.usageMetadata) usage = evt.usageMetadata;
      }
    }
  } catch (err) {
    return { error: err?.name === 'AbortError' ? `no answer within ${CAP_MS / 1000}s` : String(err?.message || err) };
  } finally {
    clearTimeout(cap);
  }
  return {
    headersMs,
    firstMs,
    totalMs: performance.now() - t0,
    promptTokens: usage?.promptTokenCount ?? 0,
    outputTokens: usage?.candidatesTokenCount ?? 0,
    thoughtTokens: usage?.thoughtsTokenCount ?? 0,
    totalTokens: usage?.totalTokenCount ?? 0,
    text,
  };
}

/** Run through Zen's real route with auth stubbed (in-process, no user DB needed). */
async function zenRun(model, module, pageId, question) {
  const { default: zenRoutes } = await import('../src/modules/zen/zen.routes.js');
  const app = express();
  app.use(express.json());
  app.use('/api/v1/zen', zenRoutes);
  return new Promise((resolve) => {
    const server = http.createServer(app).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const payload = JSON.stringify({ messages: [{ role: 'user', content: question }], context: { module, pageId } });
      const t0 = performance.now();
      let firstMs = null;
      let text = '';
      const req = http.request(
        { hostname: '127.0.0.1', port, path: '/api/v1/zen/chat', method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${benchToken}` } },
        (res) => {
          const headersMs = performance.now() - t0;
          let buf = '';
          res.on('data', (c) => {
            buf += c.toString('utf8');
            const lines = buf.split('\n');
            buf = lines.pop();
            for (const l of lines) {
              if (!l.trim()) continue;
              const evt = JSON.parse(l);
              if (evt.type === 'delta' && firstMs == null) firstMs = performance.now() - t0;
              if (evt.type === 'delta') text += evt.text;
              if (evt.type === 'done' && firstMs == null) firstMs = performance.now() - t0;
              if (evt.type === 'done') text = evt.text;
              if (evt.type === 'error') text = `[error ${evt.code}]`;
            }
          });
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode, headersMs, firstMs, totalMs: performance.now() - t0, text });
          });
        },
      );
      req.setTimeout(CAP_MS, () => req.destroy(new Error('cap')));
      req.on('error', (e) => {
        server.close();
        resolve({ error: e.message });
      });
      req.end(payload);
    });
  });
}

// Throwaway user in a temp data folder so the real route (with auth) can run
const benchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-bench-'));
configurePersistence({ backend: 'file', dataDirectory: benchDir });
await hydratePersistence();
const benchUser = await User.create({
  email: 'zen-bench@tylo.local', username: 'zen-bench@tylo.local', fullName: 'Zen Bench',
  passwordHash: 'x', isActive: true, tokenVersion: 0, roleIds: [],
});
const benchToken = jwt.sign({ sub: benchUser._id.toString(), tv: 0 }, env.jwtAccessSecret, { expiresIn: '30m' });
process.on('exit', () => fs.rmSync(benchDir, { recursive: true, force: true }));

const fmt = (ms) => (ms == null ? '   -  ' : `${(ms / 1000).toFixed(2).padStart(5)}s`);

for (const model of models) {
  env.geminiModel = model;
  env.zenModel = '';
  env.zenProvider = 'gemini';
  console.log(`\n=== ${model} ===`);
  const raw = [];
  const zen = [];
  for (const [module, pageId, q] of QUESTIONS) {
    const r = await rawRun(model, module, pageId, q);
    raw.push(r);
    if (r.error) {
      console.log(`raw  ERROR ${r.error} | ${q}`);
      continue;
    }
    console.log(
      `raw  headers ${fmt(r.headersMs)} first ${fmt(r.firstMs)} total ${fmt(r.totalMs)} | tokens in ${r.promptTokens} out ${r.outputTokens} think ${r.thoughtTokens} | ${q}`,
    );
    const z = await zenRun(model, module, pageId, q);
    zen.push(z);
    console.log(
      `zen  headers ${fmt(z.headersMs)} first ${fmt(z.firstMs)} total ${fmt(z.totalMs)} | ${z.error || `${z.text.length} chars`}`,
    );
  }
  const ok = raw.filter((r) => !r.error);
  if (ok.length) {
    const avg = (k) => ok.reduce((s, r) => s + r[k], 0) / ok.length;
    const zok = zen.filter((z) => !z.error && z.firstMs != null);
    const zavg = zok.length ? zok.reduce((s, z) => s + z.firstMs, 0) / zok.length : null;
    console.log(
      `AVG raw first ${fmt(avg('firstMs'))} total ${fmt(avg('totalMs'))} | zen first ${fmt(zavg)} | tokens/question in ${Math.round(avg('promptTokens'))} out ${Math.round(avg('outputTokens'))} think ${Math.round(avg('thoughtTokens'))} total ${Math.round(avg('totalTokens'))}`,
    );
    console.log(`sample answer: ${ok[0].text.replace(/\s+/g, ' ').slice(0, 220)}`);
  }
}
