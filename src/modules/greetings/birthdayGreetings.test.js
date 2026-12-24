import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { bothBackends, freshWorld, stopBackends } from '../whatsapp/testing/harness.js';
import { createMockProvider } from '../whatsapp/provider/mockProvider.js';
import { setWhatsAppProviderForTests } from '../whatsapp/provider/index.js';
import { presentTemplate, findTemplate, syncTemplates } from '../whatsapp/templates.service.js';
import { findWaContactByPhone, recordOptOut } from '../whatsapp/contacts.service.js';
import { findMany } from '../whatsapp/whatsapp.atomic.js';
import { sendMessage } from '../whatsapp/engine/messagingEngine.js';
import { Contact } from '../contacts/contact.model.js';
import { User } from '../users/user.model.js';
import sharp from 'sharp';
import { deliver } from '../whatsapp/engine/dispatcher.js';
import { makeBirthdayCard } from './birthdayCard.js';
import { updateById } from '../whatsapp/whatsapp.atomic.js';
import { handleInbound } from '../whatsapp/webhook/webhook.service.js';
import { getSettings } from '../whatsapp/whatsapp.model.js';
import { applyPersonalDetails } from '../common/personalDetails.js';
import { reviewGreetings } from './birthdayReplies.js';
import { BIRTHDAY_TEMPLATE, isBirthday, runBirthdayGreetings } from './birthdayGreetings.js';

test.after(stopBackends);

const at = (day, time = '10:30') => new Date(`${day}T${time}:00+05:30`);
const run = (now) => runBirthdayGreetings({ now, enabled: true });
const messages = async () => (await findMany('whatsapp_messages', {}, { limit: 100 })).data;
const ticked = { dateOfBirth: '1990-01-12', whatsappGreetings: true };

async function world(backend, { status = 'APPROVED', buttons = true } = {}) {
  await freshWorld(backend, { sync: false });
  const provider = createMockProvider({
    templates: [{
      id: 'b', name: BIRTHDAY_TEMPLATE.name, language: 'en', status, category: 'MARKETING',
      components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: BIRTHDAY_TEMPLATE.body }, ...(buttons ? [{ type: 'BUTTONS', buttons: BIRTHDAY_TEMPLATE.replyButtons.map((text) => ({ type: 'QUICK_REPLY', text })) }] : [])],
    }],
  });
  setWhatsAppProviderForTests(provider);
  await syncTemplates();
  return provider;
}
const contact = (over) => Contact.create({ contactCategory: 'Healthcare Worker', resourceType: 'Individual', isDeleted: false, ...ticked, ...over });

test('29 February birthdays move to the 28th only in other years', () => {
  assert.equal(isBirthday('1992-02-29', '2027-02-28'), true);
  assert.equal(isBirthday('1992-02-29', '2028-02-28'), false);
  assert.equal(isBirthday('1992-02-29', '2028-02-29'), true);
  assert.equal(isBirthday('', '2028-02-29'), false);
});

test('greets contacts, provider people and employees once a year, with the card', (t) => bothBackends(t, 'who', async (backend) => {
  await world(backend);
  await contact({ name: 'Asha Patil', contact: '9876500001' });
  await contact({ name: 'No Tick', contact: '9876500002', whatsappGreetings: false });
  await contact({ name: 'Other Day', contact: '9876500003', dateOfBirth: '1990-01-13' });
  await contact({ name: 'Left', contact: '9876500004', isDeleted: true });
  await contact({
    name: 'Kumar', contact: '9876500005', resourceType: 'Service Provider',
    providerEmployees: [{ id: 'w1', name: 'Ravi Sharma', mobile: '9876500006', ...ticked }],
  });
  await User.create({ fullName: 'Neha Rao', email: 'n@x.test', phone: '9876500007', isActive: true, isDeleted: false, ...ticked });
  await User.create({ fullName: 'Asha P', email: 'a@x.test', phone: '+91 9876500001', isActive: true, isDeleted: false, ...ticked });
  await User.create({ fullName: 'Gone', email: 'g@x.test', phone: '9876500008', isActive: false, isDeleted: false, ...ticked });

  assert.equal((await run(at('2027-01-12', '07:45'))).skipped, true, 'too early');
  assert.equal((await run(at('2027-01-12', '08:00'))).queued, 3);
  assert.equal((await run(at('2027-01-12', '15:00'))).queued, 0, 'once');
  const all = await messages();
  assert.deepEqual(all.map((m) => m.recipientName).sort(), ['Asha Patil', 'Neha Rao', 'Ravi Sharma']);
  const [first] = all;
  assert.match(first.renderedBody, /^Happy Birthday, .+!\n\nThank you for being associated with Tylo Care\./);
  assert.match(first.providerPayload.template.components[0].parameters[0].image.link, /\/brand\/tylo-birthday-card\.jpg$/);
  assert.equal((await run(at('2028-01-12'))).queued, 3, 'again next year');
}));

test('someone who said stop is not greeted, and nothing is lost while Meta is still reviewing', (t) => bothBackends(t, 'stop', async (backend) => {
  await world(backend, { status: 'PENDING' });
  await contact({ name: 'Asha', contact: '9876500001' });
  assert.equal((await run(at('2027-01-12'))).notReady, true);
  await world(backend, { buttons: false });
  await contact({ name: 'Asha', contact: '9876500001' });
  assert.equal((await run(at('2027-01-12'))).notReady, true, 'an approved message without the two buttons');
  assert.equal((await messages()).length, 0);

  await world(backend);
  await contact({ name: 'Asha', contact: '9876500001' });
  assert.equal((await run(at('2027-01-12'))).queued, 1);
  await recordOptOut({ waContactId: (await findWaContactByPhone('919876500001'))._id, source: 'keyword', purposeOnly: 'marketing' });
  const next = await run(at('2028-01-12'));
  assert.deepEqual([next.queued, next.blocked], [0, 1]);
}));

test('the picture template cannot be used from the message box, and the wording matches the document', (t) => bothBackends(t, 'box', async (backend) => {
  await world(backend);
  assert.equal(presentTemplate(await findTemplate(BIRTHDAY_TEMPLATE.name, 'en')).usable, false);
  await assert.rejects(sendMessage({
    actor: { type: 'system' }, idempotencyKey: 'x', to: { phone: '9876500001' }, type: 'template', purpose: 'marketing',
    template: { name: BIRTHDAY_TEMPLATE.name, language: 'en', params: ['Asha'] }, allowExternal: true,
  }), /needs the link of its picture/);
  const doc = fs.readFileSync(new URL('../../../docs/whatsapp-centre/07-birthday-greeting.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(doc.includes(`\n${BIRTHDAY_TEMPLATE.body}\n`));
  assert.ok(doc.includes(BIRTHDAY_TEMPLATE.replyButtons.map((b) => `\`${b}\``).join(', ')));
}));

test('a name is drawn on the card, shrinking when long; unknown letters or an endless name give none', async () => {
  const plain = await makeBirthdayCard('Om');
  for (const name of ['Asha Patil', 'Dr. José D’Souza-Kulkarni', 'Venkata Subramanya Lakshminarasimha Raghavendra']) {
    const card = await makeBirthdayCard(name);
    const { width, height, format } = await sharp(card).metadata();
    assert.deepEqual([width, height, format], [1254, 1254, 'jpeg']);
    assert.notDeepEqual(card, plain);
  }
  for (const name of ['', 'आशा पाटील', 'A very long name '.repeat(6)]) assert.equal(await makeBirthdayCard(name), null, name);
});

test('the named card is uploaded as the message goes out; on any problem the shared card is sent', (t) => bothBackends(t, 'card', async (backend) => {
  const provider = await world(backend);
  await contact({ name: 'Asha Patil', contact: '9876500001' });
  await contact({ name: 'आशा', contact: '9876500002' });
  await contact({ name: 'Ravi', contact: '9876500003' });
  assert.equal((await run(at('2027-01-12'))).queued, 3);
  const queued = await messages();
  const picture = async (name) => {
    await deliver(queued.find((m) => m.recipientName === name));
    const payload = provider.sent.at(-1).payload ?? provider.sent.at(-1);
    assert.equal('card' in payload, false, 'Meta never sees our own field');
    return payload.template.components[0].parameters[0].image;
  };
  assert.deepEqual(await picture('Asha Patil'), { id: 'MOCKMEDIA1' });
  assert.match((await picture('आशा')).link, /tylo-birthday-card\.jpg$/);
  provider.failNext({ op: 'uploadMedia', kind: 'retryable' });
  assert.match((await picture('Ravi')).link, /tylo-birthday-card\.jpg$/);
}));

/** The card sent that year, given a delivery result as Meta would report it. */
async function cardWith(year, status, code = '') {
  const card = (await messages()).find((m) => m.idempotencyKey === `919876500001|${year}`);
  await updateById('whatsapp_messages', card._id, {
    set: { status, createdAt: at(`${year}-01-12`).toISOString(), lastError: code ? { code } : null, wamid: `wamid.CARD${year}` },
  });
  return card._id;
}
const asha = () => Contact.findOne({ contact: '9876500001' });
const record = async () => { const c = await asha(); return [c.whatsappGreetings, c.greetingsPaused]; };
const reply = async (type, text, contextWamid = '', wamid = `wamid.IN${text}`) => handleInbound({
  wamid, from: '919876500001', phoneNumberId: '100000000000001', at: new Date().toISOString(), contextWamid,
  content: { type, text, interactive: null },
}, await getSettings());

test('a number Meta cannot reach is paused with the reason; its own limit is not counted', (t) => bothBackends(t, 'reach', async (backend) => {
  await world(backend);
  await contact({ name: 'Asha', contact: '9876500001' });
  await contact({
    name: 'Kumar', contact: '9876500005', resourceType: 'Service Provider', whatsappGreetings: false,
    providerEmployees: [{ id: 'w1', name: 'Asha', mobile: '9876500001', ...ticked }, { id: 'w2', name: 'Ravi', mobile: '9876500006', ...ticked }],
  });
  await User.create({ fullName: 'Asha P', email: 'a@x.test', phone: '9876500001', isActive: true, isDeleted: false, ...ticked });
  await run(at('2027-01-12'));
  const id = await cardWith(2027, 'failed', '131049');
  await reviewGreetings(at('2027-01-13'));
  assert.deepEqual(await record(), [true, '']);

  await updateById('whatsapp_messages', id, { set: { lastError: { code: '131026' } }, unset: ['outcome'] });
  await reviewGreetings(at('2027-01-13'));
  assert.deepEqual(await record(), [false, 'unreachable']);
  const roster = (await Contact.findOne({ name: 'Kumar' })).providerEmployees;
  assert.deepEqual(roster.map((e) => [e.whatsappGreetings, e.greetingsPaused || '']), [[false, 'unreachable'], [true, '']]);
  assert.equal((await User.findOne({ email: 'a@x.test' })).greetingsPaused, 'unreachable');

  // Ticking again ends the pause, and the same card is not held against them twice.
  const person = await asha();
  applyPersonalDetails(person, { whatsappGreetings: true });
  await person.save();
  await reviewGreetings(at('2027-01-14'));
  assert.deepEqual(await record(), [true, '']);
}));

test('two years in a row without an answer pause the greeting; a held-back year is passed over', (t) => bothBackends(t, 'silent', async (backend) => {
  await world(backend);
  await contact({ name: 'Asha', contact: '9876500001' });
  await run(at('2027-01-12'));
  await cardWith(2027, 'read');
  await reviewGreetings(at('2027-02-01'));
  assert.equal((await messages())[0].outcome, undefined, 'too early to say');
  assert.equal((await run(at('2028-01-12'))).queued, 1, 'still greeted after one year');
  await cardWith(2028, 'failed', '131049');
  assert.equal((await run(at('2029-01-12'))).queued, 1);
  await cardWith(2029, 'delivered');
  await reviewGreetings(at('2029-02-20'));
  assert.deepEqual(await record(), [false, 'no_reply']);
  assert.equal((await run(at('2030-01-12'))).queued, 0);

  const person = await asha();
  applyPersonalDetails(person, { whatsappGreetings: true });
  await person.save();
  assert.equal((await run(at('2030-01-12'))).queued, 1);
  await cardWith(2030, 'delivered');
  await reviewGreetings(at('2030-02-20'));
  assert.deepEqual(await record(), [true, ''], 'the count starts again');
}));

test('never delivered in 30 days counts as not reached', (t) => bothBackends(t, 'off', async (backend) => {
  await world(backend);
  await contact({ name: 'Asha', contact: '9876500001' });
  await run(at('2027-01-12'));
  await cardWith(2027, 'sent');
  await reviewGreetings(at('2027-02-01'));
  assert.deepEqual(await record(), [true, '']);
  await reviewGreetings(at('2027-02-20'));
  assert.deepEqual(await record(), [false, 'unreachable']);
}));

test('Thank You is noted; Stop Greetings ends only the birthday card', (t) => bothBackends(t, 'buttons', async (backend) => {
  await world(backend);
  await contact({ name: 'Asha', contact: '9876500001' });
  await run(at('2027-01-12'));
  const id = await cardWith(2027, 'delivered');
  const outcome = async () => (await messages()).find((m) => m._id === id).outcome;
  await reply('button', 'Thank You Tylo', 'wamid.CARD2027');
  assert.equal(await outcome(), 'thanked');
  assert.equal((await messages()).filter((m) => m.direction === 'outbound').length, 1, 'no answer to a thank you');
  await reviewGreetings(at('2027-03-01'));
  assert.deepEqual(await record(), [true, '']);

  await reply('button', 'Stop Greetings', 'wamid.CARD2027');
  assert.equal(await outcome(), 'stopped');
  assert.deepEqual(await record(), [false, 'stopped']);
  const wa = await findWaContactByPhone('919876500001');
  assert.equal(wa.consents.marketing.status, 'withdrawn');
  assert.ok(!wa.optedOut, 'camp messages still go');
  assert.match((await messages()).find((m) => m.sourceModule === 'birthday_reply').text.body, /camp updates, are not affected/);

  // Ticking the same number again does not override what they asked for.
  const person = await asha();
  applyPersonalDetails(person, { whatsappGreetings: true });
  await person.save();
  assert.equal((await run(at('2028-01-12'))).blocked, 1);
  await reviewGreetings(at('2028-01-13'));
  assert.deepEqual(await record(), [false, 'stopped']);
}));

test('a typed message soon after the card counts as an answer', (t) => bothBackends(t, 'typed', async (backend) => {
  await world(backend);
  await contact({ name: 'Asha', contact: '9876500001' });
  await run(new Date(`${new Date().getFullYear()}-01-12T09:00:00+05:30`));
  const [card] = await messages();
  await reply('text', 'Thank you so much');
  assert.equal((await messages()).find((m) => m._id === card._id).outcome, 'thanked');
}));
