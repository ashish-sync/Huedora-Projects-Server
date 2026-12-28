/** Search in the WhatsApp Centre inbox. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { bothBackends, freshWorld, inboundText, metaPayload, stopBackends } from './testing/harness.js';
import { listConversations } from './whatsapp.service.js';
import { persistWebhookEvent, processWebhookEventById } from './webhook/webhook.service.js';
import { insertIfAbsent } from './whatsapp.atomic.js';

after(stopBackends);

async function writeIn(from, name, body) {
  const payload = metaPayload({ messages: [{ ...inboundText({ from, id: `wamid.${from}` }), text: { body } }], contacts: [{ wa_id: from, profile: { name } }] });
  const { id } = await persistWebhookEvent(Buffer.from(JSON.stringify(payload)), payload);
  await processWebhookEventById(id);
}
const found = async (q, viewer = { revealPii: true }, more = {}) => (await listConversations({ q, ...more }, viewer)).data.map((c) => c.contact.profileName).sort();

test('inbox search', (t) => bothBackends(t, 'search', async (backend) => {
  await freshWorld(backend);
  await insertIfAbsent('contacts', { _id: 'k1', name: 'Sunita Deshmukh', organization: 'Demo Labs', contact: '90000 00001', isDeleted: false });
  await insertIfAbsent('users', { _id: 'u1', fullName: 'Vikram Rao', phone: '9000000002', isActive: true, isDeleted: false });
  await writeIn('919000000001', 'Sunny', 'Reached the clinic');
  await writeIn('919000000002', 'Vicky', 'Please call me');
  await writeIn('919811112222', 'Ravi Kumar', 'Need camp photos (urgent)');

  assert.deepEqual(await found('ravi'), ['Ravi Kumar']);
  assert.deepEqual(await found(' kumar   RAVI '), ['Ravi Kumar'], 'any order, extra spaces');
  assert.deepEqual(await found('ravi clinic'), [], 'every word must fit the same person');
  assert.deepEqual(await found('deshmukh'), ['Sunny'], 'the name saved in the Contact Directory');
  assert.deepEqual(await found('demo labs'), ['Sunny']);
  assert.deepEqual(await found('vikram'), ['Vicky'], 'a colleague by their account name');
  assert.deepEqual(await found('photos (urgent)'), ['Ravi Kumar'], 'words from the last message');
  assert.equal((await found('')).length, 3);

  for (const q of ['9811112222', '+91 98111 12222', '09811112222', '98111', '2222']) assert.deepEqual(await found(q), ['Ravi Kumar'], q);
  const masked = { revealPii: false };
  assert.deepEqual(await found('98111 12222', masked), ['Ravi Kumar']);
  assert.deepEqual(await found('98111', masked), [], 'part of a hidden number tells nothing');
  assert.deepEqual(await found('ravi', masked, { unreadOnly: true }), ['Ravi Kumar']);
}));
