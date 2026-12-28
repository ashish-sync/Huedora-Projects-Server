/** Following a conversation: what counts as a follow-up, worded answers, questions back, and the prompt. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { env } from '../../config/env.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { NOW, seedZenEval } from '../../../scripts/zen-eval/seed.js';
import { prepareZenAnswer } from './zen.answer.js';
import { clearNameIndex } from './zen.mask.js';
import { needsPlanning } from './zen.planner.js';
import { buildZenSystemPrompt } from './zen.prompt.js';
import { ZEN_OLDER_TURN_CHARS, questionBefore, recentMessages } from './zen.service.js';
import { isFollowUp, isHowTo, wantsWords, withoutGreeting } from './skills/askShared.js';
import { planZenSkills } from './skills/index.js';

const PRIVATE_RE = /Sunrise|Meridian|Quick Couriers|Asha|Patil|98765/i;
const saved = { geminiApiKey: env.geminiApiKey, openaiApiKey: env.openaiApiKey, zenProvider: env.zenProvider, zenAiEnabled: env.zenAiEnabled, zenPlannerEnabled: env.zenPlannerEnabled };
let dir = '';
let user;
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-context-'));
  configurePersistence({ backend: 'file', dataDirectory: dir });
  await hydratePersistence();
  user = await seedZenEval();
  clearNameIndex();
});
test.beforeEach(() => Object.assign(env, { geminiApiKey: 'test-key', openaiApiKey: '', zenProvider: 'gemini', zenAiEnabled: true, zenPlannerEnabled: true }));
test.after(() => {
  Object.assign(env, saved);
  clearNameIndex();
  clearPersistenceCache();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const u = (content) => ({ role: 'user', content });
const z = (content) => ({ role: 'assistant', content });
function fakeAi(plan) {
  const sent = [];
  return {
    sent,
    fetchImpl: async (_url, init) => {
      sent.push(JSON.parse(init.body).contents[0].parts[0].text);
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }] }), { status: 200 });
    },
  };
}
const ask = (messages, ai) => prepareZenAnswer({ messages, user, permissions: new Set(['*']), now: NOW, fetchImpl: ai.fetchImpl });
const DEC = { startDate: '2026-12-01', endDate: '2026-12-31' };

test('short and pointing messages are follow-ups; full questions and chat are not', () => {
  for (const q of ['Only Pune', 'cancelled ones?', 'Why?', 'ok, and Nagpur?', 'show me those', 'yes please', 'No, I meant Meridian']) assert.equal(isFollowUp(q), true, q);
  for (const q of ['Thanks a lot', 'ok', 'hello Zen', 'Which camps are unassigned tomorrow?', 'camps that are unassigned']) assert.equal(isFollowUp(q), false, q);
  assert.equal(withoutGreeting('Hi, how many camps today?'), 'how many camps today?');
});

test('"And how do I…?" is still a how-to, and a person is never used as a client in camp lookups', async () => {
  assert.equal(isHowTo('And how do I bring it back?'), true);
  const ai = fakeAi({ steps: [{ tool: 'camp_search', client: '[Person 1]', ...DEC }], cannotAnswer: 'Camps for one HCW.' });
  const a = await ask([u('How many camps did Asha Patil complete last month?')], ai);
  assert.match(ai.sent[1], /is a person, not a client/);
  assert.equal(a.cards.length, 0);
  assert.match(a.liveData, /could not answer: Camps for one HCW/);
});

test('a short follow-up is planned; one with its own lookup, or plain chat, is not', () => {
  const gate = (question) => needsPlanning({ question, hasHistory: true, plan: planZenSkills(question) });
  for (const q of ['in Pune?', 'cancelled?', 'Why?', 'kal kitne camps hai']) assert.equal(gate(q), true, q);
  for (const q of ['thanks a lot', 'ok great', 'Which camps are unassigned this month?']) assert.equal(gate(q), false, q);
});

test('Hinglish "how to" is a how-to; yes/no and why questions want words', () => {
  assert.equal(isHowTo('camp assign kaise kare?'), true);
  assert.equal(isHowTo('aaj kaise chal raha hai'), false);
  for (const q of ['Are there any unassigned camps?', 'Why are camps pending?', 'aaj kitne camps hai']) assert.equal(wantsWords(q), true, q);
  for (const q of ['Which camps are unassigned?', 'How many camps this month?', 'How do I add a camp?']) assert.equal(wantsWords(q), false, q);
});

test('dates after a follow-up are planned from the whole conversation, not joined to the last words', async () => {
  const ai = fakeAi({ meaning: 'How many camps did [Client 1] have in Pune last month?', steps: [{ tool: 'camp_search', client: '[Client 1]', place: 'Pune', startDate: '2026-11-01', endDate: '2026-11-30' }] });
  const a = await ask([u('How many camps for Sunrise Pharma this month?'), z('8 camps.'), u('Only the Pune ones'), z('5 camps.'), u('And last month?')], ai);
  assert.match(ai.sent[0], /for \[Client 1\] this month\?[\s\S]*User: And last month\?$/m);
  assert.match(a.plain.text, /Sunrise Pharma Limited in Pune/);
});

test('a yes/no question gets a worded answer from the same lookup, without names, and keeps the plain one ready', async () => {
  const ai = fakeAi({ meaning: 'Does [Client 1] have unpaid invoices?', steps: [{ tool: 'finance_search', client: '[Client 1]', sections: ['client_invoices'], status: 'unpaid' }] });
  const a = await ask([u('Anything Meridian still owes us?')], ai);
  assert.equal(a.kind, 'ai');
  assert.match(a.liveData, /means[^\n]*Does \[Client 1\] have unpaid invoices[\s\S]*30,000/);
  assert.doesNotMatch(a.liveData + JSON.stringify(a.messages) + ai.sent.join(), PRIVATE_RE);
  assert.match(a.plain.text, /Meridian/);
  assert.ok(a.plain.card && a.cards.length === 1);
});

test('a yes/no question matched by keywords is worded too, with one AI request fewer', async () => {
  const ai = fakeAi({ steps: [] });
  const a = await ask([u('Is anything still due from Meridian?')], ai);
  assert.equal(a.kind, 'ai');
  assert.equal(ai.sent.length, 0);
  assert.match(a.liveData, /\[Client 1\][\s\S]*30,000/);
  assert.doesNotMatch(a.liveData + JSON.stringify(a.messages), PRIVATE_RE);
  assert.match(a.plain.text, /30,000/);
});

test('contacts are always shown directly, however the question is worded', async () => {
  const ai = fakeAi({ steps: [{ tool: 'client_contact', client: '[Client 1]' }] });
  const a = await ask([u('Is there someone at Meridian I can call about it?')], ai);
  assert.equal(a.kind, 'data');
});

test('Zen asks back when it cannot tell, with real names restored; lookups win over a question', async () => {
  const history = [u('Compare Sunrise Pharma and Meridian'), z('Both are active.')];
  const a = await ask([...history, u('how many for that one?')], fakeAi({ steps: [], clarify: 'Do you mean [Client 1] or [Client 2]?' }));
  assert.equal(a.kind, 'data');
  assert.equal(a.text, 'Do you mean Sunrise Pharma or Meridian?');
  const b = await ask([...history, u('how many for that one?')], fakeAi({ steps: [{ tool: 'camp_search', client: '[Client 1]', ...DEC }], clarify: 'Which?' }));
  assert.match(b.plain.text, /camps for Sunrise/);
});

test('older turns are shortened without splitting a stand-in; the last exchange stays whole', () => {
  const long = `${'x'.repeat(ZEN_OLDER_TURN_CHARS - 4)}[Client 1] ${'y'.repeat(200)}`;
  const out = recentMessages([u(long), z(long), u(long), z(long), u('And Pune?')]).map((m) => m.content);
  assert.match(out[0], /x…$/);
  assert.equal(out[2], long);
  assert.equal(out[3], long);
});

test('a how-to follow-up finds its own guide as well as the one before it', () => {
  const chat = [u('How do I approve a camp request?'), z('…'), u('And how do I bring it back if I delete it?')];
  assert.equal(questionBefore(chat), 'How do I approve a camp request?');
  assert.equal(questionBefore([u('How many devices?'), z('…'), u('How do I pay a vendor bill?')]), '');
  assert.match(buildZenSystemPrompt({ question: chat[2].content, earlier: chat[0].content }), /Camp Recovery/);
});

test('dates and sides the user never mentioned are dropped from the plan', async () => {
  const year = { startDate: '2026-04-01', endDate: '2027-03-31' };
  const owed = await ask([u('Is anything owed by clients and to vendors?')], fakeAi({ steps: [{ tool: 'finance_search', sections: ['client_invoices'], status: 'unpaid', ...year }] }));
  assert.doesNotMatch(owed.liveData, /2026|2027/);
  const both = await ask([u('How many camps did Sunrise Pharma cancel this month and how much is unpaid?')], fakeAi({ steps: [{ tool: 'camp_search', client: '[Client 1]', status: 'cancelled_by_client', ...DEC }] }));
  assert.match(both.plain?.text || both.text, /I found 4 camps/);
});

test('the prompt carries today’s date in India', () => {
  assert.match(buildZenSystemPrompt({ now: new Date('2026-12-28T20:00:00Z') }), /Today is 29-12-2026/);
});
