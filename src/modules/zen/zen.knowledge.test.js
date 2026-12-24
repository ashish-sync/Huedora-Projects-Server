import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { ZEN_GUIDES, findGuides } from './zen.knowledge.js';
import { ZEN_MODULE_GUIDANCE, buildZenSystemPrompt } from './zen.prompt.js';
import { guideFallback } from './zen.routes.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** The client folder next to this one, on a developer's computer (not in CI). */
const CLIENT_ZEN_TYPES = path.resolve(here, '../../../../Tylo One - Client/src/features/zen/types/zenTypes.js');

test('every module Zen describes has at least one guide, and every guide names a real module', () => {
  const modules = new Set(Object.keys(ZEN_MODULE_GUIDANCE));
  const guided = new Set(ZEN_GUIDES.map((g) => g.module));
  // Screens that need no how-to beyond their one-line description
  const descriptionOnly = new Set(['Logistics One']);
  for (const name of modules) {
    if (!descriptionOnly.has(name)) assert.ok(guided.has(name), `${name} has no guide in zen.knowledge.js`);
  }
  for (const g of ZEN_GUIDES) {
    assert.ok(modules.has(g.module) || g.module === 'Workspace', `${g.id}: unknown module ${g.module}`);
  }
});

test('guides are short, unique and free of personal data', () => {
  const ids = new Set();
  for (const g of ZEN_GUIDES) {
    assert.ok(!ids.has(g.id), `duplicate guide ${g.id}`);
    ids.add(g.id);
    assert.ok(g.title && g.words && g.text, `${g.id} is incomplete`);
    assert.ok(g.text.length <= 760, `${g.id} is ${g.text.length} characters; keep guides short`);
    assert.doesNotMatch(g.text, /\b[6-9]\d{9}\b|@[a-z0-9.-]+\.[a-z]{2,}|\b[A-Z]{5}\d{4}[A-Z]\b/i, `${g.id} contains contact or PAN details`);
    assert.doesNotMatch(g.text, /\*\*|`|#/, `${g.id} uses Markdown; Zen shows plain text`);
  }
});

test('every screen in the app has a Zen description (checked when the client folder is alongside)', (t) => {
  if (!fs.existsSync(CLIENT_ZEN_TYPES)) {
    t.skip('client folder not found next to the server folder');
    return;
  }
  const source = fs.readFileSync(CLIENT_ZEN_TYPES, 'utf8');
  const names = [...source.matchAll(/\['\/[^']*',\s*'([^']+)'\]/g)].map((m) => m[1]);
  assert.ok(names.length > 10, 'could not read the client route map');
  const missing = [...new Set(names)].filter((name) => !ZEN_MODULE_GUIDANCE[name]);
  assert.deepEqual(missing, [], `Add these to ZEN_MODULE_GUIDANCE in zen.prompt.js and a guide in zen.knowledge.js: ${missing.join(', ')}`);
});

test('findGuides picks the right how-to for common questions, quickly', () => {
  const cases = [
    ['How do I approve a camp?', 'camp-approve'],
    ['how to assign hcw', 'camp-assign'],
    ['why can’t I mark complete', 'camp-execute'],
    ['How do I record a goods receipt?', 'movement-stock'],
    ['how do I pay a vendor bill', 'finance-payout-queue'],
    ['Where can I see payment history for a PAN?', 'finance-payee-ledger'],
    ['How do I give someone access to Finance One?', 'access-control'],
    ['How do I send camp reports to a client every week?', 'email-centre'],
    ['how do i create an invoice', 'finance-billing'],
    ['what is sab theek', 'sab-theek'],
    ['how do breaks work', 'break-monitoring'],
    ['How do I add a new HCW?', 'master-contacts'],
    ['I forgot my password', 'sign-in-help'],
    ['How do I bring back a deleted camp?', 'camp-export-recovery'],
  ];
  const started = performance.now();
  for (const [question, id] of cases) {
    assert.equal(findGuides(question, { module: 'Home' })[0]?.id, id, question);
  }
  assert.ok(performance.now() - started < 100, 'guide search should take well under a millisecond per question');
  assert.deepEqual(findGuides('hi'), []);
  assert.deepEqual(findGuides(''), []);
  assert.ok(findGuides('How do I approve a camp?', { limit: 3 }).length <= 3);
});

test('the prompt carries the guides for the question and only one line for other modules', () => {
  const prompt = buildZenSystemPrompt({ module: 'Camp One', question: 'How do I assign an HCW?' });
  assert.match(prompt, /Guides \(how TYLO ONE works/);
  assert.match(prompt, /Assign a Health Care Worker \(HCW\)/);
  assert.ok(prompt.includes(ZEN_MODULE_GUIDANCE['Camp One']), 'the current module keeps its full description');
  assert.ok(!prompt.includes(ZEN_MODULE_GUIDANCE['Finance One']), 'other modules get one line only');
  assert.ok(prompt.includes('- Finance One: Finance One has a Payout Queue'));

  const plain = buildZenSystemPrompt({ module: 'Home', question: 'hi' });
  assert.doesNotMatch(plain, /Guides \(how TYLO ONE works/);

  const withData = buildZenSystemPrompt({ module: 'Home', question: 'How do I pay a vendor bill?', liveData: '2 bills' });
  assert.equal((withData.match(/^[^\n]+ \((?:Finance One|Camp One)\):$/gm) || []).length, 1, 'a data answer gets one guide at most');
});

test('when the AI is busy, a how-to question is answered from the best guide', () => {
  const text = guideFallback('How do I pay a vendor bill?', 'Finance One');
  assert.match(text, /^Zen’s AI is busy right now/);
  assert.match(text, /Payout Queue/);
  assert.equal(guideFallback('thanks', 'Home'), null);
});

test('"what do I do" and "why can’t I" questions are treated as how-to, not data', async () => {
  const { isHowTo } = await import('./skills/askShared.js');
  assert.ok(isHowTo('A camp says the PIN is missing in master. What do I do?'));
  assert.ok(isHowTo('Why can’t I mark a camp complete?'));
  assert.ok(!isHowTo('How many camps were cancelled last month?'));
  assert.ok(!isHowTo('Which client invoices are overdue?'));
});
