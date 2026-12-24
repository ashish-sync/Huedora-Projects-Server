/**
 * Integration: atomic primitives, messaging engine and dispatcher — on the JSON file store
 * and on MongoDB (with the production unique indexes).
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { bothBackends, freshStore, freshWorld, stopBackends, SYSTEM_ACTOR, userActor } from './testing/harness.js';
import { insertIfAbsent, transition, findById } from './whatsapp.atomic.js';
import { sendMessage } from './engine/messagingEngine.js';
import { dispatchDue, dispatcherStats, recoverExpiredLeases, resumeDispatcher } from './engine/dispatcher.js';
import { PolicyViolation } from './engine/policy.js';
import { Contact } from '../contacts/contact.model.js';
import { WA_COLLECTIONS, WA_ERROR } from './whatsapp.constants.js';
import { getWaContact, listConsentEvents, recordOptOut } from './contacts.service.js';
import { getConversation } from './conversations.service.js';
import { retryMessage } from './whatsapp.service.js';
import { getMessage } from './messages.service.js';
import { updateById } from './whatsapp.atomic.js';

after(stopBackends);

const SENDER = userActor(['whatsapp:read', 'whatsapp:send']);
const EXTERNAL_SENDER = userActor(['whatsapp:read', 'whatsapp:send', 'whatsapp:send-external'], 'user-ext');

async function seedContact(over = {}) {
  return Contact.create({ name: 'Asha Patil', contact: '9876543210', contactCategory: 'Healthcare Worker', isDeleted: false, ...over });
}

function templateSend(over = {}) {
  return {
    to: over.to,
    type: 'template',
    template: { name: 'camp_reminder', language: 'en', params: ['Asha', 'Pune', '14 Dec 2026'] },
    purpose: 'transactional',
    idempotencyKey: over.idempotencyKey || `k-${Math.random()}`,
    actor: over.actor || SENDER,
    ...over,
  };
}

test('atomic primitives', async (t) => {
  await bothBackends(t, 'insertIfAbsent admits exactly one concurrent writer', async (backend) => {
    await freshStore(backend);
    const results = await Promise.all(
      Array.from({ length: 15 }, (_, i) => insertIfAbsent('whatsapp_messages', { _id: 'same', n: i })),
    );
    assert.equal(results.filter((r) => r.inserted).length, 1);
    const winner = results.find((r) => r.inserted).doc.n;
    for (const r of results) assert.equal(r.doc.n, winner);
  });

  await bothBackends(t, 'transition is compare-and-set under contention', async (backend) => {
    await freshStore(backend);
    await insertIfAbsent('whatsapp_messages', { _id: 'm1', status: 'queued' });
    const claims = await Promise.all(
      Array.from({ length: 10 }, (_, i) => transition('whatsapp_messages', { _id: 'm1', status: 'queued' }, { set: { status: 'sending', owner: i } })),
    );
    assert.equal(claims.filter(Boolean).length, 1);
    const doc = await findById('whatsapp_messages', 'm1');
    assert.equal(doc.status, 'sending');
    // explicit unset really clears (the shared facade would merge blanks back)
    await transition('whatsapp_messages', { _id: 'm1' }, { set: {}, unset: ['owner'] });
    assert.equal((await findById('whatsapp_messages', 'm1')).owner, undefined);
  });

  await bothBackends(t, 'unique wamid / phoneHash surface as not-inserted', async (backend) => {
    await freshStore(backend);
    await insertIfAbsent('whatsapp_messages', { _id: 'a', wamid: 'wamid.1' }, { uniqueBy: ['wamid'] });
    const dup = await insertIfAbsent('whatsapp_messages', { _id: 'b', wamid: 'wamid.1' }, { uniqueBy: ['wamid'] });
    assert.equal(dup.inserted, false);
    assert.equal(dup.doc._id, 'a');
  });
});

test('messaging engine', async (t) => {
  await bothBackends(t, 'directory template send is queued, dispatched and accepted', async (backend) => {
    const { provider } = await freshWorld(backend);
    const contact = await seedContact();
    const r = await sendMessage(templateSend({ to: { contactId: String(contact._id) } }));
    assert.equal(r.created, true);
    assert.equal(r.blocked, false);
    assert.equal(r.message.status, 'queued');
    assert.equal(r.message.recipientSource, 'directory');
    assert.equal(r.message.toPhone, undefined, 'messages keep no full number');
    assert.equal(r.message.phoneMasked, '+91 98•••••210');
    assert.equal(r.message.providerPayload.to, '919876543210', 'only the transient send payload has it');
    assert.match(r.message.renderedBody, /Hello Asha, this is a reminder for the camp at Pune on 14 Dec 2026/);

    const out = await dispatchDue();
    assert.equal(out.accepted, 1);
    assert.equal(provider.sent.length, 1);
    const sent = provider.sent[0].payload;
    assert.equal(sent.to, '919876543210');
    assert.equal(sent.template.name, 'camp_reminder');
    assert.deepEqual(sent.template.components[0].parameters.map((p) => p.text), ['Asha', 'Pune', '14 Dec 2026']);

    const saved = await getMessage(r.message._id);
    assert.equal(saved.status, 'accepted');
    assert.equal(saved.wamid, provider.sent[0].wamid);
    assert.equal(saved.attempts, 1);
    assert.equal(saved.providerPayload, undefined, 'payload dropped after accept (data minimisation)');
    assert.equal(saved.leaseOwner, undefined);
    const conv = await getConversation(saved.conversationId);
    assert.equal(conv.lastDirection, 'outbound');
    assert.equal((await dispatchDue()).claimed, 0, 'nothing left to send');
  });

  await bothBackends(t, 'idempotency: replays return the original; concurrent duplicates send once', async (backend) => {
    const { provider } = await freshWorld(backend);
    const contact = await seedContact();
    const req = templateSend({ to: { contactId: String(contact._id) }, idempotencyKey: 'click-1' });
    const results = await Promise.all(Array.from({ length: 8 }, () => sendMessage(req)));
    assert.equal(results.filter((r) => r.created).length, 1);
    assert.equal(new Set(results.map((r) => r.message._id)).size, 1);
    await dispatchDue();
    const again = await sendMessage(req);
    assert.equal(again.created, false);
    assert.equal(provider.sent.length, 1, 'sent exactly once');

    await assert.rejects(
      sendMessage({ ...req, template: { ...req.template, params: ['Other', 'Pune', 'x'] } }),
      (e) => e instanceof PolicyViolation && e.code === WA_ERROR.IDEMPOTENCY_KEY_REUSED && e.status === 409,
    );
    // Same key from a different user is a different message.
    const other = await sendMessage({ ...req, actor: userActor(['whatsapp:send'], 'user-2') });
    assert.equal(other.created, true);
  });

  await bothBackends(t, 'policy denials are recorded as blocked, never sent', async (backend) => {
    const { provider } = await freshWorld(backend, { enabled: false });
    const contact = await seedContact();
    const off = await sendMessage(templateSend({ to: { contactId: String(contact._id) } }));
    assert.equal(off.blocked, true);
    assert.equal(off.message.status, 'blocked');
    assert.equal(off.message.blockedCode, WA_ERROR.DISABLED);
    assert.equal(off.message.providerPayload, undefined);
    await dispatchDue();
    assert.equal(provider.sent.length, 0);
  });

  await bothBackends(t, 'free text needs an open service window', async (backend) => {
    await freshWorld(backend);
    const contact = await seedContact();
    const r = await sendMessage({ to: { contactId: String(contact._id) }, type: 'text', text: 'Hi', idempotencyKey: 't1', actor: SENDER });
    assert.equal(r.message.blockedCode, WA_ERROR.SERVICE_WINDOW_CLOSED);
    await updateById(WA_COLLECTIONS.CONVERSATIONS, r.message.conversationId, {
      set: { serviceWindowExpiresAt: new Date(Date.now() + 3600_000).toISOString() },
    });
    const ok = await sendMessage({ to: { contactId: String(contact._id) }, type: 'text', text: 'Hi', idempotencyKey: 't2', actor: SENDER });
    assert.equal(ok.message.status, 'queued');
    assert.equal(ok.message.purpose, 'service');
  });

  await bothBackends(t, 'external numbers need permission and consent attestation', async (backend) => {
    const { provider } = await freshWorld(backend);
    const to = { phone: '+91 91234 56789' };
    const noPerm = await sendMessage(templateSend({ to, idempotencyKey: 'e1' }));
    assert.equal(noPerm.message.recipientSource, 'external');
    assert.equal(noPerm.message.blockedCode, WA_ERROR.EXTERNAL_NOT_ALLOWED);

    const noConsent = await sendMessage(templateSend({ to, idempotencyKey: 'e2', actor: EXTERNAL_SENDER }));
    assert.equal(noConsent.message.blockedCode, WA_ERROR.CONSENT_REQUIRED);

    await assert.rejects(
      sendMessage(templateSend({ to, idempotencyKey: 'e3', actor: EXTERNAL_SENDER, attestation: { basis: 'made_up', evidence: 'whatever' } })),
      (e) => e.status === 400 && e.field === 'attestation.basis',
    );

    const ok = await sendMessage(templateSend({
      to,
      idempotencyKey: 'e4',
      actor: EXTERNAL_SENDER,
      attestation: { basis: 'requested_by_recipient', evidence: 'Asked for updates at the Pune camp desk' },
    }));
    assert.equal(ok.message.status, 'queued');
    assert.equal(ok.message.consentBasis, 'requested_by_recipient');
    const wa = await getWaContact(ok.message.waContactId);
    assert.equal(wa.consents.transactional.status, 'granted');
    assert.equal(wa.consents.transactional.source, 'sender_attestation');
    const ledger = await listConsentEvents(wa._id);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].actorId, 'user-ext');

    // Consent now recorded → next send needs no attestation.
    const next = await sendMessage(templateSend({ to, idempotencyKey: 'e5', actor: EXTERNAL_SENDER }));
    assert.equal(next.message.status, 'queued');
    await dispatchDue();
    assert.equal(provider.sent.length, 2);
  });

  await bothBackends(t, 'phone that matches the directory is treated as directory', async (backend) => {
    await freshWorld(backend);
    const contact = await seedContact();
    const r = await sendMessage(templateSend({ to: { phone: '919876543210' } }));
    assert.equal(r.message.recipientSource, 'directory');
    assert.equal(r.message.contactId, String(contact._id));
  });

  await bothBackends(t, 'opt-out blocks business-initiated messages', async (backend) => {
    await freshWorld(backend);
    const contact = await seedContact();
    const first = await sendMessage(templateSend({ to: { contactId: String(contact._id) } }));
    await recordOptOut({ waContactId: first.message.waContactId, source: 'operator', reason: 'asked' });
    const r = await sendMessage(templateSend({ to: { contactId: String(contact._id) } }));
    assert.equal(r.message.blockedCode, WA_ERROR.OPTED_OUT);
  });

  await bothBackends(t, 'input validation errors are thrown, not recorded', async (backend) => {
    await freshWorld(backend);
    const contact = await seedContact();
    const to = { contactId: String(contact._id) };
    await assert.rejects(sendMessage(templateSend({ to, idempotencyKey: '' })), (e) => e.code === WA_ERROR.IDEMPOTENCY_KEY_REQUIRED);
    await assert.rejects(sendMessage(templateSend({ to: { phone: '12' } })), (e) => e.code === WA_ERROR.INVALID_PHONE);
    await assert.rejects(sendMessage(templateSend({ to: {} })), (e) => e.status === 400);
    await assert.rejects(
      sendMessage(templateSend({ to, template: { name: 'camp_reminder', language: 'en', params: ['only one'] } })),
      (e) => e.code === WA_ERROR.TEMPLATE_PARAMS_MISMATCH,
    );
    await assert.rejects(sendMessage(templateSend({ to: { contactId: 'nope' } })), (e) => e.status === 404);
    const noPhone = await seedContact({ name: 'No Phone', contact: '' });
    await assert.rejects(sendMessage(templateSend({ to: { contactId: String(noPhone._id) } })), (e) => e.code === WA_ERROR.INVALID_PHONE);
    await assert.rejects(sendMessage({ ...templateSend({ to }), actor: null }), (e) => e.field === 'actor');
  });

  await bothBackends(t, 'unapproved and unknown templates are blocked', async (backend) => {
    await freshWorld(backend);
    const contact = await seedContact();
    const pending = await sendMessage(templateSend({
      to: { contactId: String(contact._id) },
      template: { name: 'festive_offer', language: 'en', params: ['Asha'] },
    }));
    assert.equal(pending.message.blockedCode, WA_ERROR.TEMPLATE_NOT_APPROVED);
    const missing = await sendMessage(templateSend({
      to: { contactId: String(contact._id) },
      template: { name: 'nope', language: 'en', params: [] },
    }));
    assert.equal(missing.message.blockedCode, WA_ERROR.TEMPLATE_NOT_FOUND);
  });
});

test('dispatcher failure handling', async (t) => {
  async function queued(backend, failure) {
    const world = await freshWorld(backend);
    const contact = await seedContact();
    if (failure) world.provider.failNext(failure);
    const r = await sendMessage(templateSend({ to: { contactId: String(contact._id) } }));
    return { ...world, id: r.message._id };
  }

  await bothBackends(t, 'rate limit → requeued with backoff, then succeeds', async (backend) => {
    const { provider, id } = await queued(backend, { kind: 'rate_limited', code: '130429' });
    assert.equal((await dispatchDue()).retry, 1);
    let m = await getMessage(id);
    assert.equal(m.status, 'queued');
    assert.equal(m.attempts, 1);
    assert.equal(m.lastError.code, '130429');
    assert.ok(Date.parse(m.nextAttemptAt) > Date.now() + 20_000, 'backs off ~30 s');
    assert.equal((await dispatchDue()).claimed, 0, 'not due yet');
    await updateById(WA_COLLECTIONS.MESSAGES, id, { set: { nextAttemptAt: new Date(Date.now() - 1).toISOString() } });
    await dispatchDue();
    m = await getMessage(id);
    assert.equal(m.status, 'accepted');
    assert.equal(m.attempts, 2);
    assert.equal(provider.sent.length, 1);
  });

  await bothBackends(t, 'retryable errors give up after max attempts but keep the payload', async (backend) => {
    const { provider, id } = await queued(backend);
    for (let i = 0; i < 5; i += 1) provider.failNext({ kind: 'retryable', code: '131000' });
    for (let i = 0; i < 5; i += 1) {
      await updateById(WA_COLLECTIONS.MESSAGES, id, { set: { nextAttemptAt: new Date(Date.now() - 1).toISOString() } });
      await dispatchDue();
    }
    const m = await getMessage(id);
    assert.equal(m.status, 'failed');
    assert.equal(m.attempts, 5);
    assert.ok(m.providerPayload, 'operator can retry after fixing the cause');
  });

  await bothBackends(t, 'permanent errors fail at once and drop the payload', async (backend) => {
    const { id } = await queued(backend, { kind: 'permanent', code: '131026' });
    assert.equal((await dispatchDue()).failed, 1);
    const m = await getMessage(id);
    assert.equal(m.status, 'failed');
    assert.equal(m.providerPayload, undefined);
    await assert.rejects(retryMessage(id, SENDER, { reason: 'try again' }), (e) => e.status === 409);
  });

  await bothBackends(t, 'ambiguous timeouts are never auto-resent; operator retry needs a reason', async (backend) => {
    const { provider, id } = await queued(backend, { kind: 'ambiguous', code: 'TIMEOUT' });
    assert.equal((await dispatchDue()).ambiguous, 1);
    assert.equal((await getMessage(id)).status, 'ambiguous');
    await dispatchDue();
    assert.equal(provider.sent.length, 0, 'no automatic resend');
    await assert.rejects(retryMessage(id, SENDER, { reason: '' }), (e) => e.field === 'reason');
    await retryMessage(id, SENDER, { reason: 'Customer confirmed not received' });
    await dispatchDue();
    assert.equal((await getMessage(id)).status, 'accepted');
    assert.equal(provider.sent.length, 1);
  });

  await bothBackends(t, 'auth errors pause dispatch without burning attempts', async (backend) => {
    const { provider, id } = await queued(backend, { kind: 'auth', code: '190' });
    assert.equal((await dispatchDue()).paused, 1);
    const m = await getMessage(id);
    assert.equal(m.status, 'queued');
    assert.equal(m.attempts, 0);
    assert.equal(dispatcherStats().paused, true);
    await updateById(WA_COLLECTIONS.MESSAGES, id, { set: { nextAttemptAt: new Date(Date.now() - 1).toISOString() } });
    assert.ok((await dispatchDue()).pausedUntil, 'paused: nothing claimed');
    resumeDispatcher();
    await dispatchDue();
    assert.equal((await getMessage(id)).status, 'accepted');
    assert.equal(provider.sent.length, 1);
  });

  await bothBackends(t, 'expired lease → ambiguous; a late provider success still resolves it', async (backend) => {
    const { id } = await queued(backend);
    await updateById(WA_COLLECTIONS.MESSAGES, id, {
      set: { status: 'sending', leaseOwner: 'dead-worker', leaseUntil: new Date(Date.now() - 1000).toISOString() },
    });
    assert.equal(await recoverExpiredLeases(), 1);
    const m = await getMessage(id);
    assert.equal(m.status, 'ambiguous');
    assert.equal(m.lastError.code, 'LEASE_EXPIRED');
  });

  await bothBackends(t, 'lease recovered mid-send, then Meta accepts → resolved to accepted', async (backend) => {
    const { provider, id } = await queued(backend);
    // While the provider call is in flight, the lease expires and another worker recovers it.
    provider.failNext({
      op: 'sendMessage',
      run: async () => {
        await updateById(WA_COLLECTIONS.MESSAGES, id, { set: { leaseUntil: new Date(Date.now() - 1000).toISOString() } });
        assert.equal(await recoverExpiredLeases(), 1);
        assert.equal((await getMessage(id)).status, 'ambiguous');
      },
    });
    await dispatchDue();
    const m = await getMessage(id);
    assert.equal(m.status, 'accepted', 'the real outcome wins over the recovery guess');
    assert.equal(m.wamid, provider.sent[0].wamid);
  });

  await bothBackends(t, 'system callers from other modules use the same engine', async (backend) => {
    const { provider } = await freshWorld(backend);
    const r = await sendMessage({
      to: { phone: '9123456780' },
      type: 'template',
      template: { name: 'hello_world', language: 'en_US', params: [] },
      purpose: 'transactional',
      sourceModule: 'camp-one',
      sourceRef: 'CAMP-000123',
      idempotencyKey: 'camp:CAMP-000123:welcome',
      actor: SYSTEM_ACTOR,
      allowExternal: true,
      attestation: { basis: 'contractual_engagement', evidence: 'Camp coordinator onboarding' },
    });
    assert.equal(r.message.status, 'queued');
    assert.equal(r.message.createdByName, 'System');
    await dispatchDue();
    assert.equal(provider.sent.length, 1);
    const replay = await sendMessage({
      to: { phone: '9123456780' },
      type: 'template',
      template: { name: 'hello_world', language: 'en_US', params: [] },
      purpose: 'transactional',
      sourceModule: 'camp-one',
      sourceRef: 'CAMP-000123',
      idempotencyKey: 'camp:CAMP-000123:welcome',
      actor: SYSTEM_ACTOR,
      allowExternal: true,
      attestation: { basis: 'contractual_engagement', evidence: 'Camp coordinator onboarding' },
    });
    assert.equal(replay.created, false, 'job re-run cannot double-send');
  });
});

test('a person under a Service Provider', async (t) => {
  await bothBackends(t, 'is known by name, without the provider being linked to their number', async (backend) => {
    await freshWorld(backend);
    await seedContact({
      name: 'Kumar', contact: '9800000000', resourceType: 'Service Provider',
      providerEmployees: [{ id: 'w1', name: 'Ravi Sharma', mobile: '9822200000' }],
    });
    const { message, blocked } = await sendMessage(templateSend({ to: { phone: '9822200000' } }));
    assert.equal(blocked, false);
    assert.equal(message.recipientName, 'Ravi Sharma');
    assert.equal(message.recipientSource, 'directory');
    assert.equal(message.contactId, null);

    const stranger = await sendMessage(templateSend({ to: { phone: '9822299999' } }));
    assert.equal(stranger.blocked, true, 'numbers nobody has saved still need permission');
  });
});
