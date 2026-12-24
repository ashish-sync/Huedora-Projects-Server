/**
 * Outbox dispatcher (ADR-003 / ADR-004).
 *
 * - Claims due `queued` messages with a lease (status → sending, leaseOwner, leaseUntil).
 * - Sends through the provider; success → accepted (+ wamid) and reconciles orphan statuses.
 * - retryable / rate_limited → back to queued with exponential backoff + jitter.
 * - ambiguous (timeout after send) → `ambiguous`, never re-sent automatically.
 * - auth → requeue without spending an attempt and open the circuit breaker.
 * - Expired leases (crash mid-send) are recovered as `ambiguous` for the same reason.
 */
import crypto from 'crypto';
import { LIMITS, MESSAGE_STATUS, WA_COLLECTIONS } from '../whatsapp.constants.js';
import { countWhere, transition, updateById } from '../whatsapp.atomic.js';
import { getWhatsAppProvider } from '../provider/index.js';
import { personaliseCard, uploadPayloadFile } from './outboundFile.js';
import { MARKETING_OPT_OUT_CODES, toProviderError } from '../provider/errors.js';
import { getWhatsAppConfig } from '../whatsapp.config.js';
import { waAudit } from '../whatsapp.audit.js';

const WORKER_ID = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
const AUTH_PAUSE_MS = 5 * 60 * 1000;
const RATE_PAUSE_MS = 60 * 1000;
const RATE_PAUSE_THRESHOLD = 5;

const state = {
  pausedUntil: 0,
  pauseReason: '',
  consecutiveRateLimits: 0,
  lastRunAt: null,
  lastError: '',
  totals: { claimed: 0, accepted: 0, retried: 0, failed: 0, ambiguous: 0 },
};

let draining = false;
let rerun = false;
let hooks = { onAccepted: null, onMarketingOptOut: null };

/** Wire post-accept hook (webhook module reconciles orphan statuses) without an import cycle. */
export function setDispatcherHooks(next = {}) {
  hooks = { ...hooks, ...next };
}

export function dispatcherStats() {
  return {
    workerId: WORKER_ID,
    paused: state.pausedUntil > Date.now(),
    pausedUntil: state.pausedUntil ? new Date(state.pausedUntil).toISOString() : null,
    pauseReason: state.pausedUntil > Date.now() ? state.pauseReason : '',
    lastRunAt: state.lastRunAt,
    lastError: state.lastError,
    totals: { ...state.totals },
  };
}

export function resetDispatcherForTests() {
  state.pausedUntil = 0;
  state.pauseReason = '';
  state.consecutiveRateLimits = 0;
  state.lastError = '';
  state.totals = { claimed: 0, accepted: 0, retried: 0, failed: 0, ambiguous: 0 };
  draining = false;
  rerun = false;
}

export function resumeDispatcher() {
  state.pausedUntil = 0;
  state.pauseReason = '';
  state.consecutiveRateLimits = 0;
}

function pause(ms, reason) {
  state.pausedUntil = Math.max(state.pausedUntil, Date.now() + ms);
  state.pauseReason = reason;
}

/** Exponential backoff with ±20 % jitter. Rate limits start at 30 s, others at 2 s; cap 15 min. */
export function backoffMs(attempt, kind, random = Math.random) {
  const base = kind === 'rate_limited' ? 30_000 : 2_000;
  const raw = Math.min(15 * 60_000, base * 2 ** Math.max(0, attempt - 1));
  return Math.round(raw * (0.8 + random() * 0.4));
}

function errorInfo(err) {
  return {
    kind: err.kind,
    code: err.code,
    message: String(err.message || '').slice(0, 500),
    at: new Date().toISOString(),
  };
}

/** Recover rows stuck in `sending` past their lease (process died mid-send). */
export async function recoverExpiredLeases(now = new Date()) {
  const nowIso = now.toISOString();
  let recovered = 0;
  for (let i = 0; i < 50; i += 1) {
    const row = await transition(
      WA_COLLECTIONS.MESSAGES,
      { status: MESSAGE_STATUS.SENDING, leaseUntil: { $lt: nowIso } },
      {
        set: {
          status: MESSAGE_STATUS.AMBIGUOUS,
          'statusTimes.ambiguous': nowIso,
          lastError: {
            kind: 'ambiguous',
            code: 'LEASE_EXPIRED',
            message: 'Dispatcher stopped while sending; Meta may or may not have accepted the message',
            at: nowIso,
          },
        },
        unset: ['leaseOwner', 'leaseUntil'],
      },
    );
    if (!row) break;
    recovered += 1;
    state.totals.ambiguous += 1;
  }
  return recovered;
}

async function claimNext(now = new Date()) {
  const nowIso = now.toISOString();
  return transition(
    WA_COLLECTIONS.MESSAGES,
    { status: MESSAGE_STATUS.QUEUED, nextAttemptAt: { $lte: nowIso } },
    {
      set: {
        status: MESSAGE_STATUS.SENDING,
        leaseOwner: WORKER_ID,
        leaseUntil: new Date(now.getTime() + LIMITS.LEASE_MS).toISOString(),
        'statusTimes.sending': nowIso,
      },
      inc: { attempts: 1 },
    },
    { sort: { nextAttemptAt: 1, createdAt: 1 } },
  );
}

async function onSuccess(msg, result) {
  const nowIso = new Date().toISOString();
  const update = {
    set: {
      status: MESSAGE_STATUS.ACCEPTED,
      wamid: result.wamid,
      'statusTimes.accepted': nowIso,
      lastError: null,
    },
    // Data minimisation: the provider payload (phone + params) is no longer needed.
    unset: ['leaseOwner', 'leaseUntil', 'providerPayload'],
  };
  let saved = await transition(
    WA_COLLECTIONS.MESSAGES,
    { _id: msg._id, status: MESSAGE_STATUS.SENDING, leaseOwner: WORKER_ID },
    update,
  );
  if (!saved) {
    // Lease expired and recovery marked it ambiguous meanwhile — Meta did accept it, so resolve.
    saved = await transition(
      WA_COLLECTIONS.MESSAGES,
      { _id: msg._id, status: MESSAGE_STATUS.AMBIGUOUS },
      update,
    );
  }
  state.totals.accepted += 1;
  state.consecutiveRateLimits = 0;
  if (saved && typeof hooks.onAccepted === 'function') {
    try {
      await hooks.onAccepted(saved);
    } catch (err) {
      console.error('[whatsapp] orphan reconcile failed:', err?.message || err);
    }
  }
  return saved;
}

async function release(msg, set, unset = []) {
  return transition(
    WA_COLLECTIONS.MESSAGES,
    { _id: msg._id, status: MESSAGE_STATUS.SENDING, leaseOwner: WORKER_ID },
    { set, unset: ['leaseOwner', 'leaseUntil', ...unset] },
  );
}

async function onFailure(msg, rawErr) {
  const err = toProviderError(rawErr);
  const info = errorInfo(err);
  const nowIso = info.at;
  state.lastError = `${err.kind}:${err.code}`;

  if (err.kind === 'auth') {
    pause(AUTH_PAUSE_MS, `Meta rejected our credentials (${err.code}). Check WHATSAPP_ACCESS_TOKEN.`);
    // Not the message's fault: do not burn an attempt.
    await release(msg, {
      status: MESSAGE_STATUS.QUEUED,
      nextAttemptAt: new Date(Date.now() + AUTH_PAUSE_MS).toISOString(),
      attempts: Math.max(0, (msg.attempts || 1) - 1),
      lastError: info,
    });
    await waAudit({
      action: 'WHATSAPP.DISPATCH.PAUSED',
      entityType: 'whatsapp_message',
      entityId: msg._id,
      result: 'FAILURE',
      message: state.pauseReason,
    });
    return 'paused';
  }

  if (err.kind === 'retryable' || err.kind === 'rate_limited') {
    if (err.kind === 'rate_limited') {
      state.consecutiveRateLimits += 1;
      if (state.consecutiveRateLimits >= RATE_PAUSE_THRESHOLD) {
        pause(RATE_PAUSE_MS, 'Meta is rate limiting this number; dispatch paused briefly');
      }
    }
    const attempts = msg.attempts || 1;
    if (attempts < (msg.maxAttempts || LIMITS.MAX_SEND_ATTEMPTS)) {
      await release(msg, {
        status: MESSAGE_STATUS.QUEUED,
        nextAttemptAt: new Date(Date.now() + backoffMs(attempts, err.kind)).toISOString(),
        lastError: info,
      });
      state.totals.retried += 1;
      return 'retry';
    }
  }

  if (err.kind === 'ambiguous') {
    await release(msg, { status: MESSAGE_STATUS.AMBIGUOUS, 'statusTimes.ambiguous': nowIso, lastError: info });
    state.totals.ambiguous += 1;
    console.warn(`[whatsapp] ambiguous send ${msg._id} to ${msg.phoneMasked || 'recipient'}: ${info.message}`);
    return 'ambiguous';
  }

  // Permanent errors drop the payload (it can never succeed); exhausted transient errors keep it
  // so an operator can retry once the cause is fixed.
  await release(
    msg,
    { status: MESSAGE_STATUS.FAILED, 'statusTimes.failed': nowIso, lastError: info },
    err.kind === 'permanent' ? ['providerPayload'] : [],
  );
  state.totals.failed += 1;
  if (MARKETING_OPT_OUT_CODES.has(err.code) && typeof hooks.onMarketingOptOut === 'function') {
    await hooks.onMarketingOptOut(msg).catch(() => {});
  }
  return 'failed';
}

export async function deliver(msg) {
  const provider = getWhatsAppProvider();
  try {
    let payload = msg.providerPayload;
    if (payload.upload) payload = await uploadPayloadFile(provider, payload);
    else if (payload.card) payload = await personaliseCard(provider, payload);
    const result = await provider.sendMessage(payload);
    await onSuccess(msg, result);
    return 'accepted';
  } catch (err) {
    return onFailure(msg, err);
  }
}

/**
 * Drain due messages once. Safe to call concurrently (re-entrancy guarded) and from several
 * processes (leases). Returns per-run counts.
 */
export async function dispatchDue({ limit } = {}) {
  if (draining) {
    rerun = true;
    return { skipped: true };
  }
  draining = true;
  const cfg = getWhatsAppConfig();
  const max = limit || cfg.dispatchBatch;
  const outcome = { claimed: 0, accepted: 0, retry: 0, failed: 0, ambiguous: 0, paused: 0, recovered: 0 };
  try {
    state.lastRunAt = new Date().toISOString();
    outcome.recovered = await recoverExpiredLeases();
    if (state.pausedUntil > Date.now()) return { ...outcome, pausedUntil: new Date(state.pausedUntil).toISOString() };

    let remaining = max;
    while (remaining > 0 && state.pausedUntil <= Date.now()) {
      const batch = [];
      const size = Math.min(remaining, cfg.dispatchConcurrency);
      for (let i = 0; i < size; i += 1) {
        const msg = await claimNext();
        if (!msg) break;
        batch.push(msg);
      }
      if (!batch.length) break;
      remaining -= batch.length;
      outcome.claimed += batch.length;
      state.totals.claimed += batch.length;
      // One person's messages go out one after another, so page 2 never arrives before page 1.
      const people = [...new Set(batch.map((m) => m.conversationId))];
      await Promise.all(people.map(async (id) => {
        for (const m of batch.filter((b) => b.conversationId === id)) {
          const r = await deliver(m);
          outcome[r] = (outcome[r] || 0) + 1;
        }
      }));
    }
    return outcome;
  } catch (err) {
    state.lastError = String(err?.message || err).slice(0, 200);
    console.error('[whatsapp] dispatch failed:', err?.message || err);
    return { ...outcome, error: state.lastError };
  } finally {
    draining = false;
    if (rerun) {
      rerun = false;
      setImmediate(() => void dispatchDue());
    }
  }
}

/** Ask for an immediate drain (after enqueue) without blocking the caller. */
export function kickDispatcher() {
  if (!getWhatsAppConfig().autoKick) return;
  setImmediate(() => void dispatchDue());
}

/** Operator retry of an ambiguous/failed message (audited by the caller). */
export async function requeueMessage(messageId, { nowIso = new Date().toISOString() } = {}) {
  return updateById(
    WA_COLLECTIONS.MESSAGES,
    messageId,
    {
      set: { status: MESSAGE_STATUS.QUEUED, nextAttemptAt: nowIso, 'statusTimes.requeued': nowIso },
      unset: ['leaseOwner', 'leaseUntil'],
    },
    { status: { $in: [MESSAGE_STATUS.AMBIGUOUS, MESSAGE_STATUS.FAILED] }, providerPayload: { $exists: true } },
  );
}

export async function countByStatus() {
  const statuses = Object.values(MESSAGE_STATUS);
  const out = {};
  for (const s of statuses) {
    out[s] = await countWhere(WA_COLLECTIONS.MESSAGES, { status: s, direction: 'outbound' });
  }
  return out;
}
