/**
 * Camp One messages 1 to 6 and the HCW's day-before reminder. Off unless CAMP_ONE_MESSAGES_ENABLED=true,
 * and then only for the clients in CAMP_ONE_MESSAGES_CLIENTS.
 *
 * | Message | To | When (IST) |
 * | --- | --- | --- |
 * | 1 received | contact person | 5 min after booking, 8 AM to 9 PM |
 * | 2 hcwAssigned | contact person | 5 min after assignment, 8 AM to 9 PM, once per camp |
 * | 3 campAssigned | HCW | 5 min after assignment, 6 AM to 10 PM; every new HCW |
 * | dayBefore | HCW | from 10 AM the day before; not when assigned after 6 AM that day |
 * | 4 hcwDetails | contact person | from 11:30 AM the day before; later ones 15 min after message 2; again when the HCW changes |
 * | 5 startSoon | HCW | 15 to 20 min before the start, at any hour |
 * | 6 formPending | HCW | 2 hours after the end, 8 AM to 9 PM, once |
 *
 * Camps from a bulk booking get them all too, always one message per camp: they are never in a combined message.
 *
 * While an HCW's "Cannot attend" is not settled, only message 1 can go: the contact person hears nothing
 * and the HCW gets no reminders until the coordinator decides.
 *
 * A sweep reads the camps instead of hooking into each save, so every way of booking and assigning
 * is covered. Repeat sweeps are safe: each message has a fixed idempotency key.
 */
import { env } from '../../config/env.js';
import { formatTime } from '../../utils/dateFormat.js';
import { toProperTitleCase } from '../../utils/textFormat.js';
import { whatsapp } from '../whatsapp/index.js';
import { sha256Hex } from '../whatsapp/phone.js';
import { canMintExecutionActivityLink, createOrRefreshExecutionInvite } from './campExecute.service.js';
import {
  NOT_GIVEN, addDays, campDay, campStartMs, campTiming, contactOf, doctorOf, firstPhone, greetingParams, longDate, oneLine,
} from './campMessageLayout.js';
import { isBackoutOpen } from './campHcwBackout.js';
import { CAMP_CLOSURE_TAXONOMY } from './campOps.closure.js';
import { messagedClients, onlyMessaged } from './campOnePilot.js';
import { CAMP_ONE_TEMPLATES, isListKind, singleKind } from './campOneTemplates.js';
import { lateMinutes, peopleScreened } from './campOutcome.js';
import { parseTimeToMinutes, resolveCampSchedule } from './campOps.helpers.js';
import { isCampExecutedForPayout, isExecutionClosedOut, resolveInTimeSelfieUrl } from './campOps.lifecycle.js';
import { CampOpsCamp, CampOpsClientMaster } from './campOps.model.js';
import { istMinutesOfDay, istTodayIso } from './istTime.js';

export const SOURCE_MODULE = 'camp-one';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The start reminder relies on this: any 5 minute step lands between 20 and 15 minutes before a camp. */
const SWEEP_INTERVAL_MS = 5 * MINUTE;
/** Leaves time to correct a mistake before anyone is told. */
export const SETTLE_MS = 5 * MINUTE;
/** Older events are never announced, so switching this on does not message old camps. */
export const MAX_AGE_MS = 24 * HOUR;
const DETAILS_AFTER_MESSAGE_2_MS = 15 * MINUTE;
const START_SOON_MS = 20 * MINUTE;
/** An HCW assigned this close to the start has only just been told. */
const START_SOON_GAP_MS = HOUR;
const FORM_AFTER_MS = 2 * HOUR;
/** IST minutes of the day. */
export const CONTACT_HOURS = { from: 8 * 60, until: 21 * 60 };
export const HCW_HOURS = { from: 6 * 60, until: 22 * 60 };
const DAY_BEFORE_FROM = 10 * 60;
const DAY_BEFORE_ASSIGNED_BY = '06:00';
const HCW_DETAILS_FROM = 11 * 60 + 30;
/** The numbers of camps a combined message can have, largest first; not every kind has them all. */
const LIST_SIZES = [4, 3, 2];
/** WhatsApp's limit, with the values filled in. */
const MAX_LENGTH = 1024;
const MAX_CAMPS = 2000;

export const SELECT = [
  'campId', 'clientId', 'clientName', 'campaignType', 'campaignName', 'doctorName', 'clinicName', 'hospitalName', 'campAddress', 'city',
  'campDate', 'campDateUnconfirmed', 'campDateConfirmedAt', 'startTime', 'startTimeMissing', 'endTime', 'durationHours', 'bulkBooking',
  'expectedPatients', 'fieldPersonName', 'fieldPersonPhone', 'contactPersons', 'status', 'lifecycleStage', 'executionStatus',
  'executorFormStatus', 'executionDocuments', 'inTime', 'inTimeSelfieUrl', 'assignmentDecision', 'assignmentStatus', 'hcwContactId',
  'hcwName', 'hcwContact', 'hcwAssignmentHistory', 'hcwGapOverridePendingApproval', 'hcwGapApprovedAt', 'hcwBackout', 'createdAt', 'updatedAt',
  'cancelledBy', 'closedAt', 'closureReasonCategory', 'closureSubReason', 'markedCompleteAt', 'feedbackCheck', 'anyEscalation', 'chargeableStatus',
  'outTime', 'actualPatients', 'patientsCount',
].join(' ');

export const within = ({ from, until }, minutes) => minutes >= from && minutes < until;
export const msOf = (iso) => Date.parse(iso || '') || null;
const isFresh = (at, now) => at != null && now - at >= SETTLE_MS && now - at <= MAX_AGE_MS;
const openAssignment = (camp) => (Array.isArray(camp.hcwAssignmentHistory) ? camp.hcwAssignmentHistory : []).find((entry) => !entry.endedAt);

/** When the HCW could first be told: assigned, and any short gap approved. Null when it was not recorded. */
function assignedMs(camp) {
  const at = msOf(openAssignment(camp)?.assignedAt);
  return at && Math.max(at, msOf(camp.hcwGapApprovedAt) || 0);
}

function hasActiveHcw(camp) {
  return camp.status === 'approved'
    && !camp.campDateUnconfirmed
    && !camp.hcwGapOverridePendingApproval
    && !isExecutionClosedOut(camp.executionStatus)
    && !isCampExecutedForPayout(camp)
    && Boolean(firstPhone(camp.hcwContact))
    && canMintExecutionActivityLink(camp);
}

/** Not started yet. Without a given start time, the whole camp day counts. */
function isUpcoming(camp, now) {
  if (oneLine(camp.inTime) || resolveInTimeSelfieUrl(camp)) return false;
  const start = campStartMs(camp);
  return start == null ? campDay(camp) >= istTodayIso(now) : start > now.getTime();
}

/** A camp without a given start time is taken to end with the day, so nothing is timed from a filled-in one. */
function campEndMs(camp) {
  const midnight = Date.parse(`${campDay(camp)}T00:00:00+05:30`);
  if (camp.startTimeMissing) return midnight + 24 * HOUR;
  const schedule = resolveCampSchedule(camp);
  const start = parseTimeToMinutes(schedule.startTime);
  const end = parseTimeToMinutes(schedule.endTime);
  if (start == null || end == null) return NaN;
  return midnight + (end <= start ? end + 24 * 60 : end) * MINUTE;
}

/**
 * The messages this camp is due now. Pure.
 * @param {{ message2At?: number|null, message2Coming?: boolean, detailsSent?: boolean }} [told]
 *   when message 2 went out, whether it can still go, and whether the contact person already has HCW details
 */
export function dueCampOneMessages(camp, now = new Date(), { message2At = null, message2Coming = true, detailsSent = false } = {}) {
  if (camp.campDateUnconfirmed || ['cancelled', 'rejected'].includes(camp.status)) return [];
  const out = [];
  const at = now.getTime();
  const minutes = istMinutesOfDay(now);
  const today = istTodayIso(now);
  const day = campDay(camp);
  const contactHours = within(CONTACT_HOURS, minutes);
  const upcoming = isUpcoming(camp, now);

  const bookedAt = Math.max(msOf(camp.createdAt) || 0, msOf(camp.campDateConfirmedAt) || 0);
  if (upcoming && contactHours && isFresh(bookedAt, at)) out.push('received');
  if (!hasActiveHcw(camp) || isBackoutOpen(camp)) return out;

  const assignedAt = assignedMs(camp);
  const isTomorrow = day === addDays(today, 1);
  if (upcoming) {
    // It promises the HCW's details, so it is pointless once they have been sent.
    const message2Due = !detailsSent && contactHours && isFresh(assignedAt, at);
    if (message2Due) out.push('hcwAssigned');
    if (within(HCW_HOURS, minutes) && isFresh(assignedAt, at)) out.push('campAssigned');

    if (isTomorrow && minutes >= DAY_BEFORE_FROM && within(HCW_HOURS, minutes)
      && (assignedAt == null || assignedAt <= Date.parse(`${today}T${DAY_BEFORE_ASSIGNED_BY}:00+05:30`))) out.push('dayBefore');

    if (contactHours && ((isTomorrow && minutes >= HCW_DETAILS_FROM) || day === today)) {
      const age = assignedAt == null ? Infinity : at - assignedAt;
      const ready = detailsSent
        ? age >= SETTLE_MS
        : message2At != null
          ? age >= SETTLE_MS && at - message2At >= DETAILS_AFTER_MESSAGE_2_MS
          : age >= SETTLE_MS + DETAILS_AFTER_MESSAGE_2_MS && !(message2Due && message2Coming);
      if (ready) out.push('hcwDetails');
    }

    const start = campStartMs(camp);
    if (start != null && start - at <= START_SOON_MS && (assignedAt == null || start - assignedAt >= START_SOON_GAP_MS)) out.push('startSoon');
  }

  if (contactHours) {
    const late = at - campEndMs(camp) - FORM_AFTER_MS;
    if (late >= 0 && late <= MAX_AGE_MS) out.push('formPending');
  }
  return out;
}

const hcwName = (camp) => toProperTitleCase(oneLine(camp.hcwName));
const hcwNumber = (camp) => oneLine(camp.hcwContact);
const DETAILS = {
  doctor: doctorOf,
  date: (camp) => longDate(campDay(camp)),
  time: campTiming,
  start: (camp) => formatTime(camp.startTime),
  bookingId: (camp) => oneLine(camp.campId),
  place: (camp) => toProperTitleCase(oneLine(camp.city || camp.clinicName || camp.hospitalName)) || NOT_GIVEN,
  address: (camp) => toProperTitleCase(oneLine(camp.campAddress || camp.hospitalName || camp.clinicName).replace(/[.,\s]+$/, '').slice(0, 300)),
  patients: (camp) => (Number(camp.expectedPatients) > 0 ? String(Number(camp.expectedPatients)) : NOT_GIVEN),
  contactName: (camp) => contactOf(camp).name || NOT_GIVEN,
  contactNumber: (camp) => contactOf(camp).written || NOT_GIVEN,
  programme: (camp) => oneLine(camp.programme) || [camp.clientName, camp.campaignType].map(oneLine).filter(Boolean).join(' ') || NOT_GIVEN,
  hcwName,
  hcwNumber,
  detailsWhen: (camp, now) => (campDay(camp) > addDays(istTodayIso(now), 1) ? 'one day before the camp' : 'shortly'),
  /** After the camp, "To be confirmed" makes no sense. */
  pastTime: (camp) => (camp.startTimeMissing ? NOT_GIVEN : campTiming(camp)),
  lateBy: (camp) => String(lateMinutes(camp) || ''),
  screened: (camp) => String(peopleScreened(camp) || ''),
  /** The main reason picked on the cancel form; never the sub-reason or typed remarks. */
  cancelReason: (camp) => {
    if (camp.status === 'rejected') return 'Request Issue';
    const reason = oneLine(camp.closureReasonCategory);
    return reason !== 'Other' && Object.hasOwn(CAMP_CLOSURE_TAXONOMY['Cancelled by Tylo'], reason) ? reason : 'Others';
  },
};
const TO_CONTACT = new Set([
  'received', 'hcwAssigned', 'hcwDetails', 'cancelledByTylo', 'cancelledByClient',
  'feedbackSmooth', 'feedbackLate', 'feedbackProblem', 'feedbackNeutral',
]);
const FIELDS = {
  received: ['doctor', 'date', 'time', 'bookingId'],
  hcwAssigned: ['detailsWhen', 'doctor', 'date', 'time', 'bookingId'],
  campAssigned: ['programme', 'doctor', 'date', 'time', 'address', 'patients', 'contactName', 'contactNumber'],
  dayBefore: ['doctor', 'date', 'time', 'address', 'contactName', 'contactNumber'],
  hcwDetails: ['hcwName', 'hcwNumber', 'doctor', 'date', 'time', 'address', 'bookingId'],
  startSoon: ['start', 'doctor', 'address', 'contactName', 'contactNumber'],
  formPending: ['doctor', 'date', 'pastTime'],
  cancelledByTylo: ['doctor', 'date', 'time', 'bookingId', 'cancelReason'],
  cancelledByClient: ['doctor', 'date', 'time', 'bookingId'],
  hcwCancelled: ['doctor', 'date', 'time', 'address'],
  hcwReleased: ['doctor', 'date', 'time', 'address'],
  feedbackSmooth: ['screened', 'doctor', 'date', 'bookingId'],
  feedbackLate: ['lateBy', 'doctor', 'date', 'bookingId'],
  feedbackProblem: ['doctor', 'date', 'bookingId'],
  feedbackNeutral: ['doctor', 'date', 'bookingId'],
};

/** What each camp has in a combined message, in the order of its template. */
const LIST_FIELDS = {
  dayBefore: ['doctor', 'time', 'address', 'contactName', 'contactNumber'],
  hcwDetails: ['doctor', 'time', 'place', 'hcwName', 'hcwNumber', 'bookingId'],
};

const recipientOf = (kind, camp) => (TO_CONTACT.has(kind) ? contactOf(camp) : { name: hcwName(camp), phone: firstPhone(camp.hcwContact) });

/** What makes a message a new one of its kind for the same camp and person. */
function refFor(kind, camp) {
  if (['campAssigned', 'hcwDetails'].includes(kind)) return openAssignment(camp)?.assignedAt || '';
  if (kind === 'startSoon') return `${campDay(camp)} ${camp.startTime}`;
  return kind === 'dayBefore' ? campDay(camp) : '';
}

/** Messages 1 and 2 go once per camp, so a corrected contact person does not get them again. */
function keyFor(kind, camp) {
  const phone = ['received', 'hcwAssigned'].includes(kind) ? '' : recipientOf(kind, camp).phone;
  return [kind, camp._id, refFor(kind, camp), phone].join('|');
}

/** Values for the blanks; null when one is missing, because Meta refuses blank values. */
export function paramsFor(kind, camp, now) {
  const values = FIELDS[kind].map((field) => oneLine(DETAILS[field](camp, now)));
  return values.every(Boolean) ? [...greetingParams(recipientOf(kind, camp).name, now), ...values] : null;
}

const listValues = (kind, camp, now) => LIST_FIELDS[kind].map((field) => oneLine(DETAILS[field](camp, now)));

/** The camps a combined message was about, in its order. */
const listedCampIds = (message) => String(message.idempotencyKey).split('|')[3].split(',');

/** The first combined messages had all camps in their last value: "…, HCW Asha 98… (CMP-1); … (CMP-2)". */
const oldEntry = (message, camp) => message.template.params.at(-1).split('; ').find((entry) => entry.endsWith(` (${oneLine(camp.campId)})`));
const isOldList = (message) => /^\w+List\|/.test(message.idempotencyKey);

/** Whether a combined message was about this camp. */
export const listsCamp = (message, camp) => (isOldList(message) ? Boolean(oldEntry(message, camp)) : listedCampIds(message).includes(String(camp._id)));

function listParams(kind, camps, now) {
  return [...greetingParams(recipientOf(kind, camps[0]).name, now), longDate(campDay(camps[0])), ...camps.flatMap((camp) => listValues(kind, camp, now))];
}

/** How many of these camps the next message takes: as many as fit, without leaving one on its own if that can be helped. */
function nextListSize(kind, camps, ready, now) {
  const fits = LIST_SIZES.filter((size) => {
    const list = `${kind}List${size}`;
    if (size > camps.length || !ready[list]) return false;
    const params = listParams(kind, camps.slice(0, size), now);
    return CAMP_ONE_TEMPLATES[list].body.replace(/\{\{(\d+)\}\}/g, (_, n) => params[n - 1]).length <= MAX_LENGTH;
  });
  return fits.find((size) => camps.length - size !== 1) ?? fits[0] ?? 1;
}

/** The newest message, single or combined, that told this person about this camp. */
export function lastTold(messages, kind, camp, phone) {
  return messages.filter((m) => {
    const [sent, id] = String(m.idempotencyKey).split('|');
    if (!String(m.idempotencyKey).endsWith(`|${phone}`)) return false;
    return sent === kind ? id === String(camp._id) : isListKind(sent) && singleKind(sent) === kind && listsCamp(m, camp);
  }).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] || null;
}

/** Whether they already have what the message would say: this camp, and for message 4 this HCW. */
function alreadyTold(messages, kind, camp) {
  const told = lastTold(messages, kind, camp, recipientOf(kind, camp).phone);
  if (!told || kind !== 'hcwDetails') return Boolean(told);
  const { params } = told.template;
  if (!isListKind(told.idempotencyKey.split('|')[0])) return params.includes(hcwNumber(camp));
  if (isOldList(told)) return oldEntry(told, camp).includes(` ${hcwNumber(camp)} (`);
  const size = LIST_FIELDS[kind].length;
  const from = 3 + listedCampIds(told).indexOf(String(camp._id)) * size;
  return params.slice(from, from + size).includes(hcwNumber(camp));
}

/** `buttonUrl` is needed only for a link other than the camp's Activity Form. */
export async function sendCampOneMessage({ kind, camp, idempotencyKey, phone, params, buttonUrl: link }) {
  const { name, language, hasLinkButton } = CAMP_ONE_TEMPLATES[kind];
  if (!phone) return 'noPhone';
  if (await whatsapp.findSystemMessage({ sourceModule: SOURCE_MODULE, idempotencyKey })) return 'already';
  if (!params) return 'incomplete';
  const buttonUrl = hasLinkButton ? link || (await createOrRefreshExecutionInvite(camp)).url : undefined;
  const { created, blocked } = await whatsapp.sendMessage({
    actor: { type: 'system' },
    idempotencyKey,
    to: { phone },
    type: 'template',
    purpose: 'transactional',
    template: { name, language, params, buttonUrl },
    attestation: {
      basis: 'contractual_engagement',
      evidence: TO_CONTACT.has(singleKind(kind)) ? 'Contact person given by the client for this camp in Camp One' : 'Health Care Worker assigned to this camp in Camp One',
    },
    allowExternal: true,
    sourceModule: SOURCE_MODULE,
    sourceRef: String(camp._id),
  });
  if (!created) return 'already';
  return blocked ? 'blocked' : 'queued';
}

/** The programme name coordinators already use when they share a camp, from Client Master. */
async function programmeFinder() {
  const key = (value) => oneLine(value).toLowerCase();
  const masters = (await CampOpsClientMaster.find({ isDeleted: false }).select('clientId programName campName displayName isActive'))
    .filter((m) => m.isActive !== false && oneLine(m.displayName));
  return (camp) => {
    const same = masters.filter((m) => key(m.programName) === key(camp.campaignType) && key(m.campName) === key(camp.campaignName));
    return oneLine((same.find((m) => String(m.clientId) === String(camp.clientId)) || same.find((m) => !m.clientId))?.displayName);
  };
}

const groupBy = (rows, keyOf) => {
  const groups = new Map();
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) || []), row]);
  return groups;
};
const startOrder = (a, b) => (campStartMs(a) ?? Infinity) - (campStartMs(b) ?? Infinity) || 0;

let running = false;

/** @param {{ now?: Date, enabled?: boolean }} [opts] */
export async function runCampOneSweep({ now = new Date(), enabled = env.campOneMessagesEnabled } = {}) {
  if (!enabled) return { skipped: 'off' };
  if (running) return { skipped: 'already_running' };
  running = true;
  try {
    // Checked before sending: a refused message is recorded as final and would not be tried again.
    const ready = {};
    for (const [kind, template] of Object.entries(CAMP_ONE_TEMPLATES)) ready[kind] = await whatsapp.isTemplateReady(template);
    const result = { queued: 0, blocked: 0, incomplete: 0, noPhone: 0, failed: 0, notReady: Object.keys(ready).filter((k) => !ready[k]) };
    if (!Object.values(ready).some(Boolean)) return result;

    const attempt = async (message) => {
      try {
        const outcome = await sendCampOneMessage(message);
        if (outcome in result) result[outcome] += 1;
      } catch (err) {
        result.failed += 1;
        console.error(`[camp-one] ${message.kind} for ${message.camp.campId || message.camp._id} not sent:`, err?.code || err?.message);
      }
    };

    const today = istTodayIso(now);
    const tomorrow = addDays(today, 1);
    const find = async (filter) => (await CampOpsCamp.find({ isDeleted: false, ...filter })
      .select(SELECT).limit(MAX_CAMPS).maxTime(8000)).map((row) => (row.toObject ? row.toObject() : row));
    // Two days back: the form of a camp that ends late is chased the next morning.
    const near = await find({ campDate: { $gte: addDays(today, -2), $lt: addDays(tomorrow, 1) } });
    const recent = await find({ campDate: { $gte: today }, updatedAt: { $gte: new Date(now.getTime() - MAX_AGE_MS).toISOString() } });
    const camps = onlyMessaged([...new Map([...near, ...recent].map((camp) => [String(camp._id), camp])).values()]);

    const messages = await whatsapp.listDeliverableMessages({
      sourceModule: SOURCE_MODULE, sourceRefs: camps.filter((camp) => campDay(camp) >= today).map((camp) => String(camp._id)),
    });
    let programmeOf = null;
    const due = { dayBefore: [], hcwDetails: [] };
    for (const camp of camps) {
      const message2 = campDay(camp) >= today && campDay(camp) <= tomorrow
        ? await whatsapp.findSystemMessage({ sourceModule: SOURCE_MODULE, idempotencyKey: keyFor('hcwAssigned', camp) }) : null;
      const kinds = dueCampOneMessages(camp, now, {
        message2At: msOf(message2?.createdAt),
        message2Coming: ready.hcwAssigned && !message2 && Boolean(contactOf(camp).phone && paramsFor('hcwAssigned', camp, now)),
        detailsSent: Boolean(lastTold(messages, 'hcwDetails', camp, contactOf(camp).phone)),
      });
      for (const kind of kinds) {
        if (due[kind]) {
          if (!alreadyTold(messages, kind, camp)) due[kind].push(camp);
          continue;
        }
        if (!ready[kind]) continue;
        let row = camp;
        if (kind === 'campAssigned') {
          programmeOf ||= await programmeFinder();
          row = { ...camp, programme: programmeOf(camp) };
        }
        await attempt({ kind, camp, idempotencyKey: keyFor(kind, camp), phone: recipientOf(kind, camp).phone, params: paramsFor(kind, row, now) });
      }
    }

    // Several camps tomorrow for one person make one message, except camps from a bulk booking. Sizes Meta has not approved yet go camp by camp.
    for (const kind of ['dayBefore', 'hcwDetails']) {
      for (const [phone, group] of groupBy(due[kind], (camp) => recipientOf(kind, camp).phone)) {
        let left = phone ? group.filter((camp) => !camp.bulkBooking && campDay(camp) === tomorrow && listValues(kind, camp, now).every(Boolean)).sort(startOrder) : [];
        const combined = new Set();
        while (left.length > 1) {
          const part = left.slice(0, nextListSize(kind, left, ready, now));
          left = left.slice(part.length);
          if (part.length === 1) continue;
          for (const camp of part) combined.add(camp);
          const params = listParams(kind, part, now);
          const listKind = `${kind}List${part.length}`;
          await attempt({
            kind: listKind,
            camp: part[0],
            // The greeting is left out of the hash: it changes during the day.
            idempotencyKey: [listKind, tomorrow, sha256Hex(params.slice(3).join('|')).slice(0, 16), part.map((camp) => camp._id).join(','), phone].join('|'),
            phone,
            params,
          });
        }
        if (!ready[kind]) continue;
        for (const camp of group.filter((c) => !combined.has(c))) {
          await attempt({ kind, camp, idempotencyKey: keyFor(kind, camp), phone, params: paramsFor(kind, camp, now) });
        }
      }
    }
    return result;
  } finally {
    running = false;
  }
}

export function startCampOneMessages() {
  if (!env.campOneMessagesEnabled) return false;
  if (env.campWhatsAppEnabled) {
    console.error('[camp-one] not started: CAMP_WHATSAPP_ENABLED is also on, and people would be messaged twice. Switch it off and restart.');
    return false;
  }
  const clients = messagedClients();
  if (clients !== 'all' && !clients.size) {
    console.warn('[camp-one] not started: no clients chosen. Set CAMP_ONE_MESSAGES_CLIENTS and restart.');
    return false;
  }
  let lastNotReady = '';
  const run = () => runCampOneSweep()
    .then((r) => {
      if (r.skipped) return;
      const notReady = r.notReady.join(', ');
      if (notReady !== lastNotReady) {
        console.warn(notReady ? `[camp-one] waiting: WhatsApp is off, or template not approved for: ${notReady}` : '[camp-one] all templates ready');
        lastNotReady = notReady;
      }
      if (r.queued || r.blocked || r.incomplete || r.noPhone || r.failed) {
        console.log(`[camp-one] queued=${r.queued} blocked=${r.blocked} incomplete=${r.incomplete} no phone=${r.noPhone} failed=${r.failed}`);
      }
    })
    .catch((err) => console.error('[camp-one] sweep failed:', err?.message || err));
  setTimeout(run, 60_000).unref?.();
  setInterval(run, SWEEP_INTERVAL_MS).unref?.();
  console.log(`[camp-one] camp messages to contact persons and Health Care Workers are on for: ${clients === 'all' ? 'all clients' : [...clients].join('; ')}`);
  return true;
}
