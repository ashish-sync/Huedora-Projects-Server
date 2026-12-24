/**
 * Automatic WhatsApp messages to the assigned HCW: camp details soon after assignment, a reminder
 * the evening before, changed details, cancellation, and an activity form still pending after the
 * camp. Off unless CAMP_WHATSAPP_ENABLED=true.
 *
 * A sweep reads the camps instead of hooking into each save, so every way of assigning a worker
 * (form, bulk, import) is covered. Repeat sweeps are safe: each message has a fixed idempotency key.
 *
 * Templates to create in Meta (category Utility, language en): see CAMP_WHATSAPP_TEMPLATES and
 * docs/whatsapp-centre/04-messages-for-approval.md. The number of values must match the approved template.
 */
import { env } from '../../config/env.js';
import { formatTime, formatWeekdayDate } from '../../utils/dateFormat.js';
import { formatDoctorName } from '../../utils/textFormat.js';
import { whatsapp } from '../whatsapp/index.js';
import { normalizePhone, sha256Hex } from '../whatsapp/phone.js';
import { CampOpsCamp, CampOpsClientMaster } from './campOps.model.js';
import { parseTimeToMinutes, resolveCampSchedule } from './campOps.helpers.js';
import { isCampExecutedForPayout, isExecutionClosedOut } from './campOps.lifecycle.js';
import { canMintExecutionActivityLink, createOrRefreshExecutionInvite } from './campExecute.service.js';
import { istMinutesOfDay, istTodayIso } from './istTime.js';

export const CAMP_WHATSAPP_TEMPLATES = Object.freeze({
  assigned: Object.freeze({
    name: 'camp_assigned',
    language: 'en',
    paramCount: 7,
    hasLinkButton: true,
    body: '*New Camp Assigned*\n*Programme:* {{1}}\n*Doctor Name:* Dr. {{2}}\n*Clinic Date:* {{3}}\n*Clinic Timing:* {{4}}\n*Clinic Address:* {{5}}\n*Contact Person:* {{6}}\n*Contact Number:* {{7}}\n\nIf you cannot attend, tap *Cannot attend* and your coordinator will be told.',
  }),
  reminder: Object.freeze({
    name: 'camp_reminder',
    language: 'en',
    paramCount: 5,
    hasLinkButton: true,
    body: '*Camp Reminder*\n*Doctor Name:* Dr. {{1}}\n*Clinic Date:* {{2}}\n*Clinic Timing:* {{3}}\n*Clinic Address:* {{4}}\n*Contact Number:* {{5}}\n\nPlease arrive on time. If you cannot attend, tap *Cannot attend* and your coordinator will be told.',
  }),
  dayPlan: Object.freeze({
    name: 'camp_day_plan',
    language: 'en',
    paramCount: 3,
    body: '*Your Camp Schedule*\n*Date:* {{1}}\n*Camps:* {{2}}\n*Schedule:* {{3}}\n\nPlease arrive on time. Tell your coordinator if you cannot attend any of them.',
  }),
  changed: Object.freeze({
    name: 'camp_changed',
    language: 'en',
    paramCount: 4,
    hasLinkButton: true,
    body: '*Camp Details Changed*\n*Doctor Name:* Dr. {{1}}\n*Clinic Date:* {{2}}\n*Clinic Timing:* {{3}}\n*Clinic Address:* {{4}}\n\nPlease follow these new details.',
  }),
  cancelled: Object.freeze({
    name: 'camp_cancelled',
    language: 'en',
    paramCount: 2,
    body: '*Camp Cancelled*\n*Doctor Name:* Dr. {{1}}\n*Clinic Date:* {{2}}\n\nPlease do not travel for this camp.',
  }),
  report: Object.freeze({
    name: 'camp_report_pending',
    language: 'en',
    paramCount: 2,
    hasLinkButton: true,
    body: '*Activity Form Pending*\n*Doctor Name:* Dr. {{1}}\n*Clinic Date:* {{2}}\n\nPlease fill in the form today.',
  }),
});

const SOURCE_MODULE = 'camp-one';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const SWEEP_INTERVAL_MS = 5 * MINUTE;
/** Leaves time to correct a mistake before the worker is told. */
const SETTLE_MS = 5 * MINUTE;
/** Older events are never announced, so switching this on does not message old camps. */
const MAX_AGE_MS = 24 * HOUR;
/** No reminder this soon after an assignment. */
const REMINDER_GAP_MS = 4 * HOUR;
/** A moved camp usually goes back to the same worker; wait before saying the old date is off. */
const RESCHEDULE_WAIT_MS = 30 * MINUTE;
/** The form is chased this long after the camp ends. */
const REPORT_AFTER_MS = 2 * HOUR;
/** IST minutes of the day. Changes and cancellations may go earlier and later: they save a trip. */
const HOURS = { from: 8 * 60, until: 21 * 60 };
const URGENT_HOURS = { from: 6 * 60, until: 22 * 60 };
const REMINDER_FROM = 17 * 60;
const MAX_CAMPS = 2000;

const SELECT = [
  'campId', 'clientId', 'clientName', 'campaignType', 'campaignName', 'fieldPersonName', 'fieldPersonPhone', 'contactPersons', 'doctorName', 'clinicName', 'hospitalName', 'campAddress', 'city', 'campDate', 'startTime', 'endTime',
  'durationHours', 'status', 'lifecycleStage', 'executionStatus', 'inTime', 'executorFormStatus', 'assignmentDecision',
  'assignmentStatus', 'hcwContactId', 'hcwName', 'hcwContact', 'hcwAssignmentHistory', 'hcwGapOverridePendingApproval', 'updatedAt',
].join(' ');

const text = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const campDay = (camp) => String(camp.campDate || '').slice(0, 10);
const within = ({ from, until }, minutes) => minutes >= from && minutes < until;
const historyOf = (camp) => (Array.isArray(camp.hcwAssignmentHistory) ? camp.hcwAssignmentHistory : []);
const openAssignment = (camp) => historyOf(camp).find((entry) => !entry.endedAt) || null;
const ageOf = (iso, now) => (Number.isFinite(Date.parse(iso || '')) ? now.getTime() - Date.parse(iso) : Infinity);

function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isUpcoming(day, startMinutes, now) {
  const today = istTodayIso(now);
  return startMinutes != null && (day > today || (day === today && startMinutes > istMinutesOfDay(now)));
}
const isCampUpcoming = (camp, now) => isUpcoming(campDay(camp), parseTimeToMinutes(camp.startTime), now);

function hasActiveWorker(camp) {
  return camp.status === 'approved'
    && !camp.hcwGapOverridePendingApproval
    && Boolean(text(camp.hcwContact))
    && canMintExecutionActivityLink(camp);
}

/** 'assigned', 'reminder' or null. Pure. */
export function dueCampMessage(camp, now = new Date()) {
  const minutes = istMinutesOfDay(now);
  if (!within(HOURS, minutes) || !hasActiveWorker(camp) || text(camp.inTime) || !isCampUpcoming(camp, now)) return null;
  const age = ageOf(openAssignment(camp)?.assignedAt, now);
  const isTomorrow = campDay(camp) === addDays(istTodayIso(now), 1);
  if (isTomorrow && minutes >= REMINDER_FROM && age >= REMINDER_GAP_MS) return 'reminder';
  return age >= SETTLE_MS && age <= MAX_AGE_MS ? 'assigned' : null;
}

/** True once, two hours after the camp, while the worker has not submitted the activity form. Pure. */
export function isReportDue(camp, now = new Date()) {
  if (!within(HOURS, istMinutesOfDay(now)) || !hasActiveWorker(camp)) return false;
  if (isExecutionClosedOut(camp.executionStatus) || isCampExecutedForPayout(camp)) return false;
  const schedule = resolveCampSchedule(camp);
  const start = parseTimeToMinutes(schedule.startTime);
  const end = parseTimeToMinutes(schedule.endTime);
  if (start == null || end == null) return false;
  const endMinutes = end <= start ? end + 24 * 60 : end;
  const endedAt = Date.parse(`${campDay(camp)}T00:00:00+05:30`) + endMinutes * MINUTE;
  const late = now.getTime() - endedAt - REPORT_AFTER_MS;
  return late >= 0 && late <= MAX_AGE_MS;
}

const NOT_GIVEN = 'Not given';
const DETAILS = {
  doctor: (camp) => formatDoctorName(camp.doctorName),
  date: (camp) => formatWeekdayDate(campDay(camp)),
  time: (camp) => [camp.startTime, camp.endTime].map((t) => (text(t) ? formatTime(t) : '')).filter(Boolean).join(' – '),
  start: (camp) => formatTime(camp.startTime),
  programme: (camp) => camp.programme || [camp.clientName, camp.campaignType].map(text).filter(Boolean).join(' ') || NOT_GIVEN,
  contactName: (camp) => text(camp.fieldPersonName || camp.contactPersons?.[0]?.name) || NOT_GIVEN,
  contactNumber: (camp) => text(camp.fieldPersonPhone || camp.contactPersons?.[0]?.phone) || NOT_GIVEN,
  address: (camp) => text(camp.campAddress || camp.hospitalName || camp.clinicName || camp.city).replace(/\.+$/, '').slice(0, 400),
};

/** Values for the blanks; null when one is missing, because Meta refuses blank values. */
function paramsFor(camp, fields) {
  const params = fields.map((field) => text(DETAILS[field](camp)));
  return params.every(Boolean) ? params : null;
}
const ALL_FIELDS = ['doctor', 'date', 'time', 'address'];
const FIELDS = {
  assigned: ['programme', ...ALL_FIELDS, 'contactName', 'contactNumber'],
  reminder: [...ALL_FIELDS, 'contactNumber'],
  report: ['doctor', 'date'],
};
/** Doctor, date, time and address in a message already sent. */
const detailsTold = (message) => message.template.params.slice(message.template.name === CAMP_WHATSAPP_TEMPLATES.assigned.name ? 1 : 0).slice(0, 4);

/**
 * The last camp details this worker was sent for this assignment. See detailsTold.
 */
function lastTold(messages, camp, entry) {
  if (!entry) return null;
  const phone = normalizePhone(entry.hcwContact);
  const from = entry.assignedAt || '';
  const until = entry.endedAt || '9999';
  return messages
    .filter((m) => {
      const [kind, id, ...rest] = String(m.idempotencyKey).split('|');
      return ['assigned', 'reminder', 'changed'].includes(kind) && !m.textDeletedAt && id === String(camp._id) && rest.at(-1) === phone
        && m.createdAt >= from && m.createdAt <= until;
    })
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] || null;
}

const sameDetail = (a, b) => text(a).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '') === text(b).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

/** Changed details to send, given what the worker was last told; null when nothing changed. */
function changedMessage(camp, messages, now) {
  if (!hasActiveWorker(camp) || text(camp.inTime) || !isCampUpcoming(camp, now) || ageOf(camp.updatedAt, now) < SETTLE_MS) return null;
  const told = lastTold(messages, camp, openAssignment(camp));
  const params = told && paramsFor(camp, ALL_FIELDS);
  if (!params || [1, 2, 3].every((i) => sameDetail(params[i], detailsTold(told)[i]))) return null;
  // Tied to the previous message, so changing something back is also sent.
  return {
    kind: 'changed', params, phone: camp.hcwContact, ref: `${told._id}|${sha256Hex(params.slice(1).join('|')).slice(0, 16)}`,
  };
}

/** Workers who lost this camp because it was cancelled, or moved without them. */
function cancelledMessages(camp, messages, now) {
  const out = [];
  for (const entry of historyOf(camp)) {
    const age = ageOf(entry.endedAt, now);
    if (!entry.endedAt || age > MAX_AGE_MS || age < SETTLE_MS || !text(entry.hcwContact)) continue;
    const told = lastTold(messages, camp, entry);
    const send = (params) => out.push({ kind: 'cancelled', params, phone: entry.hcwContact, ref: entry.endedAt });

    if (['cancelled', 'rejected'].includes(camp.status)) {
      const lasted = entry.assignedAt ? Date.parse(entry.endedAt) - Date.parse(entry.assignedAt) : Infinity;
      if (/^(cancelled_by_|refused$)/.test(entry.endReason) && isCampUpcoming(camp, now) && (told || lasted >= SETTLE_MS)) {
        send(paramsFor(camp, ['doctor', 'date']));
      }
    } else if (entry.endReason === 'rescheduled' && told && age >= RESCHEDULE_WAIT_MS
      && normalizePhone(camp.hcwContact) !== normalizePhone(entry.hcwContact)) {
      // The camp now has its new date; the old one is only in what the worker was told.
      const [doctor, date, time] = detailsTold(told);
      const [, dd, mm, yyyy] = /(\d{2})-(\d{2})-(\d{4})/.exec(date) || [];
      if (yyyy && isUpcoming(`${yyyy}-${mm}-${dd}`, parseTimeToMinutes(time.split(' – ')[0]), now)) send([doctor, date]);
    }
  }
  return out;
}

/** The programme name coordinators already use when they share a camp, from Client Master. */
async function withProgramme(camp) {
  const key = (value) => text(value).toLowerCase();
  const masters = await CampOpsClientMaster.find({ isDeleted: false }).select('programName campName displayName isActive');
  const master = masters.find((m) => m.isActive !== false && text(m.displayName)
    && key(m.programName) === key(camp.campaignType) && key(m.campName) === key(camp.campaignName));
  return { ...camp, programme: text(master?.displayName) };
}

async function sendCampMessage(camp, { kind, params, phone, ref }) {
  const { name, language, hasLinkButton } = CAMP_WHATSAPP_TEMPLATES[kind];
  // Kind, camp, what makes it a new message, and the worker's number (read back by lastTold).
  // A day plan covers several camps, so its key has no camp: one per worker and day.
  const idempotencyKey = [kind, kind === 'dayPlan' ? '' : camp._id, ref, normalizePhone(phone)].join('|');
  if (await whatsapp.findSystemMessage({ sourceModule: SOURCE_MODULE, idempotencyKey })) return 'already';
  if (!params) return 'incomplete';
  const buttonUrl = hasLinkButton ? (await createOrRefreshExecutionInvite(camp)).url : undefined;
  const { created, blocked } = await whatsapp.sendMessage({
    actor: { type: 'system' },
    idempotencyKey,
    to: { phone },
    type: 'template',
    purpose: 'transactional',
    template: { name, language, params, buttonUrl },
    attestation: { basis: 'contractual_engagement', evidence: 'Health Care Worker assigned to this camp in Camp One' },
    allowExternal: true,
    sourceModule: SOURCE_MODULE,
    sourceRef: String(camp._id),
  });
  if (!created) return 'already';
  return blocked ? 'blocked' : 'queued';
}

function scheduledMessage(kind, camp) {
  const phone = camp.hcwContact;
  if (kind === 'assigned') {
    return { kind, phone, params: paramsFor(camp, FIELDS.assigned), ref: openAssignment(camp).assignedAt };
  }
  if (kind === 'reminder') return { kind, phone, params: paramsFor(camp, FIELDS.reminder), ref: `${campDay(camp)}|${camp.startTime}` };
  return { kind, phone, params: paramsFor(camp, FIELDS.report), ref: campDay(camp) };
}

const PLAN_MAX_CAMPS = 8;

/** One message for a worker with several camps on one day, instead of a reminder for each. */
function dayPlanMessage(camps) {
  const sorted = [...camps].sort((a, b) => parseTimeToMinutes(a.startTime) - parseTimeToMinutes(b.startTime));
  const lines = sorted.map((camp) => {
    const params = paramsFor(camp, ['start', 'doctor']);
    const place = text(camp.city || camp.clinicName || camp.hospitalName).slice(0, 40);
    return params && `${params[0]} Dr. ${params[1].slice(0, 40)}${place ? ` (${place})` : ''}`;
  });
  const shown = lines.slice(0, PLAN_MAX_CAMPS).join('; ');
  return {
    kind: 'dayPlan',
    phone: sorted[0].hcwContact,
    params: lines.every(Boolean)
      ? [DETAILS.date(sorted[0]), String(lines.length), lines.length > PLAN_MAX_CAMPS ? `${shown}; and ${lines.length - PLAN_MAX_CAMPS} more` : shown]
      : null,
    ref: campDay(sorted[0]),
  };
}

let running = false;

/** @param {{ now?: Date, enabled?: boolean }} [opts] */
export async function runCampWhatsAppSweep({ now = new Date(), enabled = env.campWhatsAppEnabled } = {}) {
  if (!enabled) return { skipped: 'off' };
  if (running) return { skipped: 'already_running' };
  const minutes = istMinutesOfDay(now);
  if (!within(URGENT_HOURS, minutes)) return { skipped: 'quiet_hours' };
  running = true;
  try {
    // Checked before sending: a refused message is recorded as final and would not be tried again.
    const ready = {};
    for (const [kind, template] of Object.entries(CAMP_WHATSAPP_TEMPLATES)) {
      ready[kind] = await whatsapp.isTemplateReady(template);
    }
    const result = { queued: 0, blocked: 0, incomplete: 0, failed: 0, notReady: Object.keys(ready).filter((k) => !ready[k]) };
    if (!Object.values(ready).some(Boolean)) return result;

    const send = async (camp, message) => {
      try {
        const outcome = await sendCampMessage(camp, message.kind === 'assigned' ? scheduledMessage('assigned', await withProgramme(camp)) : message);
        if (outcome in result) result[outcome] += 1;
        return outcome;
      } catch (err) {
        result.failed += 1;
        console.error(`[camp-whatsapp] ${message.kind} for ${camp.campId || camp._id} not sent:`, err?.code || err?.message);
        return 'failed';
      }
    };

    const today = istTodayIso(now);
    const tomorrow = addDays(today, 1);
    const find = async (filter) => (await CampOpsCamp.find({ isDeleted: false, ...filter })
      .select(SELECT).limit(MAX_CAMPS).maxTime(8000)).map((row) => (row.toObject ? row.toObject() : row));

    const recent = await find({
      status: { $in: ['approved', 'cancelled', 'rejected'] },
      campDate: { $gte: today },
      updatedAt: { $gte: new Date(now.getTime() - MAX_AGE_MS).toISOString() },
    });
    const forReminder = (ready.reminder || ready.dayPlan) && minutes >= REMINDER_FROM
      ? await find({ status: 'approved', campDate: { $gte: tomorrow, $lt: addDays(tomorrow, 1) } }) : [];
    const upcoming = [...new Map([...recent, ...forReminder].map((camp) => [String(camp._id), camp])).values()];

    const messagesByCamp = new Map();
    if (ready.changed || ready.cancelled) {
      const rows = await whatsapp.listDeliverableMessages({ sourceModule: SOURCE_MODULE, sourceRefs: recent.map((c) => String(c._id)) });
      for (const row of rows) messagesByCamp.set(row.sourceRef, [...(messagesByCamp.get(row.sourceRef) || []), row]);
    }

    // Workers with two or more camps tomorrow get one plan. Once it is sent, no single reminders follow.
    const inDayPlan = new Set();
    if (ready.dayPlan && forReminder.length) {
      const byWorker = new Map();
      for (const camp of forReminder.filter((c) => dueCampMessage(c, now) === 'reminder')) {
        const phone = normalizePhone(camp.hcwContact);
        if (phone) byWorker.set(phone, [...(byWorker.get(phone) || []), camp]);
      }
      for (const [phone, camps] of byWorker) {
        const planned = camps.length > 1
          ? ['queued', 'already', 'blocked'].includes(await send(camps[0], dayPlanMessage(camps)))
          : await whatsapp.findSystemMessage({ sourceModule: SOURCE_MODULE, idempotencyKey: ['dayPlan', '', tomorrow, phone].join('|') });
        if (planned) camps.forEach((camp) => inDayPlan.add(String(camp._id)));
      }
    }

    for (const camp of upcoming) {
      const messages = messagesByCamp.get(String(camp._id)) || [];
      if (ready.cancelled) {
        for (const message of cancelledMessages(camp, messages, now)) await send(camp, message);
      }
      const due = dueCampMessage(camp, now);
      const kind = due === 'reminder' && inDayPlan.has(String(camp._id)) ? null : due;
      if (kind && ready[kind] && (await send(camp, scheduledMessage(kind, camp))) !== 'already') continue;
      const changed = ready.changed && changedMessage(camp, messages, now);
      if (changed) await send(camp, changed);
    }

    if (ready.report && within(HOURS, minutes)) {
      const past = await find({ status: 'approved', campDate: { $gte: addDays(today, -2), $lt: tomorrow }, executorFormStatus: { $ne: 'submitted' } });
      for (const camp of past) if (isReportDue(camp, now)) await send(camp, scheduledMessage('report', camp));
    }
    return result;
  } finally {
    running = false;
  }
}

export function startCampWhatsAppAlerts() {
  if (!env.campWhatsAppEnabled) return false;
  let lastNotReady = '';
  const run = () => runCampWhatsAppSweep()
    .then((r) => {
      if (r.skipped) return;
      const notReady = r.notReady.join(', ');
      if (notReady !== lastNotReady) {
        console.warn(notReady
          ? `[camp-whatsapp] waiting: WhatsApp is off, or template not approved for: ${notReady}`
          : '[camp-whatsapp] all templates ready');
        lastNotReady = notReady;
      }
      if (r.queued || r.blocked || r.incomplete || r.failed) {
        console.log(`[camp-whatsapp] queued=${r.queued} blocked=${r.blocked} incomplete=${r.incomplete} failed=${r.failed}`);
      }
    })
    .catch((err) => console.error('[camp-whatsapp] sweep failed:', err?.message || err));
  setTimeout(run, 90_000).unref?.();
  setInterval(run, SWEEP_INTERVAL_MS).unref?.();
  console.log('[camp-whatsapp] camp messages to Health Care Workers are on');
  return true;
}
