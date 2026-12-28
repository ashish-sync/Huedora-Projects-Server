/**
 * Measures Zen on the question test set with the real AI and made-up data:
 *   npm run zen:eval                 planning on
 *   npm run zen:eval -- --no-plan    keywords only (how Zen worked before)
 *   --show  print every answer    --only=compare  one group    --repeat=2  ask each twice
 * Uses the AI key in .env, so each run costs a few rupees at most. Never touches real records:
 * everything lives in a temporary folder that is deleted afterwards.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { env } from '../../src/config/env.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../src/store/persistence.js';
import { prepareZenAnswer } from '../../src/modules/zen/zen.answer.js';
import { ZEN_FIRST_TOKEN_TIMEOUT_MS, ZEN_PLAN_TIMEOUT_MS, streamZenReply, zenModel, zenPlannerModel } from '../../src/modules/zen/zen.service.js';
import { NOW, seedZenEval } from './seed.js';
import { QUESTIONS, grade } from './questions.js';

const args = process.argv.slice(2);
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const show = args.includes('--show');
const repeat = Math.max(1, Number(option('repeat')) || 1);
env.zenPlannerEnabled = !args.includes('--no-plan');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-eval-'));
configurePersistence({ backend: 'file', dataDirectory: dir });
await hydratePersistence();
const user = await seedZenEval();

/** Every byte sent to the AI, to prove no name leaves. */
const sent = [];
/** Free AI keys allow 15 requests a minute for each model, so requests are spaced out (--rpm=0 to not). */
const rpm = option('rpm') === undefined ? 13 : Number(option('rpm'));
const nextAt = new Map();
const spy = async (url, init) => {
  sent.push(String(init?.body || ''));
  const model = String(url).match(/models\/([^:]+)/)?.[1] || 'model';
  if (rpm) {
    const at = Math.max(Date.now(), nextAt.get(model) || 0);
    nextAt.set(model, at + 60000 / rpm);
    const waited = at - Date.now();
    if (waited > 0) await new Promise((r) => setTimeout(r, waited));
  }
  const { signal, ...rest } = init; // waiting must not count as a slow answer
  void signal;
  const started = Date.now();
  // The app's own time limits, counted from when the request really goes out
  const answering = String(url).includes('stream');
  const res = await globalThis.fetch(url, { ...rest, signal: AbortSignal.timeout(answering ? ZEN_FIRST_TOKEN_TIMEOUT_MS : ZEN_PLAN_TIMEOUT_MS) });
  if (!res.ok) console.log(`  AI said ${res.status} (${model})`);
  aiMs.push({ kind: answering ? 'answer' : 'plan', ms: Date.now() - started });
  return res;
};
const aiMs = [];
const PRIVATE_RE = /Sunrise|Meridian|Quick Couriers|Bluepeak|Asha|Patil|Deshmukh|Priya|Nair|Sunil|Joshi|Meera|Lotus|98765/i;

async function askOnce(item) {
  const turns = (item.before || []).map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content }));
  const messages = [...turns, { role: 'user', content: item.q }];
  const a = await prepareZenAnswer({ messages, user, permissions: new Set(['*']), now: NOW, fetchImpl: spy });
  // What the user reads: the sentence and the figures on the card under it
  const fields = (a.card?.items || []).flatMap((i) => (Array.isArray(i.fields) ? i.fields : [])).map((f) => `${f.label}: ${f.value}`);
  let text = [a.text, ...fields].filter(Boolean).join('\n');
  let tokens = a.meta?.planTokens || 0;
  if (a.kind === 'ai') {
    const reply = await streamZenReply({ messages: a.messages, context: { module: 'Home' }, liveData: a.liveData, fetchImpl: spy });
    text = a.masker.unmask(reply.text);
    tokens += reply.usage?.total_tokens || 0;
  }
  return { text, tokens, how: `${a.meta?.planned ? `plan x${a.meta.planned}` : a.kind}: ${a.meta?.skill || '-'}` };
}

async function ask(item) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const out = await askOnce(item);
      return { item, ...out, ok: grade(item, out.text) };
    } catch (err) {
      if (attempt === 3) return { item, text: `ERROR ${err.code || ''} ${err.message}`, tokens: 0, how: 'error', ok: false };
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
}

const items = QUESTIONS.filter((q) => !option('only') || q.group === option('only')).flatMap((q) => Array(repeat).fill(q));
const results = [];
let next = 0;
await Promise.all(
  Array.from({ length: 6 }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await ask(items[i]);
    }
  }),
);

for (const r of results) {
  if (show || !r.ok) console.log(`${r.ok ? 'PASS' : 'MISS'} [${r.item.group}] ${r.item.q}\n      ${r.how}\n      ${r.text.replace(/\s*\n\s*/g, ' / ')}\n`);
}
const groups = [...new Set(results.map((r) => r.item.group))];
for (const g of groups) {
  const rows = results.filter((r) => r.item.group === g);
  console.log(`${g.padEnd(10)} ${rows.filter((r) => r.ok).length}/${rows.length}`);
}
const middle = (kind) => {
  const ms = aiMs.filter((x) => x.kind === kind).map((x) => x.ms).sort((a, b) => a - b);
  return ms.length ? `${ms.length} (middle ${ms[Math.floor(ms.length / 2)]} ms, slowest ${ms[ms.length - 1]} ms)` : 'none';
};
const leaks = sent.filter((body) => PRIVATE_RE.test(body)).length;
console.log(`\nTOTAL ${results.filter((r) => r.ok).length}/${results.length}  planning ${env.zenPlannerEnabled ? 'on' : 'off'}  answers ${zenModel()}  plans ${zenPlannerModel()}`);
console.log(`plans: ${middle('plan')}; answers: ${middle('answer')}; tokens per question: ${Math.round(results.reduce((t, r) => t + r.tokens, 0) / results.length)}`);
console.log(`AI requests: ${sent.length}; containing a real name or number: ${leaks}`);
clearPersistenceCache();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
