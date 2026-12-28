/** Planning for harder questions, and the stand-ins that keep names away from the AI. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { env } from '../../config/env.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { NOW, seedZenEval } from '../../../scripts/zen-eval/seed.js';
import { prepareZenAnswer } from './zen.answer.js';
import { buildNameIndex, clearNameIndex, createMasker, createStreamUnmasker } from './zen.mask.js';
import { ZEN_MAX_PLAN_ROUNDS, ZEN_MAX_PLAN_STEPS, needsPlanning, plannerSystem } from './zen.planner.js';
import { ZEN_TOOLS } from './zen.tools.js';
import { planZenSkills } from './skills/index.js';

const PRIVATE_RE = /Sunrise|Meridian|Quick Couriers|Bluepeak|Asha|Patil|Deshmukh|Priya|Nair|Sunil|Joshi|Meera|Lotus|98765/i;
const ALL = new Set(['*']);
const saved = { gemini: env.geminiApiKey, openai: env.openaiApiKey, provider: env.zenProvider, enabled: env.zenAiEnabled, planner: env.zenPlannerEnabled };
let dir = '';
let user;

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-plan-'));
  configurePersistence({ backend: 'file', dataDirectory: dir });
  await hydratePersistence();
  user = await seedZenEval();
  clearNameIndex();
});
test.beforeEach(() => {
  Object.assign(env, { geminiApiKey: 'test-key', openaiApiKey: '', zenProvider: 'gemini', zenAiEnabled: true, zenPlannerEnabled: true });
});
test.after(() => {
  Object.assign(env, { geminiApiKey: saved.gemini, openaiApiKey: saved.openai, zenProvider: saved.provider, zenAiEnabled: saved.enabled, zenPlannerEnabled: saved.planner });
  clearNameIndex();
  clearPersistenceCache();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/** A stand-in AI that returns the given plans in order and remembers what it was sent. */
function fakeAi(...plans) {
  const sent = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(init.body);
    const next = plans.shift();
    const plan = typeof next === 'function' ? next(body) : next;
    if (plan instanceof Error) throw plan;
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }], usageMetadata: { totalTokenCount: 100 } }),
      { status: 200 },
    );
  };
  return { sent, fetchImpl };
}
const plan = (steps, extra = {}) => ({ steps, lookAgain: false, cannotAnswer: '', ...extra });
const ask = (content, ai, { before = [], permissions = ALL, who = user } = {}) =>
  prepareZenAnswer({ messages: [...before, { role: 'user', content }], user: who, permissions, now: NOW, fetchImpl: ai.fetchImpl });

const INDEX = buildNameIndex({
  clients: ['Sunrise Pharma Limited', 'Meridian Healthcare Pvt Ltd', 'Hold Pharma'],
  people: ['Asha Patil', 'Dr. Ravi Kumar Deshmukh'],
  places: ['Pune', 'Nagpur'],
});

test('names become stand-ins in any letter case, and come back exactly as typed', () => {
  const m = createMasker(INDEX);
  const q = 'compare sunrise pharma and Meridian Healthcare in Pune, done by asha';
  const masked = m.mask(q);
  assert.equal(masked, 'compare [Client 1] and [Client 2] in Pune, done by [Person 1]');
  assert.equal(m.unmask(masked), q);
  // The full and short company names are the same client
  assert.equal(m.mask('Sunrise Pharma Limited has 3 camps'), '[Client 1] has 3 camps');
  assert.equal(m.mask('Sunrise Pharma’s camps'), '[Client 1]’s camps');
});

test('unknown names that look like names are hidden; app words, places and dates are not', () => {
  const m = createMasker(INDEX);
  assert.equal(m.mask('camps for Zenith Biotech in Nagpur'), 'camps for [Name 1] in Nagpur');
  assert.equal(m.mask('payouts to Kavita Rao'), 'payouts to [Name 2]');
  for (const q of [
    'How many Camp Payouts are pending in Finance One?',
    'Which Goods Issue is open in Movement One this December?',
    'Show camps On Hold in Pune from 01-12-2026 to 10-12-2026',
  ]) assert.equal(m.mask(q), q);
});

test('phone, email, Aadhaar, PAN and long numbers never reach the AI', () => {
  const m = createMasker(INDEX);
  const masked = m.mask('9876543210 a.b@example.com 2345 6789 0123 abcde1234f courier 123456789012345');
  assert.doesNotMatch(masked, /98765|example|6789|abcde|12345/i);
  assert.match(masked, /\[phone\] \[email\] \[aadhaar\] \[pan\] courier \[Number 1\]/);
  assert.equal(m.unmask(m.mask('total ₹12,34,567')), 'total ₹12,34,567');
});

test('names in a streamed answer are restored even when a stand-in is split', () => {
  const m = createMasker(INDEX);
  m.mask('Sunrise Pharma');
  const out = [];
  const s = createStreamUnmasker(m, (t) => out.push(t));
  for (const piece of ['For [Cli', 'ent 1', '], 4 camps', ' [see', ' note]', ' end [Cl']) s.push(piece);
  s.flush();
  assert.equal(out.join(''), 'For Sunrise Pharma, 4 camps [see note] end [Cl');
});

test('simple questions skip planning; comparisons, several parts and follow-ups use it', () => {
  const gate = (question, hasHistory = false) => needsPlanning({ question, hasHistory, plan: planZenSkills(question) });
  for (const q of [
    'How many devices are under repair?',
    'Which camps are unassigned this month?',
    'Give me today’s operations summary',
    'What’s waiting for me?',
    'How many camps were cancelled last month?',
    'What is the payout status of camp C-1001?',
    'How do I compare two camps?',
    // Camp insights compares two periods by itself
    'Compare camps this month and last month',
    'hello',
    'What is outstanding across payouts, client invoices and vendor bills?',
  ]) assert.equal(gate(q), false, q);
  for (const q of [
    'Compare camps in Pune and Nagpur this month',
    'How many repair requests are pending and how many devices are under repair?',
    'For Sunrise, show unassigned camps and unpaid invoices',
    'How many payouts in Pune are pending?',
    'Anything Sunrise still owes us? It is overdue',
  ]) assert.equal(gate(q), true, q);
  assert.equal(gate('Only the Pune ones', true), true);
});

test('a comparison runs one lookup per side, and the AI sees figures but no names', async () => {
  const ai = fakeAi((body) => {
    assert.match(body.contents[0].parts[0].text, /Did \[Client 1\] have more cancelled camps/);
    return plan([
      { tool: 'camp_search', client: '[Client 1]', status: 'cancelled', startDate: '2026-12-01', endDate: '2026-12-31' },
      { tool: 'camp_search', client: '[Client 1]', status: 'cancelled', startDate: '2026-11-01', endDate: '2026-11-30' },
    ]);
  });
  const a = await ask('Did Sunrise Pharma have more cancelled camps this month than last month?', ai);
  assert.equal(a.kind, 'ai');
  assert.equal(a.cards.length, 2);
  assert.match(a.liveData, /I found 4 camps for \[Client 1\][\s\S]*I found 2 camps for \[Client 1\]/);
  assert.equal(a.meta.planned, 1);
  assert.doesNotMatch(ai.sent.join() + a.liveData + JSON.stringify(a.messages), PRIVATE_RE);
});

test('every lookup’s result for the AI is free of names and phone numbers', async () => {
  const month = { startDate: '2026-11-01', endDate: '2026-12-31' };
  const steps = {
    camp_record: { ref: 'C-1001' }, finance_record: { ref: 'INV-101' }, asset_record: { ref: 'SN-0001' },
    client_summary: { client: 'Sunrise Pharma', ...month }, client_programmes: { client: 'Meridian' }, client_contact: { client: 'Meridian' },
    stock_search: { product: 'lancets' }, finance_search: { sections: ['vendor_bills'] },
  };
  for (const tool of Object.keys(ZEN_TOOLS)) {
    const ai = fakeAi(plan([{ tool, ...(steps[tool] || {}) }], { cannotAnswer: 'x' }));
    const a = await ask('Compare everything', ai);
    assert.match(a.meta.skillStatus, /^ok$/, tool);
    assert.doesNotMatch(a.liveData, PRIVATE_RE, tool);
  }
});

test('one exact lookup is shown directly, without a second AI request', async () => {
  const ai = fakeAi(plan([{ tool: 'finance_search', client: '[Client 1]', sections: ['vendor_bills'], status: 'unpaid' }]));
  const a = await ask('How much do we owe Quick Couriers?', ai);
  assert.equal(a.kind, 'data');
  assert.match(a.text, /Quick Couriers[\s\S]*₹4,000/);
  assert.equal(ai.sent.length, 1);
});

test('follow-ups are planned with the earlier turns, also masked', async () => {
  const ai = fakeAi((body) => {
    const text = body.contents[0].parts[0].text;
    assert.match(text, /User: How many camps for \[Client 1\] this month\?\nZen: I found 8 camps for “\[Client 1\]”[\s\S]*User: Only the Pune ones/);
    return plan([{ tool: 'camp_search', client: '[Client 1]', place: 'Pune', startDate: '2026-12-01', endDate: '2026-12-31' }]);
  });
  const a = await ask('Only the Pune ones', ai, {
    before: [
      { role: 'user', content: 'How many camps for Sunrise Pharma this month?' },
      { role: 'assistant', content: 'I found 8 camps for “Sunrise Pharma”, 01-12-2026 to 31-12-2026.' },
    ],
  });
  // Mid-conversation the answer is worded, with the exact result kept in case the AI is busy
  assert.equal(a.kind, 'ai');
  assert.match(a.plain.text, /^I found 5 camps for Sunrise Pharma Limited in Pune/);
});

test('a wrong option is reported back so the AI can correct it, never silently dropped', async () => {
  const ai = fakeAi(
    plan([{ tool: 'camp_search', status: 'vanished' }]),
    (body) => {
      assert.match(body.contents[0].parts[0].text, /Unknown camp status "vanished"/);
      return plan([{ tool: 'camp_search', status: 'unassigned' }]);
    },
  );
  const a = await ask('Compare the camps', ai);
  assert.equal(a.meta.planned, 2);
  assert.match(a.liveData, /I found 3 camps \(Unassigned\)/);
});

test('planning is limited in rounds and lookups, and repeats are skipped', async () => {
  const endless = (i) => plan([{ tool: 'camp_search', place: `City${i}` }, { tool: 'camp_counts' }], { lookAgain: true });
  const many = fakeAi(...Array.from({ length: 9 }, (_, i) => endless(i)));
  const a = await ask('Compare the camps', many);
  assert.equal(many.sent.length, ZEN_MAX_PLAN_ROUNDS);
  assert.equal((a.liveData.match(/camp_counts/g) || []).length, 1);
  const wide = fakeAi(plan(Array.from({ length: 15 }, (_, i) => ({ tool: 'camp_search', place: `Town${i}` }))));
  const b = await ask('Compare the camps', wide);
  assert.equal(b.meta.skill.split('+').length, ZEN_MAX_PLAN_STEPS);
});

test('lookups follow the user’s own permissions, whatever the AI asks for', async () => {
  const limited = { who: { _id: user._id }, permissions: new Set(['assets:read']) };
  const ai = fakeAi((body) => {
    const system = body.systemInstruction.parts[0].text;
    assert.match(system, /asset_counts/);
    assert.doesNotMatch(system, /- finance_|- camp_|- client_/);
    return plan([{ tool: 'finance_totals' }, { tool: 'asset_counts' }]);
  });
  const a = await ask('Compare devices and payouts', ai, limited);
  assert.equal(a.meta.skill, 'asset_counts');
  assert.doesNotMatch(a.liveData, /₹/);
});

test('if planning fails, Zen answers the way it did before', async () => {
  const ai = fakeAi(new Error('network down'));
  const a = await ask('How many camps were cancelled this month versus last month?', ai);
  assert.equal(a.kind, 'ai');
  assert.match(a.liveData, /Camp Pipeline for this user/);
  assert.equal(a.meta.planned, undefined);
});

test('questions no lookup covers are passed on as such', async () => {
  const ai = fakeAi(plan([], { cannotAnswer: 'Ranking clients by cancellations.' }));
  const a = await ask('Which client had the most cancellations this year?', ai);
  assert.equal(a.kind, 'ai');
  assert.match(a.liveData, /could not answer: Ranking clients/);
});

test('planning can be switched off, and the planner is told today’s date in India', async () => {
  env.zenPlannerEnabled = false;
  const ai = fakeAi();
  await ask('Compare camps this month and last month', ai);
  assert.equal(ai.sent.length, 0);
  assert.match(plannerSystem(['camp_search'], new Date('2026-12-18T20:00:00.000Z')), /Today is 2026-12-19 \(Saturday\)/);
});

test('both dates are asked for, and a half-given period is an error, not a guess', async () => {
  const ai = fakeAi(
    plan([{ tool: 'camp_search', status: 'cancelled', endDate: '2026-11-30' }]),
    (body) => {
      assert.match(body.contents[0].parts[0].text, /Give both startDate and endDate/);
      return plan([{ tool: 'camp_search', status: 'cancelled', startDate: '2026-11-01', endDate: '2026-11-30' }]);
    },
  );
  const a = await ask('Compare the cancelled camps', ai);
  assert.match(a.liveData, /I found 5 camps/);
  const { items } = JSON.parse(ai.sent[0]).generationConfig.responseSchema.properties.steps;
  const order = items.propertyOrdering;
  assert.deepEqual([...order].sort(), Object.keys(items.properties).sort());
  assert.equal(order.indexOf('endDate'), order.indexOf('startDate') + 1);
});

test('a busy AI service is tried once more before falling back', async () => {
  const ok = fakeAi(plan([{ tool: 'camp_search', status: 'cancelled' }]));
  let calls = 0;
  const fetchImpl = async (...args) => {
    calls += 1;
    return calls === 1 ? new Response('{"error":{"message":"busy"}}', { status: 503 }) : ok.fetchImpl(...args);
  };
  const a = await ask('Compare the cancelled camps', { fetchImpl });
  assert.equal(calls, 2);
  assert.equal(a.meta.planned, 1);
});

test('a known client’s name, two cities, or an empty keyword result brings planning in', async () => {
  for (const q of ['Anything Meridian still owes us?', 'How many camps in Pune and Nagpur this month?', 'Do we still need HCWs for any Nagpur camps?']) {
    const ai = fakeAi(plan([{ tool: 'camp_search', place: 'Nagpur', status: 'unassigned' }]));
    const a = await ask(q, ai);
    assert.equal(a.meta.planned, 1, q);
  }
});
