/**
 * Webhook inbox (ADR-005): persist raw event → ack → process idempotently.
 *
 * Dedupe layers:
 *  1. raw body hash  → exact Meta retries are stored once;
 *  2. inbound wamid  → each customer message is stored once;
 *  3. status event   → (wamid, status, timestamp, error) stored once;
 *  4. forward-only status rank → replays/out-of-order statuses never move a message backwards.
 */
import crypto from 'crypto';
import {
  DIRECTION,
  LIMITS,
  MESSAGE_STATUS,
  PURPOSE,
  WA_COLLECTIONS,
  WEBHOOK_EVENT_STATUS,
} from '../whatsapp.constants.js';
import {
  countWhere,
  findById,
  findMany,
  findOneWhere,
  insertIfAbsent,
  transition,
  updateById,
} from '../whatsapp.atomic.js';
import { getWhatsAppConfig } from '../whatsapp.config.js';
import { getSettings } from '../whatsapp.model.js';
import { normalizePhone, sha256Hex } from '../phone.js';
import {
  changeUserId, contactPhoneLabel, getWaContact, linkUserId, recordOptIn, recordOptOut, resolveInboundContact,
} from '../contacts.service.js';
import { ensureConversation, touchInbound } from '../conversations.service.js';
import { applyTemplateStatusUpdate } from '../templates.service.js';
import { inboundMessageId } from '../messages.service.js';
import { waAudit } from '../whatsapp.audit.js';
import { sendMessage } from '../engine/messagingEngine.js';
import { handledByModule } from './replyHandlers.js';
import { refreshTemplatesSoon } from '../engine/upkeep.js';
import { getWhatsAppProvider } from '../provider/index.js';
import { parseWebhookPayload } from './parse.js';

const SYSTEM = { type: 'system' };
const PROCESS_LEASE_MS = 60_000;
const ORPHAN_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const WORKER_ID = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

let campIngestHandler = null;

/** Tests can replace the camp-ingest forwarder. */
export function setCampIngestHandlerForTests(fn) {
  campIngestHandler = fn;
}

export function webhookEventId(rawBody) {
  return `whe_${sha256Hex(rawBody).slice(0, 40)}`;
}

export async function persistWebhookEvent(rawBody, payload) {
  const nowIso = new Date().toISOString();
  const { inserted, doc } = await insertIfAbsent(WA_COLLECTIONS.WEBHOOK_EVENTS, {
    _id: webhookEventId(rawBody),
    status: WEBHOOK_EVENT_STATUS.RECEIVED,
    payload,
    receivedAt: nowIso,
    attempts: 0,
    nextAttemptAt: nowIso,
    lastError: '',
    summary: null,
  });
  return { id: doc._id, inserted };
}

// ── statuses ────────────────────────────────────────────────────────────────

const ALLOWED_FROM = {
  sent: ['sending', 'ambiguous', 'accepted'],
  delivered: ['sending', 'ambiguous', 'accepted', 'sent'],
  read: ['sending', 'ambiguous', 'accepted', 'sent', 'delivered'],
  failed: ['sending', 'ambiguous', 'accepted', 'sent'],
};

function statusEventId(ev) {
  const code = ev.errors?.[0]?.code || '';
  return `wme_${sha256Hex(`${ev.wamid}|${ev.status}|${ev.at}|${code}`).slice(0, 40)}`;
}

/** Apply one stored status event to its message. Returns false when the message is unknown. */
export async function applyStatusEvent(ev) {
  const msg = await findOneWhere(WA_COLLECTIONS.MESSAGES, { wamid: ev.wamid });
  if (!msg) return false;
  if (ev.recipientUserId && msg.waContactId) await linkUserId(await getWaContact(msg.waContactId), ev.recipientUserId);
  if (msg.direction === DIRECTION.OUTBOUND && ALLOWED_FROM[ev.status]) {
    const timeKey = `statusTimes.${ev.status}`;
    const set = { status: ev.status, [timeKey]: ev.at };
    if (ev.pricing) set.pricing = ev.pricing;
    if (ev.status === MESSAGE_STATUS.FAILED) {
      const e = ev.errors?.[0] || {};
      set.lastError = { kind: 'permanent', code: e.code || '', message: e.message || e.title || 'Delivery failed', at: ev.at };
    }
    const moved = await transition(
      WA_COLLECTIONS.MESSAGES,
      { _id: msg._id, status: { $in: ALLOWED_FROM[ev.status] } },
      { set, unset: ['leaseOwner', 'leaseUntil'] },
    );
    if (!moved) {
      // Lower rank than current (e.g. `delivered` after `read`): keep the timestamp only.
      const extra = { [timeKey]: ev.at };
      await transition(WA_COLLECTIONS.MESSAGES, { _id: msg._id, [timeKey]: { $exists: false } }, { set: extra });
      if (ev.pricing && !msg.pricing) await updateById(WA_COLLECTIONS.MESSAGES, msg._id, { set: { pricing: ev.pricing } });
    }
    if (ev.status === MESSAGE_STATUS.FAILED && ev.errors?.some((e) => e.code === '131050') && msg.waContactId) {
      await recordOptOut({
        waContactId: msg.waContactId,
        source: 'meta_131050',
        reason: 'Meta reported the user stopped marketing messages',
        purposeOnly: PURPOSE.MARKETING,
      });
    }
  }
  await updateById(WA_COLLECTIONS.MESSAGE_EVENTS, ev._id, { set: { orphan: false, appliedAt: new Date().toISOString() } });
  return true;
}

export async function handleStatus(st) {
  const eventDoc = {
    _id: statusEventId(st),
    kind: 'status',
    wamid: st.wamid,
    status: st.status,
    at: st.at,
    recipientUserId: st.recipientUserId,
    pricing: st.pricing,
    conversation: st.conversation,
    errors: st.errors,
    orphan: true,
  };
  const { inserted, doc } = await insertIfAbsent(WA_COLLECTIONS.MESSAGE_EVENTS, eventDoc);
  if (!inserted && !doc.orphan) return 'duplicate';
  const applied = await applyStatusEvent(doc);
  return applied ? 'applied' : 'orphan';
}

/** Called by the dispatcher right after a wamid is stored (status webhook may have raced it). */
export async function reconcileOrphansForWamid(wamid) {
  if (!wamid) return 0;
  const { data } = await findMany(
    WA_COLLECTIONS.MESSAGE_EVENTS,
    { wamid, orphan: true },
    { sort: { at: 1 }, limit: 20, withTotal: false },
  );
  let n = 0;
  for (const ev of data) if (await applyStatusEvent(ev)) n += 1;
  return n;
}

/** Periodic sweep: retry orphans; give up (unmatched) after 7 days. */
export async function sweepOrphanStatuses({ limit = 50 } = {}) {
  const { data } = await findMany(
    WA_COLLECTIONS.MESSAGE_EVENTS,
    { orphan: true },
    { sort: { createdAt: 1 }, limit, withTotal: false },
  );
  let applied = 0;
  let expired = 0;
  for (const ev of data) {
    if (await applyStatusEvent(ev)) applied += 1;
    else if (Date.now() - Date.parse(ev.createdAt) > ORPHAN_EXPIRY_MS) {
      await updateById(WA_COLLECTIONS.MESSAGE_EVENTS, ev._id, { set: { orphan: false, unmatched: true } });
      expired += 1;
    }
  }
  return { scanned: data.length, applied, expired };
}

// ── inbound messages ────────────────────────────────────────────────────────

function normalizeKeyword(text) {
  return String(text || '').trim().toLowerCase().replace(/[.!?\s]+$/g, '').replace(/\s+/g, ' ');
}

async function forwardToCampIngest(ev) {
  const markerId = `campingest_${sha256Hex(ev.wamid).slice(0, 40)}`;
  if (await findById(WA_COLLECTIONS.MESSAGE_EVENTS, markerId)) return 'duplicate';
  if (ev.content.type === 'text' && ev.content.text) {
    const handler = campIngestHandler
      || (await import('../../campOps/communications/services/whatsappIngestService.js')).processWhatsAppMessage;
    await handler({ id: ev.wamid, from: ev.from, timestamp: String(Math.floor(Date.parse(ev.at) / 1000)), text: ev.content.text });
  }
  await insertIfAbsent(WA_COLLECTIONS.MESSAGE_EVENTS, { _id: markerId, kind: 'camp_ingest', wamid: ev.wamid, orphan: false });
  return 'camp_ingest';
}

/** STOP and START are always confirmed, so nobody has to wonder whether it worked. */
async function confirmConsent(ev, settings, waContact, text) {
  if (!settings.enabled) return;
  try {
    await sendMessage({
      actor: SYSTEM, idempotencyKey: `consent:${ev.wamid}`, to: { waContactId: waContact._id }, type: 'text', purpose: PURPOSE.SERVICE, text, sourceRef: 'consent',
    });
  } catch (err) {
    console.error('[whatsapp] STOP/START not confirmed:', err?.code || err?.message);
  }
}

export async function handleInbound(ev, settings) {
  const cfg = getWhatsAppConfig();
  if (cfg.campIngestPhoneNumberId && ev.phoneNumberId === cfg.campIngestPhoneNumberId) {
    return forwardToCampIngest(ev);
  }

  let waContact = await resolveInboundContact({
    phoneE164: normalizePhone(`+${ev.from}`) || String(ev.from).replace(/\D/g, ''), userId: ev.fromUserId,
  });
  const phoneE164 = waContact.phoneE164 || '';
  const phoneMasked = contactPhoneLabel(waContact);
  const conversation = await ensureConversation({ phoneNumberId: ev.phoneNumberId, waContactId: waContact._id });

  // Thread order: Meta timestamps have 1-second precision while outbound rows use server ms,
  // so a reply arriving in the same second would sort before our message. Use server receive
  // time for live events; keep Meta's time for delayed retries (> 60 s) so they land in history.
  const receivedAt = new Date().toISOString();
  const createdAt = Date.now() - Date.parse(ev.at) > 60_000 ? ev.at : receivedAt;

  const { inserted } = await insertIfAbsent(
    WA_COLLECTIONS.MESSAGES,
    {
      _id: inboundMessageId(ev.wamid),
      direction: DIRECTION.INBOUND,
      wamid: ev.wamid,
      conversationId: conversation._id,
      waContactId: waContact._id,
      phoneNumberId: ev.phoneNumberId,
      phoneMasked,
      type: ev.content.type,
      renderedBody: ev.content.text,
      inbound: {
        media: ev.content.media,
        interactive: ev.content.interactive,
        location: ev.content.location,
        reaction: ev.content.reaction,
        contacts: ev.content.contacts,
      },
      contextWamid: ev.contextWamid,
      status: MESSAGE_STATUS.RECEIVED,
      statusTimes: { received: receivedAt },
      providerTimestamp: ev.at,
      createdAt,
    },
    { uniqueBy: ['wamid'] },
  );
  if (!inserted) return 'duplicate';

  // Profile name and last inbound only move forward.
  waContact = (await transition(
    WA_COLLECTIONS.CONTACTS,
    { _id: waContact._id, $or: [{ lastInboundAt: null }, { lastInboundAt: { $lt: ev.at } }] },
    { set: { lastInboundAt: ev.at, ...(ev.profileName ? { profileName: ev.profileName.slice(0, 120) } : {}) } },
  )) || waContact;

  await touchInbound(conversation._id, { at: ev.at, wamid: ev.wamid, previewText: ev.content.text });

  let consentKeyword = false;
  const keyword = normalizeKeyword(ev.content.text);
  if (keyword && ['text', 'button', 'interactive'].includes(ev.content.type)) {
    const optOut = (settings.optOutKeywords || []).map(normalizeKeyword);
    const optIn = (settings.optInKeywords || []).map(normalizeKeyword);
    consentKeyword = optOut.includes(keyword) || (optIn.includes(keyword) && waContact.optedOut);
    if (optOut.includes(keyword) && !waContact.optedOut) {
      await recordOptOut({ waContactId: waContact._id, source: 'inbound_keyword', reason: `Keyword "${keyword}"` });
      await waAudit({
        action: 'WHATSAPP.CONSENT.OPT_OUT',
        actor: SYSTEM,
        entityType: 'whatsapp_contact',
        entityId: waContact._id,
        message: `Opted out by keyword from ${phoneMasked}`,
        source: 'API',
      });
      await confirmConsent(ev, settings, waContact, 'You will not get any more updates from Tylo Care on WhatsApp. You can still write to us here.\n\nSend *START* if you want updates again.');
    } else if (optIn.includes(keyword) && waContact.optedOut) {
      await recordOptIn({ waContactId: waContact._id, source: 'inbound_keyword', reason: `Keyword "${keyword}"` });
      await waAudit({
        action: 'WHATSAPP.CONSENT.OPT_IN',
        actor: SYSTEM,
        entityType: 'whatsapp_contact',
        entityId: waContact._id,
        message: `Opted back in by keyword from ${phoneMasked}`,
        source: 'API',
      });
      await confirmConsent(ev, settings, waContact, 'You will now get updates from Tylo Care on WhatsApp again.\n\nSend *STOP* at any time to stop them.');
    }
  }
  const handled = !consentKeyword && await handledByModule({
    type: ev.content.type, text: ev.content.text, contextWamid: ev.contextWamid, wamid: ev.wamid, phoneE164, waContactId: waContact._id,
    choice: ev.content.interactive?.id || '', conversation, senderName: waContact.displayName || waContact.profileName || phoneMasked, sendingOn: Boolean(settings.enabled),
  });
  if (!consentKeyword && !handled) {
    // The message is already stored for the team, so a failed answer must not fail the webhook.
    try {
      const { handleWhatsAppReply } = await import('../../zen/zen.whatsapp.js');
      const outcome = await handleWhatsAppReply({
        sendingOn: Boolean(settings.enabled),
        patientFormsAllowed: settings.patientFormsAllowed === true,
        contextWamid: ev.contextWamid,
        senderName: waContact.displayName || waContact.profileName || phoneMasked,
        wamid: ev.wamid,
        at: ev.at,
        // Sharing their number answers Zen's question, so Zen greets them as if they had just said hello.
        type: ev.numberShared ? 'text' : ev.content.type,
        input: ev.numberShared ? 'hi' : ev.content.text,
        choice: ev.content.interactive?.id || '',
        phoneE164,
        waContactId: waContact._id,
        conversation,
      });
      if (outcome === 'replied') {
        // Blue ticks: they can see it was read. Unread for the team stays as it is.
        getWhatsAppProvider().markRead(ev.wamid).catch((err) => console.warn('[whatsapp] markRead failed:', err?.message || err));
      }
    } catch (err) {
      console.error('[zen-whatsapp] reply not handled:', err?.code || err?.message);
    }
  }
  return 'stored';
}

// ── event processing ────────────────────────────────────────────────────────

export async function processPayload(payload) {
  const parsed = parseWebhookPayload(payload);
  const settings = await getSettings();
  const summary = { inbound: {}, statuses: {}, templates: 0, errors: parsed.errors.length, ignored: parsed.ignored };
  for (const change of parsed.userIdChanges) await changeUserId(change);
  for (const ev of parsed.inbound) {
    const r = await handleInbound(ev, settings);
    summary.inbound[r] = (summary.inbound[r] || 0) + 1;
  }
  for (const st of parsed.statuses) {
    const r = await handleStatus(st);
    summary.statuses[r] = (summary.statuses[r] || 0) + 1;
  }
  for (const t of parsed.templateUpdates) {
    await applyTemplateStatusUpdate(t.value);
    summary.templates += 1;
  }
  if (parsed.templatesChanged || parsed.templateUpdates.length) refreshTemplatesSoon();
  for (const e of parsed.errors) {
    console.warn(`[whatsapp] webhook error code=${e.code} ${e.title}`);
  }
  return summary;
}

function webhookBackoffMs(attempt) {
  return Math.min(60 * 60_000, 5_000 * 2 ** Math.max(0, attempt - 1));
}

async function claimEvent(filterExtra = {}) {
  const now = new Date();
  const nowIso = now.toISOString();
  return transition(
    WA_COLLECTIONS.WEBHOOK_EVENTS,
    {
      ...filterExtra,
      $or: [
        { status: { $in: [WEBHOOK_EVENT_STATUS.RECEIVED, WEBHOOK_EVENT_STATUS.FAILED] }, nextAttemptAt: { $lte: nowIso } },
        { status: WEBHOOK_EVENT_STATUS.PROCESSING, leaseUntil: { $lt: nowIso } },
      ],
    },
    {
      set: {
        status: WEBHOOK_EVENT_STATUS.PROCESSING,
        leaseOwner: WORKER_ID,
        leaseUntil: new Date(now.getTime() + PROCESS_LEASE_MS).toISOString(),
      },
      inc: { attempts: 1 },
    },
    { sort: { nextAttemptAt: 1 } },
  );
}

async function runClaimed(event) {
  try {
    const summary = await processPayload(event.payload);
    await updateById(WA_COLLECTIONS.WEBHOOK_EVENTS, event._id, {
      set: { status: WEBHOOK_EVENT_STATUS.PROCESSED, processedAt: new Date().toISOString(), summary, lastError: '' },
      unset: ['leaseOwner', 'leaseUntil'],
    });
    return 'processed';
  } catch (err) {
    const dead = (event.attempts || 1) >= LIMITS.WEBHOOK_MAX_ATTEMPTS;
    await updateById(WA_COLLECTIONS.WEBHOOK_EVENTS, event._id, {
      set: {
        status: dead ? WEBHOOK_EVENT_STATUS.DEAD : WEBHOOK_EVENT_STATUS.FAILED,
        lastError: String(err?.message || err).slice(0, 500),
        nextAttemptAt: new Date(Date.now() + webhookBackoffMs(event.attempts || 1)).toISOString(),
      },
      unset: ['leaseOwner', 'leaseUntil'],
    });
    console.error(`[whatsapp] webhook event ${event._id} ${dead ? 'dead' : 'failed'}:`, err?.message || err);
    return dead ? 'dead' : 'failed';
  }
}

/** Process one stored event now (right after ack). No-op if another worker holds it. */
export async function processWebhookEventById(id) {
  const event = await claimEvent({ _id: id });
  if (!event) return 'skipped';
  return runClaimed(event);
}

/** Crash recovery / retries: drain due events. */
export async function drainWebhookEvents({ limit = 20 } = {}) {
  const out = { processed: 0, failed: 0, dead: 0 };
  for (let i = 0; i < limit; i += 1) {
    const event = await claimEvent();
    if (!event) break;
    const r = await runClaimed(event);
    out[r] = (out[r] || 0) + 1;
  }
  return out;
}

export async function webhookStats() {
  const statuses = Object.values(WEBHOOK_EVENT_STATUS);
  const out = {};
  for (const s of statuses) out[s] = await countWhere(WA_COLLECTIONS.WEBHOOK_EVENTS, { status: s });
  return out;
}
