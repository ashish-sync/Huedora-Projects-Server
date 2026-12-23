/** Template refresh, retention clean-up, reply buttons and received files. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { bothBackends, freshWorld, inboundText, metaPayload, stopBackends, userActor } from './testing/harness.js';
import { deleteExpiredText, refreshTemplatesSoon, runUpkeep } from './engine/upkeep.js';
import { sendMessage } from './engine/messagingEngine.js';
import { buildProviderPayload, checkChoices } from './engine/policy.js';
import { createMetaCloudClient } from './provider/metaCloudClient.js';
import { getMessageMedia, listConversations } from './whatsapp.service.js';
import { presentMessage } from './messages.service.js';
import { saveKnownAs } from './conversations.service.js';
import { persistWebhookEvent, processWebhookEventById } from './webhook/webhook.service.js';
import { findMany, insertIfAbsent } from './whatsapp.atomic.js';

after(stopBackends);
const DAY = 86_400_000;

async function receive(message) {
  const payload = metaPayload({ messages: [message] });
  const { id } = await persistWebhookEvent(Buffer.from(JSON.stringify(payload)), payload);
  await processWebhookEventById(id);
}
const all = async (name) => (await findMany(name, {}, { limit: 50 })).data;

test('text is deleted after the retention period; who, when and status stay', (t) => bothBackends(t, 'retention', async (backend) => {
  await freshWorld(backend);
  await receive(inboundText({ id: 'wamid.R1', text: 'My private words' }));
  const [{ waContactId }] = await all('whatsapp_messages');
  await sendMessage({ to: { waContactId }, type: 'text', text: 'Our answer', idempotencyKey: 'r1', actor: userActor() });
  await insertIfAbsent('whatsapp_messages', { _id: 'wam_t', direction: 'outbound', type: 'template', status: 'read', template: { name: 'x', params: ['Rao'] }, renderedBody: 'Dr. Rao' });

  assert.equal(await deleteExpiredText(Date.now() + 179 * DAY), 0);
  assert.equal(await deleteExpiredText(Date.now() + 181 * DAY), 3);
  assert.equal(await deleteExpiredText(Date.now() + 182 * DAY), 0, 'done once');
  const messages = await all('whatsapp_messages');
  assert.doesNotMatch(JSON.stringify(messages), /private words|Our answer|Rao/);
  assert.ok(messages.every((m) => m.status && presentMessage(m).textDeleted));
  assert.doesNotMatch(JSON.stringify([await all('whatsapp_webhook_events'), await all('whatsapp_conversations')]), /private words|Our answer/);
}));

test('templates are read again from Meta on a schedule and as soon as Meta reports a change', async () => {
  const { provider } = await freshWorld('file');
  let reads = 0;
  const list = provider.listTemplates;
  provider.listTemplates = (...args) => { reads += 1; return list(...args); };
  Object.assign(process.env, { WHATSAPP_PROVIDER: 'meta', WHATSAPP_ACCESS_TOKEN: 'T' });
  try {
    refreshTemplatesSoon();
    const now = Date.now();
    await runUpkeep(now);
    await runUpkeep(now + 60_000);
    assert.equal(reads, 1);
    const payload = metaPayload();
    payload.entry[0].changes[0] = { field: 'template_category_update', value: { message_template_name: 'x', new_category: 'MARKETING' } };
    const { id } = await persistWebhookEvent(Buffer.from(JSON.stringify(payload)), payload);
    await processWebhookEventById(id);
    await runUpkeep(now + 120_000);
    assert.equal(reads, 2);
    await runUpkeep(now + 7 * 3_600_000);
    assert.equal(reads, 3);
  } finally {
    Object.assign(process.env, { WHATSAPP_PROVIDER: 'mock', WHATSAPP_ACCESS_TOKEN: '' });
  }
});

test('reply buttons and lists keep to WhatsApp limits', () => {
  const buttons = (n, title = 'Go') => ({ buttons: Array.from({ length: n }, (_, i) => ({ id: `b${i}`, title })) });
  assert.deepEqual(buildProviderPayload({ toPhone: '91', type: 'text', text: 'Hi', choices: checkChoices(buttons(1), 'Hi') }).interactive, {
    type: 'button', body: { text: 'Hi' }, action: { buttons: [{ type: 'reply', reply: { id: 'b0', title: 'Go' } }] },
  });
  assert.equal(checkChoices(undefined, 'Hi'), null);
  const rows = (n, over) => ({ list: { label: 'Pick', sections: [{ title: 'All', rows: Array.from({ length: n }, (_, i) => ({ id: `r${i}`, title: 'Row', ...over })) }] } });
  checkChoices(rows(10), 'Hi');
  for (const [choices, text] of [[buttons(4), 'Hi'], [buttons(0), 'Hi'], [buttons(1, 'x'.repeat(21)), 'Hi'], [buttons(1), 'x'.repeat(1025)],
    [rows(11), 'Hi'], [rows(1, { title: 'x'.repeat(25) }), 'Hi'], [rows(1, { description: 'x'.repeat(73) }), 'Hi'], [rows(2, { id: 'same' }), 'Hi']]) {
    assert.throws(() => checkChoices(choices, text), /WhatsApp limits/);
  }
});

test('received files are fetched only from Meta, and only safe types open in the browser', async () => {
  const { provider } = await freshWorld('file');
  await receive({ ...inboundText({ id: 'wamid.P1' }), type: 'image', image: { id: 'm1', mime_type: 'image/jpeg' } });
  const [message] = await all('whatsapp_messages');
  provider.downloadMedia = async (id) => ({ data: Buffer.from(id), mimeType: 'image/jpeg' });
  assert.deepEqual(await getMessageMedia(message._id, userActor()), { data: Buffer.from('m1'), mimeType: 'image/jpeg', viewable: true });
  provider.downloadMedia = async () => ({ data: Buffer.from('x'), mimeType: 'text/html' });
  assert.equal((await getMessageMedia(message._id, userActor())).mimeType, 'application/octet-stream');
  provider.downloadMedia = async () => { throw new Error('gone'); };
  await assert.rejects(getMessageMedia(message._id, userActor()), /send it again/);

  const seen = [];
  const client = (url, size = 3) => createMetaCloudClient({
    accessToken: 'T', phoneNumberId: 'PN', graphBaseUrl: 'https://graph.example',
    fetch: async (u) => { seen.push(u); return { ok: true, status: 200, json: async () => ({ url, mime_type: 'image/png', file_size: size }), arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }; },
  });
  assert.equal((await client('https://lookaside.fbsbx.com/x').downloadMedia('m1')).data.length, 3);
  seen.length = 0;
  for (const url of ['https://evil.example/x', 'http://lookaside.fbsbx.com/x', 'https://fbsbx.com.evil.example/x']) await assert.rejects(client(url).downloadMedia('m1'));
  await assert.rejects(client('https://lookaside.fbsbx.com/x', 50 * 1024 * 1024).downloadMedia('m1'), /too large/);
  assert.ok(seen.every((u) => u.startsWith('https://graph.example/')), 'our key never goes anywhere else');
});

test('the waiting filter shows only people who need an answer', (t) => bothBackends(t, 'filter', async (backend) => {
  await freshWorld(backend);
  await receive(inboundText({ id: 'wamid.F1', text: 'ok' }));
  await receive(inboundText({ id: 'wamid.F2', from: '919000000441', text: 'Where is the nurse?' }));
  await insertIfAbsent('whatsapp_conversations', { _id: 'wcv_empty', waContactId: 'none', lastMessageAt: null });
  assert.equal((await listConversations({}, {})).total, 2, 'only people with messages');
  const { data } = await listConversations({ waitingOnly: true }, {});
  await saveKnownAs(data[0].id, { name: 'Meera Nair', role: 'Client, Demo Pharma' });
  for (const q of ['meera', 'demo pharma', '9000000441']) assert.equal((await listConversations({ q }, {})).total, 1, q);
  assert.equal((await listConversations({ q: 'nobody' }, {})).total, 0);
  assert.deepEqual(data.map((c) => [c.lastMessagePreview, Boolean(c.waitingSince)]), [['Where is the nurse?', true]]);
}));
