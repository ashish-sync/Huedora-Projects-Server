/** Who sees which conversation: the program's coordinators, everyone above them, and Super Admins. */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import jwt from 'jsonwebtoken';
import { bothBackends, freshWorld, inboundText, metaPayload, stopBackends } from './testing/harness.js';
import { createApp } from '../../app.js';
import { env } from '../../config/env.js';
import { User } from '../users/user.model.js';
import { CampOpsCamp, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { alertTeam } from '../campOps/campWhatsAppReplies.js';
import { istTodayIso } from '../campOps/istTime.js';
import { Notification } from '../notifications/notification.model.js';
import { clearConversationAccess } from './conversationAccess.js';
import { persistWebhookEvent, processWebhookEventById } from './webhook/webhook.service.js';

let server;
let base;
before(async () => {
  server = http.createServer(createApp());
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/v1/whatsapp`;
});
after(async () => {
  await new Promise((r) => { server.close(r); });
  await stopBackends();
});

const PERMS = ['whatsapp:read', 'whatsapp:send', 'whatsapp:send-external', 'whatsapp:manage', 'whatsapp:pii'];
const users = {};
async function person(name, systemRole, designation, manager = null) {
  users[name] = await User.create({
    email: `${name}@tylo.test`, fullName: name, systemRole, designation, reportingManagerId: manager?._id || null,
    grantedPermissions: PERMS, roleIds: [], isActive: true, isDeleted: false, passwordHash: 'x', tokenVersion: 0,
  });
  return users[name];
}
let key = 0;
async function call(name, method, path, body) {
  const token = jwt.sign({ sub: String(users[name]._id), tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  key += 1;
  const res = await fetch(base + path, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `k${key}` }, body: body && JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}
const day = (n) => new Date(Date.parse(`${istTodayIso()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
async function writeIn(from, name) {
  const payload = metaPayload({ messages: [inboundText({ from, id: `wamid.${from}` })], contacts: [{ wa_id: from, profile: { name } }] });
  const { id } = await persistWebhookEvent(Buffer.from(JSON.stringify(payload)), payload);
  await processWebhookEventById(id);
}

test('conversations follow programs and the reporting chain', (t) => bothBackends(t, 'access', async (backend) => {
  await freshWorld(backend);
  clearConversationAccess();
  await person('boss', 'Super Admin', 'Business Head');
  const head = await person('head', 'Admin', 'Senior Manager');
  const anita = await person('anita', 'Admin', 'Ops. Manager', head);
  const nakul = await person('nakul', 'Admin', 'Team Leader');
  const ramesh = await person('ramesh', 'User', 'Camp Coordinator', anita);
  const preeti = await person('preeti', 'User', 'Camp Coordinator', nakul);
  const program = (clientId, programName, spocNumber, emails) => CampOpsClientMaster.create({ clientId, clientName: clientId, programName, campName: 'BMD', spocNumber, assignedUserEmails: emails });
  await program('client-1', 'Cardio', '9000000001', [ramesh.email]);
  await program('client-1', 'Ortho', '9000000002', [preeti.email]); // same client, the other team's program
  await program('client-2', 'Neuro', '9000000003', []);
  const camp = (clientId, campaignType, campDate, hcwContact) => CampOpsCamp.create({ campId: `C-${hcwContact}-${campaignType}`, clientId, campaignType, campaignName: 'BMD', campDate, hcwContact, doctorName: 'Rao', isDeleted: false });
  const rameshCamp = await camp('client-1', 'Cardio', day(1), '9000000011');
  await camp('client-1', 'Ortho', day(-29), '9000000012');
  await camp('client-1', 'Cardio', day(-5), '9000000013');
  await camp('client-1', 'Ortho', day(3), '9000000013');
  await camp('client-1', 'Cardio', day(-40), '9000000014');
  const names = { 1: 'SpocCardio', 2: 'SpocOrtho', 3: 'SpocNobody', 11: 'HcwCardio', 12: 'HcwOrtho', 13: 'HcwShared', 14: 'HcwLongAgo', 99: 'Stranger' };
  for (const [n, name] of Object.entries(names)) await writeIn(`9190000000${String(n).padStart(2, '0')}`, name);

  const list = async (who, q = '') => {
    const res = await call(who, 'GET', `/conversations?limit=100${q}`);
    assert.equal(res.meta.total, res.data.length, `${who}: the total never counts hidden chats`);
    return res.data.map((c) => c.contact.profileName).sort().join();
  };
  const mine = 'HcwCardio,HcwShared,SpocCardio';
  const theirs = 'HcwOrtho,HcwShared,SpocOrtho';
  for (const who of ['ramesh', 'anita', 'head']) assert.equal(await list(who), mine, who);
  for (const who of ['preeti', 'nakul']) assert.equal(await list(who), theirs, who);
  assert.equal((await call('boss', 'GET', '/conversations?limit=100')).data.length, 8, 'Super Admin sees everyone');
  assert.equal(await list('nakul', '&q=HcwCardio'), '', 'search does not find it');
  assert.equal(await list('nakul', '&q=9000000011'), '', 'nor by number');

  const counts = async (who) => (await call(who, 'GET', '/overview')).data;
  assert.equal((await counts('nakul')).counts.conversations, 3);
  assert.equal((await counts('nakul')).limited, true);
  assert.equal((await counts('boss')).counts.conversations, 8);
  assert.equal((await counts('boss')).limited, false);

  // Every way to one chat is closed to the other team, and open to the manager.
  const chat = (await call('boss', 'GET', '/conversations?limit=100')).data.find((c) => c.contact.profileName === 'HcwCardio');
  const message = (await call('boss', 'GET', `/conversations/${chat.id}/messages`)).data[0];
  const ways = [
    ['GET', `/conversations/${chat.id}`], ['GET', `/conversations/${chat.id}/messages`], ['POST', `/conversations/${chat.id}/read`],
    ['POST', `/conversations/${chat.id}/answered`], ['POST', `/conversations/${chat.id}/group`, { group: 'hcw' }], ['POST', `/conversations/${chat.id}/reveal-phone`, {}],
    ['GET', `/messages/${message.id}`], ['GET', `/contacts/${chat.contact.id}/consents`],
  ];
  for (const [method, path, body] of ways) {
    assert.equal((await call('nakul', method, path, body)).status, 404, `nakul ${method} ${path}`);
    assert.equal((await call('anita', method, path, body)).status, 200, `anita ${method} ${path}`);
  }
  for (const [method, path] of [['GET', `/messages/${message.id}/media`], ['POST', `/messages/${message.id}/retry`], ['POST', `/contacts/${chat.contact.id}/opt-out`], ['POST', `/contacts/${chat.contact.id}/opt-in`]]) {
    assert.equal((await call('nakul', method, path, method === 'POST' ? { reason: 'long enough' } : undefined)).status, 404, `nakul ${method} ${path}`);
  }

  // Replying and writing first
  const send = (who, to) => call(who, 'POST', '/messages', { to, type: 'text', text: 'Hello', purpose: 'service' });
  assert.equal((await send('nakul', { waContactId: chat.contact.id })).status, 403);
  assert.equal((await send('nakul', { phone: '9000000011' })).status, 403, 'nor by typing the number');
  assert.equal((await call('nakul', 'POST', '/recipients/preview', { to: { phone: '9000000011' } })).status, 403);
  assert.equal((await send('anita', { waContactId: chat.contact.id })).status, 201, 'the manager can reply');

  // A number in no program stays with the colleague who wrote to it, and those above.
  assert.equal((await send('ramesh', { phone: '9000000099' })).status, 201);
  assert.equal(await list('ramesh'), `${mine},Stranger`);
  assert.equal(await list('anita'), `${mine},Stranger`);
  assert.equal(await list('nakul'), theirs);

  // Who is alerted
  const alerted = async (input) => {
    await Notification.deleteMany({});
    await alertTeam({ name: 'X', message: 'Late', ...input });
    const ids = (await Notification.find({})).map((n) => String(n.userId));
    return Object.keys(users).filter((name) => ids.includes(String(users[name]._id))).sort().join();
  };
  const idOf = async (name) => (await call('boss', 'GET', '/conversations?limit=100')).data.find((c) => c.contact.profileName === name).id;
  assert.equal(await alerted({ conversationId: await idOf('HcwShared'), phone: '+919000000013', camp: rameshCamp }), 'ramesh', 'only that camp’s own program');
  assert.equal(await alerted({ conversationId: await idOf('SpocOrtho'), phone: '+919000000002', clientIds: ['client-1'] }), 'preeti');
  assert.equal(await alerted({ conversationId: await idOf('SpocNobody'), phone: '+919000000003', clientIds: ['client-2'] }), 'boss', 'nobody is assigned');

  // A hidden number is placed by the camp message it answered.
  await alertTeam({ conversationId: await idOf('HcwLongAgo'), name: 'X', message: 'Yes', camp: rameshCamp });
  clearConversationAccess();
  assert.match(await list('anita'), /HcwLongAgo/);
  assert.doesNotMatch(await list('nakul'), /HcwLongAgo/);
}));
