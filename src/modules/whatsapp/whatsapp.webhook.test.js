/**
 * Integration: webhook inbox processing — dedupe, ordering, orphans, consent keywords,
 * service window, phone-number routing — on the file store and MongoDB.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  bothBackends,
  freshWorld,
  inboundText,
  metaPayload,
  statusEvent,
  stopBackends,
  TEST_ENV,
  userActor,
} from './testing/harness.js';
import {
  drainWebhookEvents,
  persistWebhookEvent,
  processWebhookEventById,
  setCampIngestHandlerForTests,
  sweepOrphanStatuses,
} from './webhook/webhook.service.js';
import { sendMessage } from './engine/messagingEngine.js';
import { dispatchDue } from './engine/dispatcher.js';
import { findById, findMany, updateById } from './whatsapp.atomic.js';
import { WA_COLLECTIONS, WA_ERROR } from './whatsapp.constants.js';
import { findWaContactByPhone } from './contacts.service.js';
import { getConversation, isServiceWindowOpen } from './conversations.service.js';
import { getMessage } from './messages.service.js';
import { findTemplate } from './templates.service.js';

after(stopBackends);

const SENDER = userActor(['whatsapp:read', 'whatsapp:send']);

async function deliverWebhook(payload) {
  const raw = Buffer.from(JSON.stringify(payload));
  const { id, inserted } = await persistWebhookEvent(raw, payload);
  if (inserted) await processWebhookEventById(id);
  return { id, inserted };
}

async function inboundMessages() {
  const { data } = await findMany(WA_COLLECTIONS.MESSAGES, { direction: 'inbound' }, { limit: 100 });
  return data;
}

test('webhook processing', async (t) => {
  await bothBackends(t, 'inbound text opens a conversation and the service window', async (backend) => {
    await freshWorld(backend);
    const ts = Math.floor(Date.now() / 1000) - 60;
    await deliverWebhook(metaPayload({
      contacts: [{ wa_id: '919876543210', profile: { name: 'Asha' } }],
      messages: [inboundText({ id: 'wamid.IN1', text: 'Need camp details', ts })],
    }));
    const wa = await findWaContactByPhone('919876543210');
    assert.equal(wa.profileName, 'Asha');
    assert.equal(wa.lastInboundAt, new Date(ts * 1000).toISOString());
    const [msg] = await inboundMessages();
    assert.equal(msg.renderedBody, 'Need camp details');
    assert.equal(msg.status, 'received');
    const conv = await getConversation(msg.conversationId);
    assert.equal(conv.unreadCount, 1);
    assert.equal(conv.lastDirection, 'inbound');
    assert.equal(isServiceWindowOpen(conv), true);
    assert.equal(Date.parse(conv.serviceWindowExpiresAt), (ts * 1000) + 24 * 3600_000);

    // Now a free-text reply is allowed and threads into the same conversation.
    const reply = await sendMessage({
      to: { waContactId: wa._id }, type: 'text', text: 'Sure, sending now', idempotencyKey: 'r1', actor: SENDER, contextWamid: 'wamid.IN1',
    });
    assert.equal(reply.message.status, 'queued');
    assert.equal(reply.message.conversationId, msg.conversationId);
    assert.equal(reply.message.recipientSource, 'inbound');
    assert.deepEqual(reply.message.providerPayload.context, { message_id: 'wamid.IN1' });
  });

  await bothBackends(t, 'exact replays and re-wrapped duplicates are stored once', async (backend) => {
    await freshWorld(backend);
    const payload = metaPayload({ messages: [inboundText({ id: 'wamid.DUP', text: 'hello' })] });
    const first = await deliverWebhook(payload);
    const replay = await deliverWebhook(payload);
    assert.equal(first.inserted, true);
    assert.equal(replay.inserted, false, 'same raw body → same event id');
    // Same message inside a different envelope (Meta batching) → deduped by wamid.
    await deliverWebhook({ ...metaPayload({ messages: [inboundText({ id: 'wamid.DUP', text: 'hello' })] }), extra: 1 });
    assert.equal((await inboundMessages()).length, 1);
    const conv = await getConversation((await inboundMessages())[0].conversationId);
    assert.equal(conv.unreadCount, 1, 'duplicate did not bump unread');
  });

  await bothBackends(t, 'an old replayed inbound message never shortens the window', async (backend) => {
    await freshWorld(backend);
    const now = Math.floor(Date.now() / 1000);
    await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.NEW', ts: now - 10 })] }));
    await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.OLD', ts: now - 30 * 3600 })] }));
    const msgs = await inboundMessages();
    const conv = await getConversation(msgs[0].conversationId);
    assert.equal(conv.lastInboundWamid, 'wamid.NEW');
    assert.equal(isServiceWindowOpen(conv), true);
  });

  await bothBackends(t, 'STOP opts out; templates blocked, service reply allowed; START restores', async (backend) => {
    const world = await freshWorld(backend);
    await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.S1', text: ' Stop! ' })] }));
    let wa = await findWaContactByPhone('919876543210');
    assert.equal(wa.optedOut, true);
    assert.equal(wa.optOutSource, 'inbound_keyword');

    const tpl = await sendMessage({
      to: { waContactId: wa._id }, type: 'template', template: { name: 'hello_world', language: 'en_US', params: [] },
      purpose: 'transactional', idempotencyKey: 's-tpl', actor: userActor(['whatsapp:send', 'whatsapp:send-external']),
    });
    assert.equal(tpl.message.blockedCode, WA_ERROR.OPTED_OUT);
    const svc = await sendMessage({ to: { waContactId: wa._id }, type: 'text', text: 'You are unsubscribed.', idempotencyKey: 's-svc', actor: SENDER });
    assert.equal(svc.message.status, 'queued');

    await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.S2', text: 'START' })] }));
    wa = await findWaContactByPhone('919876543210');
    assert.equal(wa.optedOut, false);
    await dispatchDue();
    assert.equal(world.provider.sent.length, 1);
  });

  await bothBackends(t, 'statuses only move forward; replays and lower ranks keep timestamps', async (backend) => {
    const world = await freshWorld(backend);
    await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.W' })] }));
    const wa = await findWaContactByPhone('919876543210');
    const r = await sendMessage({ to: { waContactId: wa._id }, type: 'text', text: 'hi', idempotencyKey: 'st', actor: SENDER });
    await dispatchDue();
    const wamid = world.provider.sent[0].wamid;
    const t0 = Math.floor(Date.now() / 1000);
    await deliverWebhook(metaPayload({ statuses: [statusEvent({ id: wamid, status: 'read', ts: t0 + 3 })] }));
    await deliverWebhook(metaPayload({
      statuses: [
        statusEvent({ id: wamid, status: 'sent', ts: t0 + 1, pricing: { billable: false, pricing_model: 'PMP', category: 'service', type: 'free_customer_service' } }),
        statusEvent({ id: wamid, status: 'delivered', ts: t0 + 2 }),
      ],
    }));
    await deliverWebhook(metaPayload({ statuses: [statusEvent({ id: wamid, status: 'failed', ts: t0 + 4, errors: [{ code: 131026, title: 'x' }] })] }));
    const m = await getMessage(r.message._id);
    assert.equal(m.status, 'read', 'late sent/delivered/failed cannot move read backwards');
    assert.ok(m.statusTimes.sent && m.statusTimes.delivered && m.statusTimes.read);
    assert.equal(m.pricing.category, 'service');
    assert.equal(m.pricing.billable, false);
  });

  await bothBackends(t, 'status that races ahead of the send response is reconciled', async (backend) => {
    const world = await freshWorld(backend);
    await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.R' })] }));
    const wa = await findWaContactByPhone('919876543210');
    const r = await sendMessage({ to: { waContactId: wa._id }, type: 'text', text: 'hi', idempotencyKey: 'race', actor: SENDER });
    // Meta sends "delivered" before our HTTP call returns (so before the wamid is stored).
    const origSend = world.provider.sendMessage;
    world.provider.sendMessage = async (payload) => {
      const res = await origSend.call(world.provider, payload);
      await deliverWebhook(metaPayload({ statuses: [statusEvent({ id: res.wamid, status: 'delivered' })] }));
      return res;
    };
    await dispatchDue();
    const m = await getMessage(r.message._id);
    assert.equal(m.status, 'delivered');
    const { data: orphans } = await findMany(WA_COLLECTIONS.MESSAGE_EVENTS, { orphan: true }, { limit: 10 });
    assert.equal(orphans.length, 0);
  });

  await bothBackends(t, 'unknown wamid stays orphan, sweep applies later or expires', async (backend) => {
    await freshWorld(backend);
    await deliverWebhook(metaPayload({ statuses: [statusEvent({ id: 'wamid.ELSEWHERE', status: 'sent' })] }));
    let { data } = await findMany(WA_COLLECTIONS.MESSAGE_EVENTS, { orphan: true }, { limit: 10 });
    assert.equal(data.length, 1);
    await updateById(WA_COLLECTIONS.MESSAGE_EVENTS, data[0]._id, { set: { createdAt: new Date(Date.now() - 8 * 86400_000).toISOString() } });
    const sweep = await sweepOrphanStatuses();
    assert.equal(sweep.expired, 1);
    ({ data } = await findMany(WA_COLLECTIONS.MESSAGE_EVENTS, { orphan: true }, { limit: 10 }));
    assert.equal(data.length, 0);
  });

  await bothBackends(t, 'Meta 131050 withdraws marketing consent only', async (backend) => {
    const world = await freshWorld(backend);
    await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.M' })] }));
    const wa = await findWaContactByPhone('919876543210');
    await sendMessage({ to: { waContactId: wa._id }, type: 'text', text: 'hi', idempotencyKey: 'mk', actor: SENDER });
    await dispatchDue();
    await deliverWebhook(metaPayload({
      statuses: [statusEvent({ id: world.provider.sent[0].wamid, status: 'failed', errors: [{ code: 131050, title: 'User stopped marketing' }] })],
    }));
    const after131050 = await findWaContactByPhone('919876543210');
    assert.equal(after131050.consents.marketing.status, 'withdrawn');
    assert.equal(after131050.optedOut, false, 'transactional messages still allowed');
  });

  await bothBackends(t, 'camp-ingest number is routed to the Camp One bot, not the inbox', async (backend) => {
    await freshWorld(backend);
    process.env.WHATSAPP_CAMP_INGEST_PHONE_NUMBER_ID = '999';
    const calls = [];
    setCampIngestHandlerForTests(async (m) => calls.push(m));
    try {
      const payload = metaPayload({ phoneNumberId: '999', messages: [inboundText({ id: 'wamid.CAMP', text: 'Client: X\nDate: 14-12-2026' })] });
      await deliverWebhook(payload);
      await deliverWebhook({ ...payload, again: true });
      assert.equal(calls.length, 1, 'forwarded once');
      assert.equal(calls[0].id, 'wamid.CAMP');
      assert.match(calls[0].text, /Client: X/);
      assert.equal((await inboundMessages()).length, 0, 'not in the team inbox');
      // A different number on the same webhook still reaches the inbox.
      await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.TEAM' })] }));
      assert.equal((await inboundMessages()).length, 1);
    } finally {
      process.env.WHATSAPP_CAMP_INGEST_PHONE_NUMBER_ID = TEST_ENV.WHATSAPP_CAMP_INGEST_PHONE_NUMBER_ID;
      setCampIngestHandlerForTests(null);
    }
  });

  await bothBackends(t, 'failing processing is retried by the drain and dies after max attempts', async (backend) => {
    await freshWorld(backend);
    process.env.WHATSAPP_CAMP_INGEST_PHONE_NUMBER_ID = '999';
    let fail = true;
    setCampIngestHandlerForTests(async () => {
      if (fail) throw new Error('camp service down');
    });
    try {
      const { id } = await deliverWebhook(metaPayload({ phoneNumberId: '999', messages: [inboundText({ id: 'wamid.F' })] }));
      let ev = await findById(WA_COLLECTIONS.WEBHOOK_EVENTS, id);
      assert.equal(ev.status, 'failed');
      assert.match(ev.lastError, /camp service down/);
      await updateById(WA_COLLECTIONS.WEBHOOK_EVENTS, id, { set: { nextAttemptAt: new Date(Date.now() - 1).toISOString() } });
      fail = false;
      await drainWebhookEvents();
      ev = await findById(WA_COLLECTIONS.WEBHOOK_EVENTS, id);
      assert.equal(ev.status, 'processed');
      assert.equal(ev.attempts, 2);

      fail = true;
      const second = await deliverWebhook(metaPayload({ phoneNumberId: '999', messages: [inboundText({ id: 'wamid.G' })] }));
      for (let i = 0; i < 10; i += 1) {
        await updateById(WA_COLLECTIONS.WEBHOOK_EVENTS, second.id, { set: { nextAttemptAt: new Date(Date.now() - 1).toISOString() } });
        await drainWebhookEvents();
      }
      ev = await findById(WA_COLLECTIONS.WEBHOOK_EVENTS, second.id);
      assert.equal(ev.status, 'dead');
      assert.equal(ev.attempts, 8);
    } finally {
      process.env.WHATSAPP_CAMP_INGEST_PHONE_NUMBER_ID = TEST_ENV.WHATSAPP_CAMP_INGEST_PHONE_NUMBER_ID;
      setCampIngestHandlerForTests(null);
    }
  });

  await bothBackends(t, 'a crashed processor (expired lease) is picked up again', async (backend) => {
    await freshWorld(backend);
    const payload = metaPayload({ messages: [inboundText({ id: 'wamid.CRASH' })] });
    const { id } = await persistWebhookEvent(Buffer.from(JSON.stringify(payload)), payload);
    await updateById(WA_COLLECTIONS.WEBHOOK_EVENTS, id, {
      set: { status: 'processing', leaseOwner: 'dead', leaseUntil: new Date(Date.now() - 1000).toISOString() },
    });
    await drainWebhookEvents();
    assert.equal((await findById(WA_COLLECTIONS.WEBHOOK_EVENTS, id)).status, 'processed');
    assert.equal((await inboundMessages()).length, 1);
  });

  await bothBackends(t, 'template status updates are applied', async (backend) => {
    await freshWorld(backend);
    await deliverWebhook({
      object: 'whatsapp_business_account',
      entry: [{ id: 'W', changes: [{ field: 'message_template_status_update', value: { event: 'REJECTED', message_template_name: 'camp_reminder', message_template_language: 'en', reason: 'INCORRECT_CATEGORY' } }] }],
    });
    const tpl = await findTemplate('camp_reminder', 'en');
    assert.equal(tpl.status, 'REJECTED');
    assert.equal(tpl.rejectedReason, 'INCORRECT_CATEGORY');
  });
});

test('thread ordering', async (t) => {
  await bothBackends(t, 'a reply in the same second as our message sorts after it', async (backend) => {
    await freshWorld(backend);
    const nowSec = Math.floor(Date.now() / 1000);
    await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.O1', ts: nowSec - 5 })] }));
    const wa = await findWaContactByPhone('919876543210');
    const out = await sendMessage({ to: { waContactId: wa._id }, type: 'text', text: 'ours', idempotencyKey: 'ord', actor: SENDER });
    // Meta's timestamp for the reply is truncated to the second → may be < our createdAt.
    await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.O2', text: 'reply', ts: nowSec })] }));
    const { listThreadMessages } = await import('./messages.service.js');
    const { data } = await listThreadMessages(out.message.conversationId, { limit: 10 });
    assert.deepEqual(data.reverse().map((m) => m.renderedBody), ['Hello', 'ours', 'reply']);
    const reply = data.find((m) => m.wamid === 'wamid.O2');
    assert.equal(reply.providerTimestamp, new Date(nowSec * 1000).toISOString());
  });

  await bothBackends(t, 'a delayed webhook retry keeps its historical position', async (backend) => {
    await freshWorld(backend);
    const nowSec = Math.floor(Date.now() / 1000);
    await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.H2', text: 'new', ts: nowSec - 10 })] }));
    await deliverWebhook(metaPayload({ messages: [inboundText({ id: 'wamid.H1', text: 'old', ts: nowSec - 3 * 3600 })] }));
    const msgs = await inboundMessages();
    const { listThreadMessages } = await import('./messages.service.js');
    const { data } = await listThreadMessages(msgs[0].conversationId, { limit: 10 });
    assert.deepEqual(data.reverse().map((m) => m.renderedBody), ['old', 'new']);
  });
});
