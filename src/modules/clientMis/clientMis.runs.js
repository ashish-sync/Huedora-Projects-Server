/** What happened to each MIS that went out: one run per sending, with one entry per email. */
import { env } from '../../config/env.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { insertDocumentOnce } from '../../store/persistence.js';
import { EmailDelivery } from '../emailCenter/emailCenter.model.js';
import { NO_MORE_ATTEMPTS, cancelQueuedEmails } from '../emailCenter/emailCenter.service.js';
import { CLIENT_MIS_RUNS, ClientMisRun } from './clientMis.model.js';

/** "Sending" for longer than this means the server stopped in the middle of it. */
const STUCK_MS = 15 * 60_000;
const HISTORY_SIZE = 30;

/** Only the live site may email clients. Anywhere else an MIS goes to the person who turned it on or sent it. */
export function isLiveSite() {
  return env.nodeEnv === 'production' && !/\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(primaryClientOrigin());
}

/** Starts a run. False when this `_id` already ran, so one MIS can never go out twice for the same day. */
export async function createRun(fields) {
  const now = new Date().toISOString();
  return insertDocumentOnce(CLIENT_MIS_RUNS, {
    kind: 'scheduled',
    status: 'preparing',
    attempts: 0,
    nextTryAt: now,
    startedAt: now,
    finishedAt: null,
    startedByEmail: '',
    /** Gets every email instead of the client when this is not the live site. */
    practiceTo: '',
    periodLabel: '',
    campCount: 0,
    unsentCamps: 0,
    withoutSpoc: [],
    onlyKey: '',
    emails: [],
    error: '',
    /** '' | pending | sent | gave_up: the email to Tylo about a problem. */
    alert: '',
    alertAttempts: 0,
    alertNextAt: null,
    createdAt: now,
    updatedAt: now,
    ...fields,
  });
}

function emailOutcome(entry, delivery) {
  if (entry.status !== 'waiting') return entry;
  if (delivery?.status === 'sent') {
    const refused = (delivery.rejected || []).filter((email) => [...delivery.to, ...delivery.cc].includes(email));
    const reached = delivery.to.some((email) => !refused.includes(email));
    return {
      ...entry,
      status: reached ? 'sent' : 'failed',
      sentAt: delivery.sentAt,
      error: refused.length ? `The mail server refused ${refused.join(', ')}` : '',
    };
  }
  if (!delivery || delivery.isDeleted) return { ...entry, status: 'cancelled', error: 'Taken back before it was sent' };
  if (delivery.status === 'failed' && delivery.nextAttemptAt === NO_MORE_ATTEMPTS) {
    return { ...entry, status: 'failed', error: delivery.lastError || 'Not sent' };
  }
  if (delivery.status === 'sending' && Date.now() - Date.parse(delivery.claimedAt) > STUCK_MS) {
    return { ...entry, status: 'unknown', error: 'The server restarted while sending this. It may or may not have arrived.' };
  }
  return { ...entry, error: delivery.lastError ? `Trying again. ${delivery.lastError}` : '' };
}

function runStatus(emails) {
  const has = (...statuses) => emails.some((email) => statuses.includes(email.status));
  if (has('waiting')) return 'sending';
  if (!has('failed', 'unknown', 'cancelled')) return has('sent') ? 'sent' : 'skipped';
  if (has('sent')) return 'partial';
  if (has('unknown')) return 'unknown';
  return has('failed') ? 'failed' : 'cancelled';
}

/** The runs with the latest result of each email, read from the email queue. Saves nothing. */
export async function withOutcomes(runs) {
  const ids = runs
    .filter((run) => run.status === 'sending')
    .flatMap((run) => run.emails.map((email) => email.deliveryId))
    .filter(Boolean);
  const deliveries = ids.length ? await EmailDelivery.find({ _id: { $in: ids } }) : [];
  const byId = new Map(deliveries.map((row) => [String(row._id), row]));
  return runs.map((run) => {
    if (run.status !== 'sending') return { run, emails: run.emails || [], status: run.status };
    const emails = run.emails.map((email) => emailOutcome(email, byId.get(String(email.deliveryId))));
    return { run, emails, status: runStatus(emails) };
  });
}

function present({ run, emails, status }) {
  return {
    _id: run._id,
    kind: run.kind,
    status,
    startedAt: run.startedAt,
    startedByEmail: run.startedByEmail,
    practiceTo: run.practiceTo,
    periodLabel: run.periodLabel,
    campCount: run.campCount,
    unsentCamps: run.unsentCamps,
    withoutSpoc: run.withoutSpoc || [],
    error: run.error || '',
    emails: emails.map(({ key, to, cc, programmes, campCount, status: result, sentAt = null, error = '' }) => ({
      key, to, cc, programmes, campCount, status: result, sentAt, error,
    })),
  };
}

/** Latest first. */
export async function runsOf(scheduleId, limit = HISTORY_SIZE) {
  const runs = await ClientMisRun.find({ scheduleId: String(scheduleId) }).sort({ startedAt: -1 }).limit(limit);
  return (await withOutcomes(runs)).map(present);
}

/** Takes back what has not left yet, when an MIS is paused or deleted. */
export async function cancelWaiting(scheduleId, { actor, reason }) {
  const runs = await ClientMisRun.find({ scheduleId: String(scheduleId), status: 'sending' });
  const ids = runs.flatMap((run) => run.emails.map((email) => email.deliveryId)).filter(Boolean);
  return cancelQueuedEmails(ids, { actor, reason });
}
