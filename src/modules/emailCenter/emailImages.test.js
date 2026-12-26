import assert from 'node:assert/strict';
import { it } from 'node:test';
import { DEFAULT_EMAIL_TEMPLATES, DEFAULT_EMAIL_TRIGGERS } from './emailCenter.defaults.js';
import { inlineImagesFor } from './emailImages.js';

it('attaches each picture an email uses once, and skips unknown ones', async () => {
  const files = await inlineImagesFor('<img src="cid:tylo-tent"><img src="cid:tylo-tent"><img src="cid:tylo-nope">');
  assert.deepEqual(files.map((f) => f.cid), ['tylo-tent']);
  assert.ok(files[0].content.length > 100);
  assert.deepEqual(await inlineImagesFor('<p>Plain</p>'), []);
});

it('every picture in the standard templates exists, and every rule has its template', async () => {
  for (const { html } of DEFAULT_EMAIL_TEMPLATES) {
    const used = new Set([...html.matchAll(/cid:tylo-([a-z0-9-]+)/g)].map((m) => m[1]));
    assert.equal((await inlineImagesFor(html)).length, used.size);
  }
  const codes = DEFAULT_EMAIL_TEMPLATES.map((t) => t.code);
  for (const { templateCode } of DEFAULT_EMAIL_TRIGGERS) assert.ok(!templateCode || codes.includes(templateCode), templateCode);
});
