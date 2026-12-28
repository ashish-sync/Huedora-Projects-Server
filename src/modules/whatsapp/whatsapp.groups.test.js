/** Inbox groups: HCW, client, internal and unknown. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { bothBackends, freshWorld, inboundText, metaPayload, stopBackends, userActor } from './testing/harness.js';
import { groupOf, sortConversations } from './conversationGroups.js';
import { changeConversationGroup, getOverview, listConversations } from './whatsapp.service.js';
import { clearWaiting } from './conversations.service.js';
import { persistWebhookEvent, processWebhookEventById } from './webhook/webhook.service.js';
import { insertIfAbsent, updateById } from './whatsapp.atomic.js';

after(stopBackends);
const viewer = { revealPii: false };
const today = new Date().toISOString().slice(0, 10);
let clock = Date.now();
const sortAll = () => { clock += 11 * 60_000; return sortConversations(clock); };

async function writeIn(from, name) {
  const payload = metaPayload({ messages: [inboundText({ from, id: `wamid.${from}` })], contacts: [{ wa_id: from, profile: { name } }] });
  const { id } = await persistWebhookEvent(Buffer.from(JSON.stringify(payload)), payload);
  await processWebhookEventById(id);
}
const namesIn = async (group) => (await listConversations({ group }, viewer)).data.map((c) => c.contact.profileName || c.contact.displayName).sort();

test('conversations are sorted by the number in Tylo One’s records', (t) => bothBackends(t, 'groups', async (backend) => {
  await freshWorld(backend);
  await insertIfAbsent('users', { _id: 'u1', phone: '9000000001', isActive: true, isDeleted: false });
  await insertIfAbsent('users', { _id: 'u2', phone: '9000000009', isActive: false, isDeleted: false });
  await insertIfAbsent('contacts', { _id: 'k1', contactCategory: 'Healthcare Worker', contact: '9000000002', providerEmployees: [{ name: 'P', mobile: '9000000003' }], isDeleted: false });
  await insertIfAbsent('contacts', { _id: 'k2', contactCategory: 'Healthcare Worker', contact: '9000000001', isDeleted: false });
  await insertIfAbsent('camp_ops_camps', {
    _id: 'c1', campDate: today, hcwContact: '90000 00004', fieldPersonPhone: '9000000005 / 9000000006', contactPersons: [{ phone: '+91 90000-00007' }], isDeleted: false,
  });
  await insertIfAbsent('camp_ops_client_masters', { _id: 'm1', spocNumber: '9000000008, 9000000004', isDeleted: false });
  for (let n = 1; n <= 9; n += 1) await writeIn(`91900000000${n}`, `P${n}`);

  assert.equal((await namesIn('unknown')).length, 9, 'nobody is missing before the first sort');
  await sortAll();
  assert.deepEqual(await namesIn('internal'), ['P1'], 'a colleague who is also an HCW is internal');
  assert.deepEqual(await namesIn('hcw'), ['P2', 'P3', 'P4'], 'an HCW who is also a client contact is an HCW');
  assert.deepEqual(await namesIn('client'), ['P5', 'P6', 'P7', 'P8']);
  assert.deepEqual(await namesIn('unknown'), ['P9'], 'someone who left is not internal');
  assert.equal((await namesIn('')).length, 9);
  assert.equal(await sortAll(), 0, 'nothing changes twice');

  // Only the people waiting are counted.
  const rows = (await listConversations({}, viewer)).data;
  const idOf = (name) => rows.find((c) => (c.contact.profileName || c.contact.displayName) === name).id;
  for (const c of rows) if (![idOf('P2'), idOf('P9')].includes(c.id)) await clearWaiting(c.id);
  assert.deepEqual((await getOverview()).counts.waitingByGroup, { hcw: 1, client: 0, internal: 0, unknown: 1 });
  assert.equal((await listConversations({ group: 'hcw', waitingOnly: true }, viewer)).total, 1);

  // A colleague's choice stays until it is set back.
  const moved = await changeConversationGroup(idOf('P2'), 'client', userActor(), viewer);
  assert.deepEqual([moved.group, moved.groupChosen], ['client', true]);
  await sortAll();
  assert.ok((await namesIn('client')).includes('P2'));
  const back = await changeConversationGroup(idOf('P2'), '', userActor(), viewer);
  assert.deepEqual([back.group, back.groupChosen], ['hcw', false]);
  await assert.rejects(changeConversationGroup(idOf('P2'), 'vendor', userActor(), viewer), { status: 400 });

  // Between full sorts a new conversation is sorted; a record added later is found at the next one.
  await writeIn('919000000012', 'P12');
  await insertIfAbsent('contacts', { _id: 'k3', contactCategory: 'Client', contact: '9000000012', isDeleted: false });
  await updateById('contacts', 'k2', { set: { contact: '9000000009' } });
  await sortConversations(clock + 60_000);
  assert.ok((await namesIn('client')).includes('P12'));
  assert.deepEqual(await namesIn('unknown'), ['P9']);
  await sortAll();
  assert.ok((await namesIn('hcw')).includes('P9'));
}));

test('a hidden number is grouped by the role noted from their camp reply', () => {
  const known = { internal: new Set(), hcw: new Set(), client: new Set() };
  assert.equal(groupOf({ role: 'Health Care Worker' }, known), 'hcw');
  assert.equal(groupOf({ role: 'Client, Demo Pharma' }, known), 'client');
  assert.equal(groupOf({ role: 'Field person' }, known), 'client');
  assert.equal(groupOf({}, known), 'unknown');
});
