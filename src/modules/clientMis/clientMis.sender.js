/**
 * Sends the client MIS emails: on their days and times, or when an admin asks.
 * The emails go through the Email Centre queue, which tries each one three times.
 */
import { AppError } from '../../utils/helpers.js';
import { formatDateTime } from '../../utils/dateFormat.js';
import { isValidEmail } from '../../utils/identityNormalize.js';
import {
  getEmailCenterSettings,
  isEmailTransportConfigured,
  processEmailQueue,
  queueEmail,
  sendNow,
} from '../emailCenter/emailCenter.service.js';
import { FONT, emailHtml, escapeHtml, headingHtml, paragraphHtml } from '../emailCenter/emailLayout.js';
import { notifyEvent } from '../notifications/notifyEvent.js';
import { User } from '../users/user.model.js';
import { ClientMisRun, ClientMisSchedule } from './clientMis.model.js';
import { programmesLabel } from './clientMis.report.js';
import { cancelWaiting, createRun, isLiveSite, runsOf, withOutcomes } from './clientMis.runs.js';
import { latestSlot } from './clientMis.schedule.js';
import { ALERT_TO, BCC, audit, buildAll, checkSettings, describeAll, findSchedule, plain } from './clientMis.service.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TICK_MS = MINUTE;
/** An MIS is sent late, for example after a restart, up to this long after its time. Later than that it is missed. */
const LATE_LIMIT_MS = 12 * HOUR;
/** An email still waiting after this long is given up, so yesterday's MIS never arrives after today's. */
const EMAIL_EXPIRES_MS = 6 * HOUR;
const MAX_PREPARE_ATTEMPTS = 3;
const PREPARE_RETRY_MS = 5 * MINUTE;
/** A run still "preparing" after this long was cut off by a restart and is picked up again. */
const PREPARE_STUCK_MS = 10 * MINUTE;
const ALERT_RETRY_MS = 15 * MINUTE;
const ALERT_GIVE_UP_MS = 24 * HOUR;

const inFuture = (ms) => new Date(Date.now() + ms).toISOString();
const nowIso = () => inFuture(0);
const reasonOf = (error) => String(error?.message || error).slice(0, 300);
const invalid = (message, code = 'VALIDATION_ERROR') => new AppError(message, 400, code);
const alertNow = () => ({ alert: 'pending', alertNextAt: nowIso() });

/** One problem with one MIS must not stop the others. */
async function forEachSafely(rows, what, fn) {
  for (const row of rows) {
    try {
      await fn(row);
    } catch (error) {
      console.error(`[client-mis] ${what} failed:`, reasonOf(error));
    }
  }
}

function practiceNote({ to, cc }) {
  return [
    'Practice copy: only the live site sends to clients.',
    `There it would go to: ${to.join(', ')}.`,
    cc.length ? `CC: ${cc.join(', ')}.` : '',
  ].filter(Boolean).join(' ');
}

/** A scheduled MIS is made early and leaves on time; anything else waits from now. */
function heldUntilFor(run, hold) {
  const now = Date.now();
  if (run.kind === 'scheduled' && hold.mis) {
    const slot = Date.parse(run.slotAt);
    return new Date(slot > now ? slot : now + hold.mis * MINUTE).toISOString();
  }
  return run.kind !== 'scheduled' && hold.direct ? inFuture(hold.direct * MINUTE) : null;
}

const after = (iso, ms) => new Date(Date.parse(iso || nowIso()) + ms).toISOString();

/** Puts one email of a run in the queue and returns what the run remembers about it. */
async function queueOne(run, settings, { key, to, cc, programmes, mis }, heldUntil) {
  const entry = { key, to, cc, programmes: programmesLabel(programmes), campCount: mis.campCount, status: 'waiting', error: '' };
  // A correction always goes out: the wrong one is already with the client.
  if (!mis.campCount && settings.whenEmpty === 'skip' && !run.correctionOf) return { ...entry, status: 'skipped' };
  const practice = Boolean(run.practiceTo);
  const subject = run.correctionNote ? `Correction: ${mis.subject}` : mis.subject;
  try {
    const { deliveryId, reason } = await queueEmail({
      triggerCode: 'client-mis',
      to: practice ? [run.practiceTo] : to,
      cc: practice ? [] : cc,
      bcc: practice ? [] : [BCC],
      fromName: settings.fromName,
      replyTo: settings.replyTo,
      subject: practice ? `[Practice] ${subject}` : subject,
      html: mis.html,
      text: mis.text,
      attachments: mis.attachments,
      dedupeKey: `client-mis:${run._id}:${key}`,
      heldUntil,
      inReplyTo: run.inReplyTo,
      expiresAt: after(heldUntil, EMAIL_EXPIRES_MS),
      meta: { source: 'client-mis', runId: run._id, ...(run.correctionOf ? { correctionOf: run.correctionOf } : {}) },
    });
    if (reason === 'rule_off') throw invalid('Client MIS emails are turned off in Email Centre > Notification rules');
    return { ...entry, deliveryId: String(deliveryId) };
  } catch (error) {
    // Wrong in itself, such as a file that is too large: the other programmes still go out.
    if (error instanceof AppError) return { ...entry, status: 'failed', error: reasonOf(error) };
    throw error;
  }
}

/** Builds the emails of a run and queues them. Safe to repeat: an email already queued is left alone. */
async function prepare(run) {
  const schedule = await ClientMisSchedule.findOne({ _id: run.scheduleId, isDeleted: false });
  if (!schedule || (run.kind === 'scheduled' && schedule.status !== 'active')) {
    Object.assign(run, { status: 'cancelled', finishedAt: nowIso(), error: 'Paused or deleted before it was sent' });
    await run.save();
    return;
  }
  const checked = await checkSettings(plain(schedule));
  const noteFor = (email) => [run.correctionNote, run.practiceTo ? practiceNote(email) : ''].filter(Boolean).join(' ');
  const all = await buildAll(checked, { now: new Date(run.slotAt), noteFor });
  const emails = all.emails
    .filter((email) => email.to.length && (!run.onlyKey || email.key === run.onlyKey))
    .map((email) => withoutPeople(email, run.skipPeople || []))
    .filter((email) => email.to.length);
  if (!emails.length) {
    throw invalid(run.onlyKey
      ? 'This programme no longer has anyone to send to'
      : 'Nobody to send to. Add a SPOC email in Client Master, or a To address on the MIS');
  }
  Object.assign(run, {
    periodLabel: all.periodLabel, campCount: all.campCount, unsentCamps: all.unsentCamps, withoutSpoc: all.withoutSpoc,
  });
  const heldUntil = heldUntilFor(run, (await getEmailCenterSettings()).hold);
  for (const email of emails) {
    if (run.emails.some((entry) => entry.key === email.key)) continue;
    run.emails = [...run.emails, await queueOne(run, checked.settings, email, heldUntil)];
    await run.save();
  }
  Object.assign(run, { status: 'sending', error: '' });
  await run.save({ clearKeys: ['error'] });
  if (run.kind !== 'scheduled') return;
  await reportUnsentCamps(run, schedule);
  if (heldUntil > nowIso()) {
    await tellWaiting(run, schedule, heldUntil).catch((error) => console.error('[client-mis] waiting alert failed:', reasonOf(error)));
  }
}

/** Leaves out people who already have the right email. */
function withoutPeople(email, skip) {
  const left = (list) => list.filter((one) => !skip.includes(one));
  const [to, cc] = [left(email.to), left(email.cc)];
  return to.length ? { ...email, to, cc } : { ...email, to: cc, cc: [] };
}

/** Tells whoever turned it on that there is time to check it. */
async function tellWaiting(run, schedule, heldUntil) {
  const person = await User.findOne({ email: schedule.activatedByEmail, isDeleted: false });
  const waiting = run.emails.filter((email) => email.status === 'waiting').length;
  if (!person || !waiting) return;
  await notifyEvent({
    type: 'CLIENT_MIS_WAITING',
    title: `Client MIS ready to check: ${run.clientName}`,
    body: `${waiting} ${waiting === 1 ? 'email leaves' : 'emails leave'} at ${formatDateTime(heldUntil)}. To check or stop it, open Email Centre > Activity.`,
    entityType: 'email_delivery',
    entityId: run.emails.find((email) => email.deliveryId)?.deliveryId || null,
    recipients: [String(person._id)],
    includeWatchers: false,
    group: false,
  });
}

/** Camps that reach nobody are worth one alert, not one a day: again only when the list of programmes changes. */
async function reportUnsentCamps(run, schedule) {
  const gap = run.unsentCamps ? run.withoutSpoc.join(', ') || 'not in Client Master' : 'none';
  if (gap === (schedule.gapAlerted || 'none')) return;
  await ClientMisSchedule.updateOne({ _id: schedule._id }, { $set: { gapAlerted: gap } });
  if (!run.unsentCamps) return;
  Object.assign(run, alertNow());
  await run.save();
}

async function fail(run, error, { alert }) {
  Object.assign(run, { status: 'failed', error: reasonOf(error), finishedAt: nowIso(), ...(alert ? alertNow() : {}) });
  await run.save();
}

async function prepareWithRetry(run) {
  run.attempts = Number(run.attempts || 0) + 1;
  run.nextTryAt = inFuture(PREPARE_STUCK_MS);
  await run.save();
  try {
    await prepare(run);
  } catch (error) {
    // Wrong settings stay wrong; a database hiccup may not.
    if (error instanceof AppError || run.attempts >= MAX_PREPARE_ATTEMPTS) {
      await fail(run, error, { alert: true });
      return;
    }
    Object.assign(run, { error: reasonOf(error), nextTryAt: inFuture(PREPARE_RETRY_MS) });
    await run.save();
  }
}

/** Starts early by the time it is held, so it still leaves at its own time. */
async function startIfDue(schedule, now, holdMs) {
  const slot = latestSlot(schedule, new Date(now.getTime() + holdMs));
  if (!slot || !schedule.startsAfter || slot.at.toISOString() <= schedule.startsAfter) return;
  // One run per schedule and day, however often this is checked and whatever the time is changed to.
  const _id = `${schedule._id}:${slot.date}`;
  if (await ClientMisRun.findOne({ _id })) return;
  const missed = now - slot.at > LATE_LIMIT_MS
    ? { status: 'missed', error: `The server was not running at ${formatDateTime(slot.at)}`, finishedAt: nowIso(), ...alertNow() }
    : {};
  await createRun({
    _id,
    scheduleId: String(schedule._id),
    clientName: schedule.clientName,
    slotAt: slot.at.toISOString(),
    practiceTo: isLiveSite() ? '' : schedule.activatedByEmail,
    ...missed,
  });
}

/** Writes down the result of each run whose emails have all been dealt with. */
async function closeIfDone({ run, emails, status }) {
  if (status === 'sending') return;
  const problem = emails.some((email) => ['failed', 'unknown'].includes(email.status) || (email.status === 'sent' && email.error));
  Object.assign(run, { emails, status, finishedAt: nowIso(), ...(problem ? alertNow() : {}) });
  await run.save();
}

function problemsOf(run) {
  return [
    run.error,
    ...run.emails
      .filter((email) => email.error && email.status !== 'cancelled')
      .map((email) => `${email.programmes} (${email.to.join(', ')}): ${email.error}`),
    run.unsentCamps
      ? `${run.unsentCamps} of ${run.campCount} camps reached nobody. No SPOC email: ${run.withoutSpoc.join(', ') || 'programme not in Client Master'}`
      : '',
  ].filter(Boolean);
}

/** In the app too, in case email itself is the problem. */
async function alertInApp(title, items) {
  const person = await User.findOne({ email: ALERT_TO, isDeleted: false });
  if (!person) return;
  await notifyEvent({
    type: 'CLIENT_MIS_PROBLEM',
    title,
    body: items.map((item) => `${item.title}: ${item.problems[0] || ''}`).join(' | ').slice(0, 500),
    recipients: [String(person._id)],
    group: false,
  });
}

/** One email to Tylo about everything that went wrong since the last one. */
async function sendAlerts() {
  const due = nowIso();
  const runs = (await ClientMisRun.find({ alert: 'pending' })).filter((run) => run.alertNextAt <= due);
  if (!runs.length) return;
  const items = runs.map((run) => ({ title: `${run.clientName}, ${formatDateTime(run.slotAt)}`, problems: problemsOf(run) }));
  const title = runs.length === 1 ? `Client MIS problem: ${runs[0].clientName}` : `Client MIS problems: ${runs.length}`;
  const closing = 'Open Email Centre > Client MIS > Sending history to see each email and send it again.';
  if (runs.some((run) => !run.alertAttempts)) {
    await alertInApp(title, items).catch((error) => console.error('[client-mis] in-app alert failed:', reasonOf(error)));
  }
  let sent = false;
  try {
    const block = ({ title: heading, problems }) =>
      `${headingHtml(escapeHtml(heading))}<ul style="${FONT}margin:0;padding-left:20px;">${problems.map((p) => `<li style="margin-bottom:6px;">${escapeHtml(p)}</li>`).join('')}</ul>`;
    await sendNow({
      to: ALERT_TO,
      subject: `${isLiveSite() ? '' : '[Practice] '}${title}`,
      html: emailHtml({
        title: escapeHtml(title),
        line: 'Needs attention',
        moduleName: 'Client MIS',
        attention: true,
        body: [paragraphHtml('Hello,'), paragraphHtml(escapeHtml(closing)), ...items.map(block)].join(''),
      }),
      text: [...items.map((item) => [item.title, ...item.problems.map((p) => `- ${p}`)].join('\n')), closing].join('\n\n'),
    });
    sent = true;
  } catch (error) {
    console.error('[client-mis] alert email failed:', reasonOf(error));
  }
  await forEachSafely(runs, 'saving the alert', async (run) => {
    const tooOld = Date.now() - Date.parse(run.finishedAt || run.startedAt) > ALERT_GIVE_UP_MS;
    run.alertAttempts = Number(run.alertAttempts || 0) + 1;
    run.alert = sent ? 'sent' : (tooOld && 'gave_up') || 'pending';
    run.alertNextAt = inFuture(ALERT_RETRY_MS);
    await run.save();
  });
}

let ticking = false;

/** Runs every minute: starts what is due, picks up what was cut off, and reports problems. */
export async function runClientMisTick({ now = new Date() } = {}) {
  if (ticking) return;
  ticking = true;
  try {
    const active = await ClientMisSchedule.find({ status: 'active', isDeleted: false });
    const holdMs = (await getEmailCenterSettings()).hold.mis * MINUTE;
    await forEachSafely(active, 'starting', (schedule) => startIfDue(schedule, now, holdMs));
    const preparing = (await ClientMisRun.find({ status: 'preparing' })).filter((run) => run.nextTryAt <= nowIso());
    await forEachSafely(preparing, 'preparing', prepareWithRetry);
    await forEachSafely(await withOutcomes(await ClientMisRun.find({ status: 'sending' })), 'closing', closeIfDone);
    await sendAlerts();
  } finally {
    ticking = false;
  }
}

let timer = null;

export function startClientMisSender() {
  if (timer) return;
  const tick = () => runClientMisTick().catch((error) => console.error('[client-mis] check failed:', reasonOf(error)));
  timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  setTimeout(tick, 25_000).unref?.();
}

/** Everything that must be right before clients may get this MIS. */
async function checkReady(row) {
  await checkSettings(plain(row));
  if (!row.lastTestAt) throw invalid('Send yourself a test first and check it. A changed MIS needs a new test.', 'TEST_FIRST');
  const [described] = await describeAll([row]);
  if (!described.emails.length) throw invalid(described.warnings[0] || 'Nobody would receive this');
  if (!isEmailTransportConfigured()) throw invalid('Email is not set up on this server yet. See Email Centre > Settings.', 'EMAIL_NOT_CONFIGURED');
  if (!(await getEmailCenterSettings()).enabled) throw invalid('Email sending is turned off. Turn it on in Email Centre > Settings first.', 'EMAIL_DISABLED');
}

function actorEmail(req) {
  const email = String(req.user?.email || '').trim().toLowerCase();
  if (!isValidEmail(email)) throw invalid('Your login has no valid email address');
  return email;
}

/** Turns automatic sending on or off. */
export async function setStatus(req) {
  const row = await findSchedule(req.params.id);
  const { status } = req.body || {};
  if (!['active', 'paused'].includes(status)) throw invalid('Choose on or off');
  const before = { status: row.status };
  if (status === 'active' && row.status !== 'active') {
    await checkReady(row);
    // A time that had already passed when it was turned on is not sent.
    Object.assign(row, { activatedByEmail: actorEmail(req), startsAfter: nowIso() });
  }
  Object.assign(row, { status, updatedBy: req.user?._id || null });
  await row.save();
  if (status === 'paused') await cancelWaiting(row._id, { actor: req.user, reason: 'Client MIS paused' });
  await audit(req, status === 'active' ? 'ACTIVATE' : 'PAUSE', row, { before, after: { status } });
  return (await describeAll([row]))[0];
}

/** `fields` are extra values for the run, such as what it corrects. */
export async function startNow(req, row, { kind, idPart, onlyKey = '', fields = {} }) {
  await checkReady(row);
  const by = actorEmail(req);
  const latest = await runsOf(row._id);
  if (latest.some((run) => ['preparing', 'sending'].includes(run.status))) {
    throw new AppError('Some emails of this MIS are still waiting or being sent. Open Sending history to send or cancel them first.', 409, 'MIS_SENDING');
  }
  const at = nowIso();
  const _id = `${row._id}:${idPart}:${at.slice(0, 16)}`;
  const started = await createRun({
    _id,
    kind,
    onlyKey,
    scheduleId: String(row._id),
    clientName: row.clientName,
    slotAt: at,
    attempts: 1,
    nextTryAt: inFuture(PREPARE_STUCK_MS),
    startedByEmail: by,
    practiceTo: isLiveSite() ? '' : by,
    ...fields,
  });
  if (!started) throw new AppError('This was sent less than a minute ago', 409, 'MIS_SENDING');
  const run = await ClientMisRun.findOne({ _id });
  try {
    await prepare(run);
  } catch (error) {
    await fail(run, error, { alert: false });
    throw error instanceof AppError ? error : new AppError(`The MIS was not sent: ${reasonOf(error)}`, 502, 'MIS_SEND_FAILED');
  }
  await audit(req, { retry: 'SEND_AGAIN', correction: 'CORRECT' }[kind] || 'SEND_NOW', row, {
    after: { emails: run.emails.length, campCount: run.campCount, practice: Boolean(run.practiceTo) },
  });
  processEmailQueue({ limit: 10 }).catch((error) => console.error('[client-mis] queue failed:', reasonOf(error)));
  return {
    emails: run.emails.filter((email) => email.status === 'waiting').length,
    heldUntil: heldUntilFor(run, (await getEmailCenterSettings()).hold),
    practiceTo: run.practiceTo,
    periodLabel: run.periodLabel,
  };
}

export async function sendToClient(req) {
  return startNow(req, await findSchedule(req.params.id), { kind: 'manual', idPart: 'now' });
}

/** Sends one failed email again, or the whole MIS when none of it was made. It is made afresh, up to today. */
export async function sendAgain(req) {
  const row = await findSchedule(req.params.id);
  const run = (await runsOf(row._id)).find((one) => one._id === req.body?.runId);
  if (!run) throw new AppError('This sending is no longer in the history', 404, 'NOT_FOUND');
  const key = String(req.body?.key || '');
  const allowed = key
    ? ['failed', 'unknown', 'cancelled'].includes(run.emails.find((email) => email.key === key)?.status)
    : ['failed', 'missed'].includes(run.status) && !run.emails.length;
  if (!allowed) throw invalid('Only an email that was not sent can be sent again');
  return startNow(req, row, { kind: 'retry', idPart: `again:${key || 'all'}`, onlyKey: key });
}

export async function history(req) {
  return runsOf((await findSchedule(req.params.id))._id);
}
