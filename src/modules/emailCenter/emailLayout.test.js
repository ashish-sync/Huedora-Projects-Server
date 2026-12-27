import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_EMAIL_TEMPLATES } from './emailCenter.defaults.js';
import { detailsHtml, emailHtml, escapeHtml } from './emailLayout.js';

test('every template uses the shared design', () => {
  for (const { code, html } of DEFAULT_EMAIL_TEMPLATES) {
    assert.match(html, /cid:tylo-logo/, code);
    assert.match(html, /bgcolor="#0B2A47"/, code);
    assert.equal(html.match(/<h1 /g).length, 1, code);
    assert.doesNotMatch(html, /undefined|\[object/, code);
  }
});

test('only problem emails carry the amber line', () => {
  const amber = DEFAULT_EMAIL_TEMPLATES.filter(({ html }) => html.includes('border-bottom:5px solid #D9730D')).map((t) => t.code);
  assert.deepEqual(amber, ['critical-action']);
});

test('the footer can be replaced, and typed text can be made safe', () => {
  const html = emailHtml({ title: 'T', body: detailsHtml([['From', escapeHtml('<img src=x>"')]]), footer: 'No reply' });
  assert.match(html, /No reply/);
  assert.doesNotMatch(html, /updates@tylocare|<img src=x>/);
});
