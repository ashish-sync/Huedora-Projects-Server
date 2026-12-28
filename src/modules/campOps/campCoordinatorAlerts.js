/**
 * Tells the coordinators of a camp when it needs them. Every alert shows in Tylo One; urgent ones
 * also go on WhatsApp, to the phone number on the coordinator's own user account.
 *
 * Who: the users assigned to the client in Client Master, or the Admins when nobody is.
 * The sweep finds what can be seen on the camps themselves. Alerts that start from a reply or from
 * feedback call sendCoordinatorAlert directly. Off unless CAMP_ONE_MESSAGES_ENABLED=true.
 */
import { env } from '../../config/env.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { Notification } from '../notifications/notification.model.js';
import { notifyUser } from '../notifications/notifyEvent.js';
import { NOTIFICATION_PRIORITIES } from '../notifications/notificationCatalog.js';
import { User } from '../users/user.model.js';
import { whatsapp } from '../whatsapp/index.js';
import { normalizePhone } from '../whatsapp/phone.js';
import { isCampSuperAdmin } from './campOps.auth.js';
import { backoutText, isBackoutOpen } from './campHcwBackout.js';
import { resolveCoordinatorStakeholders } from './campOps.coordinatorNotify.js';
import { isCampExecutedForPayout, isExecutionClosedOut, resolveInTimeSelfieUrl } from './campOps.lifecycle.js';
import { onlyMessaged } from './campOnePilot.js';
import { lowRatingsForDoctors } from './campFeedback.js';
import { CampOpsCamp } from './campOps.model.js';
import {
  NOT_GIVEN, addDays, campDay, campStartMs, campTiming, contactOf, doctorOf, firstPhone, greetingParams, longDate, messageBody, oneLine,
} from './campMessageLayout.js';
import { istMinutesOfDay, istTodayIso } from './istTime.js';

export const COORDINATOR_ALERT_TYPE = 'CAMP_COORDINATOR_ALERT';

export const URGENT_TEMPLATE = Object.freeze({
  name: 'camp_needs_attention',
  language: 'en',
  paramCount: 9,
  hasLinkButton: true,
  body: messageBody({
    opening: 'A camp needs your attention now. Here are the details:',
    details: ['What Happened', 'Doctor', 'Clinic Date', 'Clinic Timing', 'HCW Name', 'HCW Number', 'Booking ID'],
    closing: 'Please open the camp and take action.',
  }),
});

/** What happened, and what the coordinator does about it. */
export const COORDINATOR_ALERTS = Object.freeze({
  contactMissing: { what: 'Contact number is missing', action: 'Add the contact person’s number.' },
  dateUnread: { what: 'Camp date could not be read from the booking', action: 'Enter the correct date, or confirm it. No messages go out until then.' },
  detailsMissing: { what: 'Camp details are missing', action: 'Complete them so the HCW can be told.' },
  noHcw: { what: 'No HCW assigned for this camp', action: 'Assign an HCW.', urgent: true },
  noInSelfie: { what: 'No In Selfie 15 minutes after the start', action: 'Call the HCW.', urgent: true },
  formMissing: { what: 'Activity Form still not submitted', action: 'Call the HCW.' },
  cannotAttend: { what: 'HCW cannot attend', action: 'Replace them, or confirm on the camp that they are still coming.', urgent: true },
  backoutUnsettled: { what: 'HCW cannot attend, and nothing is settled after 15 minutes', action: 'Help the coordinator replace them, or cancel the camp.', urgent: true, toManagers: true },
  runningLate: { what: 'HCW is running late', action: 'Call the HCW and tell the contact person.', urgent: true },
  cancelledLate: { what: 'Camp cancelled within 3 hours of its start', action: 'Phone the contact person and the HCW.', urgent: true },
  cancelledAfterStart: { what: 'Camp cancelled after its start time', action: 'Phone the contact person and the HCW. No WhatsApp message is sent to them.', urgent: true },
  confirmFeedback: { what: 'Confirm how this camp went', action: 'Open the camp and choose No problem or Had a problem by 12 noon on the day after the camp. The client’s feedback message depends on it.' },
  problemCamp: { what: 'This camp did not go as planned', action: 'Call the contact person now. They get an apology and a feedback request on the day after the camp.' },
  lowRatedDoctor: { what: 'This doctor’s last camp got a low rating', action: 'Choose the HCW with care, and call the doctor before the camp.' },
  lowRating: { what: 'Client gave a low rating', action: 'Call the client and put it right.', urgent: true, withManagers: true },
});

const SOURCE_MODULE = 'camp-one';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SWEEP_INTERVAL_MS = 5 * MINUTE;
/** Leaves time to finish or correct a booking before anyone is told. */
const SETTLE_MS = 5 * MINUTE;
/** Older events are never announced, so switching this on does not raise old camps. */
const MAX_AGE_MS = 24 * HOUR;
const SELFIE_AFTER_MS = 15 * MINUTE;
const SELFIE_UNTIL_MS = 2 * HOUR;
const LATE_CANCEL_MS = 3 * HOUR;
/** A back-out is alerted as it arrives; the sweep only repeats it in case that failed. */
const BACKOUT_RETRY_MS = 2 * MINUTE;
/** This close to the start, the reporting manager hears when nothing is settled. */
const ESCALATE_WITHIN_MS = 3 * HOUR;
const ESCALATE_AFTER_MS = 15 * MINUTE;
/** An HCW may back out just before the start, so it can still be raised a while after it. */
const ESCALATE_UNTIL_MS = 2 * HOUR;
/** IST minutes of the day. */
const NO_HCW_FROM = 11 * 60 + 30;
const DAY = { from: 6 * 60, until: 22 * 60 };
const FORM_FROM = 10 * 60;
/** Camps marked complete by 10 AM the next day are asked for feedback. */
const NOT_COMPLETED = { from: 9 * 60, until: 10 * 60 };
const MAX_CAMPS = 2000;

const SELECT = [
  'campId', 'clientId', 'clientName', 'doctorName', 'doctorCode', 'city', 'campDate', 'campDateUnconfirmed', 'startTime', 'startTimeMissing', 'endTime', 'campAddress', 'hospitalName', 'clinicName',
  'fieldPersonPhone', 'contactPersons', 'status', 'executionStatus', 'executorFormStatus', 'inTime', 'inTimeSelfieUrl', 'executionDocuments',
  'hcwContactId', 'hcwName', 'hcwContact', 'hcwAssignmentHistory', 'hcwBackout', 'cancelledAt', 'closedAt', 'closureSubReason', 'createdAt', 'updatedAt',
].join(' ');

const historyOf = (camp) => (Array.isArray(camp.hcwAssignmentHistory) ? camp.hcwAssignmentHistory : []);
const hasWorker = (camp) => Boolean(oneLine(camp.hcwContactId) || oneLine(camp.hcwName) || oneLine(camp.hcwContact));
const ageOf = (iso, now) => (Number.isFinite(Date.parse(iso || '')) ? now.getTime() - Date.parse(iso) : Infinity);
const isFresh = (iso, now) => ageOf(iso, now) >= SETTLE_MS && ageOf(iso, now) <= MAX_AGE_MS;

/** The worker on the camp; cancelling clears them, so then the last one who had it. */
function workerOf(camp) {
  if (hasWorker(camp)) return { name: oneLine(camp.hcwName), phone: oneLine(camp.hcwContact) };
  const last = ['cancelled', 'rejected'].includes(camp.status) ? historyOf(camp).at(-1) : null;
  return last ? { name: oneLine(last.hcwName), phone: oneLine(last.hcwContact) } : null;
}

function cancelAlert(camp, now) {
  // The contact person is not told about a refused duplicate, so there is nobody to phone.
  if (camp.campDateUnconfirmed || (camp.status === 'rejected' && camp.closureSubReason === 'duplicate_request')) return null;
  if (ageOf(camp.updatedAt, now) > MAX_AGE_MS || campDay(camp) < addDays(istTodayIso(now), -1)) return null;
  const closed = camp.closedAt || camp.cancelledAt;
  const at = Date.parse(closed || '');
  if (Number.isNaN(at)) return null;
  const start = campStartMs(camp);
  if (oneLine(camp.inTime) || resolveInTimeSelfieUrl(camp)) return { event: 'cancelledAfterStart', what: 'Camp cancelled after the HCW’s In Selfie', ref: closed };
  // Without a start time, a cancellation on the camp day may already be too late to stop the trip.
  if (start == null) {
    return istTodayIso(new Date(at)) === campDay(camp) ? { event: 'cancelledLate', what: 'Camp cancelled on the camp day', ref: closed } : null;
  }
  if (at >= start) return { event: 'cancelledAfterStart', ref: closed };
  return start - at <= LATE_CANCEL_MS ? { event: 'cancelledLate', ref: closed } : null;
}

function backoutAlerts(camp, now) {
  if (!isBackoutOpen(camp) || oneLine(camp.inTime) || resolveInTimeSelfieUrl(camp)) return [];
  const start = campStartMs(camp);
  const today = istTodayIso(now);
  // Without a start time, the whole camp day counts as close.
  const left = start == null ? null : start - now.getTime();
  if (left == null ? campDay(camp) < today : left < -ESCALATE_UNTIL_MS) return [];
  const { at } = camp.hcwBackout;
  const age = ageOf(at, now);
  const isClose = left == null ? campDay(camp) === today : left <= ESCALATE_WITHIN_MS;
  return [
    ...(age >= BACKOUT_RETRY_MS && age <= MAX_AGE_MS ? [{ event: 'cannotAttend', what: backoutText(camp.hcwBackout), ref: at }] : []),
    ...(isClose && age >= ESCALATE_AFTER_MS ? [{ event: 'backoutUnsettled', ref: at }] : []),
  ];
}

/** The alerts this camp needs now: `event`, and `ref`, which makes a new one of the same kind. Pure. */
export function dueCoordinatorAlerts(camp, now = new Date()) {
  if (['cancelled', 'rejected'].includes(camp.status)) return [cancelAlert(camp, now)].filter(Boolean);

  const out = backoutAlerts(camp, now);
  const minutes = istMinutesOfDay(now);
  const today = istTodayIso(now);
  const day = campDay(camp);
  const start = campStartMs(camp);
  const upcoming = !day || day > today || (day === today && (start == null || start > now.getTime()));
  const daytime = minutes >= DAY.from && minutes < DAY.until;
  const worker = workerOf(camp);

  const booked = upcoming && daytime && isFresh(camp.createdAt, now);
  const contact = contactOf(camp);
  if (booked && !contact.phone) {
    out.push({ event: 'contactMissing', ref: '', ...(contact.written ? { what: 'Contact number is not a valid mobile number' } : {}) });
  }
  if (camp.campDateUnconfirmed) return booked ? [...out, { event: 'dateUnread', ref: '' }] : out;
  const assignedAt = historyOf(camp).find((entry) => !entry.endedAt)?.assignedAt;
  if (upcoming && daytime && worker && isFresh(assignedAt, now)) {
    const missing = [
      ['doctor', doctorOf(camp)], ['date', day], ['address', oneLine(camp.campAddress || camp.hospitalName || camp.clinicName)],
      ['HCW mobile number', firstPhone(camp.hcwContact)],
    ].filter(([, value]) => !value).map(([label]) => label);
    if (missing.length) out.push({ event: 'detailsMissing', what: `Missing on this camp: ${missing.join(', ')}`, ref: assignedAt });
  }
  const isDue = (day === addDays(today, 1) && minutes >= NO_HCW_FROM) || day === today;
  if (upcoming && daytime && isDue && !worker && ageOf(camp.createdAt, now) >= SETTLE_MS) out.push({ event: 'noHcw', ref: day });

  if (worker && !isExecutionClosedOut(camp.executionStatus) && !isCampExecutedForPayout(camp) && camp.executorFormStatus !== 'submitted') {
    const late = start == null ? -1 : now.getTime() - start;
    if (late >= SELFIE_AFTER_MS && late <= SELFIE_UNTIL_MS && !oneLine(camp.inTime) && !resolveInTimeSelfieUrl(camp)) {
      out.push({ event: 'noInSelfie', ref: `${day}|${camp.startTime}` });
    }
    if (day === addDays(today, -1) && minutes >= FORM_FROM && minutes < DAY.until) out.push({ event: 'formMissing', ref: day });
  }
  return out;
}

/** `toManagers`: only the coordinators' reporting managers; `withManagers`: both. Super Admins when there is nobody else. */
async function recipientsFor(camp, { toManagers = false, withManagers = false } = {}) {
  const { coordinators, managers } = await resolveCoordinatorStakeholders(camp.clientId, camp);
  const people = withManagers
    ? [...new Map([...coordinators, ...managers].map((user) => [String(user._id), user])).values()]
    : (toManagers ? managers : coordinators);
  if (people.length) return people;
  return (await User.find({ isDeleted: false, isActive: true })).filter((user) => isCampSuperAdmin(user));
}

/**
 * Tells each coordinator once per event and `ref`; safe to repeat.
 * @param {{ camp: object, event: keyof typeof COORDINATOR_ALERTS, what?: string, ref?: string, now?: Date }} input
 */
export async function sendCoordinatorAlert({ camp, event, what, ref = '', now = new Date() }) {
  const alert = COORDINATOR_ALERTS[event];
  if (!alert) throw new Error(`Unknown coordinator alert: ${event}`);
  const happened = oneLine(what || alert.what);
  const campRef = String(camp._id);
  const eventKey = ['coordinator', event, campRef, ref].join('|');
  const recipients = await recipientsFor(camp, alert);
  const result = { notified: 0, queued: 0, blocked: 0, noPhone: 0 };

  const told = new Set((await Notification.find({ type: COORDINATOR_ALERT_TYPE, entityId: camp._id }))
    .filter((row) => row.meta?.eventKey === eventKey).map((row) => String(row.userId)));
  const doctor = doctorOf(camp);
  // An unread date is only a guess, so it is not shown as the camp's date.
  const date = camp.campDateUnconfirmed ? 'Date to be confirmed' : longDate(campDay(camp));
  for (const user of recipients) {
    if (told.has(String(user._id))) continue;
    await notifyUser(user._id, {
      type: COORDINATOR_ALERT_TYPE,
      title: `${camp.campId || 'Camp'}: ${happened}`,
      body: [doctor && `Dr. ${doctor}`, date, campTiming(camp)].filter(Boolean).join(', ') + `. ${alert.action}`,
      entityType: 'camp_ops_camp',
      entityId: camp._id,
      priority: alert.urgent ? NOTIFICATION_PRIORITIES.CRITICAL : NOTIFICATION_PRIORITIES.IMPORTANT,
      module: 'camp',
      group: false,
      meta: { eventKey, event },
    });
    result.notified += 1;
  }

  // Checked before sending: a refused message is recorded as final and would not be tried again.
  if (!alert.urgent || !(await whatsapp.isTemplateReady(URGENT_TEMPLATE))) return result;
  const worker = workerOf(camp);
  const details = [
    happened, doctor ? `Dr. ${doctor}` : NOT_GIVEN, date || NOT_GIVEN, campTiming(camp),
    worker ? worker.name || NOT_GIVEN : 'Not assigned', worker ? worker.phone || NOT_GIVEN : 'Not assigned', oneLine(camp.campId) || NOT_GIVEN,
  ];
  const sentTo = new Set();
  for (const user of recipients) {
    const phone = normalizePhone(user.phone);
    if (!phone) { result.noPhone += 1; continue; }
    if (sentTo.has(phone)) continue;
    sentTo.add(phone);
    const idempotencyKey = `${eventKey}|${phone}`;
    if (await whatsapp.findSystemMessage({ sourceModule: SOURCE_MODULE, idempotencyKey })) continue;
    const { created, blocked } = await whatsapp.sendMessage({
      actor: { type: 'system' },
      idempotencyKey,
      to: { phone },
      type: 'template',
      purpose: 'transactional',
      template: {
        name: URGENT_TEMPLATE.name,
        language: URGENT_TEMPLATE.language,
        params: [...greetingParams(user.fullName, now), ...details],
        buttonUrl: `${primaryClientOrigin()}/camp-one/manage/${campRef}/edit`,
      },
      attestation: { basis: 'contractual_engagement', evidence: 'Tylo One user responsible for this camp’s client' },
      allowExternal: true,
      sourceModule: SOURCE_MODULE,
      sourceRef: campRef,
    });
    if (created) result[blocked ? 'blocked' : 'queued'] += 1;
  }
  return result;
}

/** 9 AM: one alert for each coordinator, with how many of their camps from yesterday are not marked complete. */
async function alertNotCompleted(camps, now) {
  const minutes = istMinutesOfDay(now);
  if (minutes < NOT_COMPLETED.from || minutes >= NOT_COMPLETED.until) return 0;
  const day = addDays(istTodayIso(now), -1);
  const open = camps.filter((camp) => campDay(camp) === day && !camp.campDateUnconfirmed
    && !['executed', 'cancelled', 'rejected'].includes(camp.status) && !isExecutionClosedOut(camp.executionStatus));
  const perUser = new Map();
  const peopleOf = new Map();
  for (const camp of open) {
    const client = String(camp.clientId || '');
    if (!peopleOf.has(client)) peopleOf.set(client, await recipientsFor(camp));
    for (const user of peopleOf.get(client)) {
      const id = String(user._id);
      perUser.set(id, [...(perUser.get(id) || []), camp]);
    }
  }
  if (!perUser.size) return 0;
  const eventKey = `coordinator|notCompleted|${day}`;
  const told = new Set((await Notification.find({ type: COORDINATOR_ALERT_TYPE, createdAt: { $gte: new Date(now.getTime() - 2 * HOUR).toISOString() } }))
    .filter((row) => row.meta?.eventKey === eventKey).map((row) => String(row.userId)));
  let notified = 0;
  for (const [userId, list] of perUser) {
    if (told.has(userId)) continue;
    const ids = list.map((camp) => oneLine(camp.campId)).filter(Boolean);
    const more = ids.length > 5 ? ` and ${ids.length - 5} more` : '';
    await notifyUser(userId, {
      type: COORDINATOR_ALERT_TYPE,
      title: list.length === 1 ? '1 camp from yesterday is not marked complete' : `${list.length} camps from yesterday are not marked complete`,
      body: `Mark ${list.length === 1 ? 'it' : 'them'} complete by 10 AM so the client is asked for feedback. ${ids.slice(0, 5).join(', ')}${more}`.trim(),
      priority: NOTIFICATION_PRIORITIES.IMPORTANT,
      module: 'camp',
      group: false,
      meta: { eventKey, event: 'notCompleted', deepLinkHint: 'camp_manage', campDate: day },
    });
    notified += 1;
  }
  return notified;
}

/** Camps just booked for a doctor whose latest feedback was low, or whose low feedback just came in. */
async function lowRatedDoctorAlerts(camps, now) {
  const minutes = istMinutesOfDay(now);
  if (minutes < DAY.from || minutes >= DAY.until) return [];
  const upcoming = camps.filter((camp) => {
    const start = campStartMs(camp);
    return start == null ? campDay(camp) >= istTodayIso(now) : start > now.getTime();
  });
  const low = await lowRatingsForDoctors(upcoming);
  return upcoming.map((camp) => ({ camp, last: low.get(String(camp._id)) }))
    .filter(({ camp, last }) => last && (isFresh(camp.createdAt, now) || isFresh(last.submittedAt, now)))
    .map(({ camp, last }) => ({ camp, event: 'lowRatedDoctor', what: `Doctor’s last camp ${last.campId} got a low rating: ${last.what}`, ref: last.feedbackId }));
}

let running = false;

/** @param {{ now?: Date, enabled?: boolean }} [opts] */
export async function runCoordinatorAlertSweep({ now = new Date(), enabled = env.campOneMessagesEnabled } = {}) {
  if (!enabled) return { skipped: 'off' };
  if (running) return { skipped: 'already_running' };
  running = true;
  try {
    const today = istTodayIso(now);
    const since = new Date(now.getTime() - MAX_AGE_MS).toISOString();
    const find = async (filter) => (await CampOpsCamp.find({ isDeleted: false, ...filter })
      .select(SELECT).limit(MAX_CAMPS).maxTime(8000)).map((row) => (row.toObject ? row.toObject() : row));
    const camps = [
      ...await find({ campDate: { $gte: addDays(today, -1), $lt: addDays(today, 2) } }),
      ...await find({ updatedAt: { $gte: since } }),
    ];
    const result = { notified: 0, queued: 0, blocked: 0, noPhone: 0, failed: 0 };
    const mine = onlyMessaged([...new Map(camps.map((c) => [String(c._id), c])).values()]);
    // One failing never stops the others.
    const attempt = async (what, work) => {
      try {
        return await work();
      } catch (err) {
        result.failed += 1;
        console.error(`[coordinator-alerts] ${what} not sent:`, err?.code || err?.message);
        return null;
      }
    };
    const due = [
      ...mine.flatMap((camp) => dueCoordinatorAlerts(camp, now).map((alert) => ({ camp, ...alert }))),
      ...(await attempt('low rated doctors', () => lowRatedDoctorAlerts(mine, now)) || []),
    ];
    for (const alert of due) {
      const sent = await attempt(`${alert.event} for ${alert.camp.campId || alert.camp._id}`, () => sendCoordinatorAlert({ now, ...alert }));
      for (const key of Object.keys(sent || {})) result[key] += sent[key];
    }
    result.notified += await attempt('camps not marked complete', () => alertNotCompleted(mine, now)) || 0;
    return result;
  } finally {
    running = false;
  }
}

export function startCoordinatorAlerts() {
  if (!env.campOneMessagesEnabled) return false;
  const run = () => runCoordinatorAlertSweep()
    .then((r) => {
      if (r.notified || r.queued || r.blocked || r.failed) {
        console.log(`[coordinator-alerts] in app=${r.notified} whatsapp=${r.queued} blocked=${r.blocked} no phone=${r.noPhone} failed=${r.failed}`);
      }
    })
    .catch((err) => console.error('[coordinator-alerts] sweep failed:', err?.message || err));
  setTimeout(run, 90_000).unref?.();
  setInterval(run, SWEEP_INTERVAL_MS).unref?.();
  console.log('[coordinator-alerts] camp alerts to coordinators are on');
  return true;
}
