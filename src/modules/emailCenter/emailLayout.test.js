import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { buildCampStakeholderEmail } from '../campOps/campOps.notificationEmail.js';
import { DEFAULT_EMAIL_TEMPLATES } from './emailCenter.defaults.js';
import { buttonHtml, detailsHtml, emailHtml, escapeHtml, withLetterhead } from './emailLayout.js';
import { withSamples } from './emailSamples.js';

const LETTERHEAD = emailHtml({ title: '', body: '' }).split('<h1')[0].replace('>TYLO ONE</td>', '></td>');
const letterheadOf = (html) => html.split('<h1')[0].replace(/(color:#51647A;">)[^<]+(<\/td>)/, '$1$2');

test('every template has the same letterhead, a label, a line under the title and a greeting', () => {
  for (const { code, html } of DEFAULT_EMAIL_TEMPLATES) {
    assert.equal(letterheadOf(html), LETTERHEAD, code);
    assert.doesNotMatch(html, />TYLO ONE<\/td>/, `${code} needs a moduleName`);
    assert.match(html, /<\/h1><p /, `${code} needs a line under its title`);
    assert.match(html, />Hello/, `${code} needs a greeting`);
    assert.equal(html.match(/<h1 /g).length, 1, code);
    assert.doesNotMatch(html, /undefined|\[object/, code);
  }
});

test('an email made without the design gets it, and a finished one is left alone', () => {
  const bare = withLetterhead({ html: '<html><body class="x"><p>Hi</p></body></html>', subject: 'A <b>' });
  assert.equal(letterheadOf(bare), LETTERHEAD);
  assert.match(bare, /A &lt;b&gt;/);
  assert.match(bare, /<p>Hi<\/p>/);
  assert.equal(bare.match(/<body/g).length, 1);
  assert.match(withLetterhead({ text: 'One\nline\n\n<Two>' }), /One<br>line<\/p><p [^>]*>&lt;Two&gt;/);
  assert.equal(withLetterhead({ html: bare }), bare);
});

test('nothing sends email except the two senders that add the letterhead', async () => {
  const root = new URL('../../', import.meta.url);
  const files = (await readdir(root, { recursive: true })).map((f) => f.replaceAll('\\', '/')).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'));
  const senders = [];
  for (const file of files) {
    const code = await readFile(new URL(file, root), 'utf8');
    if (!/sendMail\(|createTransport\(|from 'nodemailer'/.test(code)) continue;
    senders.push(file);
    assert.match(code, /html: designed,/, `${file} must send withLetterhead()`);
  }
  assert.deepEqual(senders.sort(), ['modules/campOps/communications/services/emailClient.js', 'modules/emailCenter/emailCenter.service.js']);
});

test('camp alerts to coordinators have the design, and keep typed text safe', () => {
  const { html } = buildCampStakeholderEmail({ title: 'Camp <x>', body: 'A\n\n<img src=x>', camp: { campId: '26-12-0001', campDate: '2026-12-26' }, recipientName: 'Asha' });
  assert.equal(letterheadOf(html), LETTERHEAD);
  assert.match(html, /26-12-2026/);
  assert.doesNotMatch(html, /<img src=x>|<x>/);
});

test('only problem emails have an amber line', () => {
  const amber = DEFAULT_EMAIL_TEMPLATES.filter(({ html }) => /<\/h1><p [^>]*#9A4A00/.test(html)).map((t) => t.code);
  assert.deepEqual(amber, ['critical-action']);
});

test('previews of emails with their own title or report show a real one', () => {
  for (const template of DEFAULT_EMAIL_TEMPLATES) {
    const { samples } = withSamples(template);
    for (const name of ['title', 'digestHtml']) {
      if (template.placeholders.includes(name)) assert.ok(samples[name], `${template.code} ${name}`);
    }
  }
  const unassigned = withSamples(DEFAULT_EMAIL_TEMPLATES.find((t) => t.code === 'camp-monitoring-unassigned'));
  assert.equal(unassigned.samples.title, '1 camp has no assigned user');
  assert.equal(unassigned.samples.periodLabel, 'Saturday, 26-12-2026');
});

test('every email keeps to the shared font, four text sizes and the shared colours', () => {
  const colours = ['#0B2239', '#51647A', '#D5DDE5', '#1B2FA6', '#D9730D', '#9A4A00', '#147370', '#EEF1F4', '#F6F8FA', '#FFFFFF'];
  for (const template of DEFAULT_EMAIL_TEMPLATES) {
    const { samples } = withSamples(template);
    const html = [template.html, samples.digestHtml, samples.actionButtonHtml].join('');
    const used = (pattern) => [...new Set([...html.matchAll(pattern)].map((m) => m[1]))];
    assert.deepEqual(used(/font-size:(\d+px)/g).filter((size) => !['24px', '18px', '15px', '13px'].includes(size)), [], template.code);
    assert.deepEqual(used(/(#[0-9A-Fa-f]{6})/g).filter((colour) => !colours.includes(colour)), [], template.code);
    assert.equal(used(/font-family:([^;]+)/g).length, 1, template.code);
  }
});

test('the footer can be replaced, and typed text can be made safe', () => {
  const html = emailHtml({ title: 'T', body: detailsHtml([['From', escapeHtml('<img src=x>"')]]), footer: 'No reply' });
  assert.match(html, /No reply/);
  assert.doesNotMatch(html, /updates@tylocare|<img src=x>/);
});

test('a button keeps its space in Outlook, which ignores padding on links', () => {
  const html = buttonHtml('View full report', 'https://example.com');
  assert.match(html, /<td [^>]*bgcolor="#1B2FA6"[^>]*mso-padding-alt:13px 28px;/);
  assert.match(html, /<a href="https:\/\/example\.com"[^>]*;padding:13px 28px;mso-padding-alt:0;/);
});
