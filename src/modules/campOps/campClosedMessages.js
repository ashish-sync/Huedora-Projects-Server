/**
 * Messages for a cancelled or refused camp, and for an HCW taken off a camp. Off unless CAMP_ONE_MESSAGES_ENABLED=true.
 *
 * | Message | To | When |
 * | --- | --- | --- |
 * | 8A cancelledByTylo | contact person | Tylo cancels, or refuses the request (not a duplicate one) |
 * | 8B cancelledByClient | contact person | the client cancels or reschedules |
 * | 8C hcwCancelled | HCW already told about the camp | either side cancels |
 * | 8E hcwReleased | HCW already told about the camp | another HCW takes over, or they are taken off it |
 *
 * 5 minutes after the change, contact person 8 AM to 9 PM and HCW 6 AM to 10 PM (IST). Within 3 hours
 * of the start: at once, at any hour. Once the camp has started nothing is sent; coordinators are alerted instead.
 *
 * The contact person of a bulk booking gets none. An HCW who was told about the camp is always told it is off.
 */
import { env } from '../../config/env.js';
import { whatsapp } from '../whatsapp/index.js';
import { campDay, campStartMs, contactOf, firstPhone, oneLine } from './campMessageLayout.js';
import {
  CONTACT_HOURS, HCW_HOURS, MAX_AGE_MS, SELECT, SETTLE_MS, SOURCE_MODULE, lastTold, msOf, paramsFor, sendCampOneMessage, within,
} from './campOneMessages.js';
import { onlyMessaged } from './campOnePilot.js';
import { CAMP_ONE_TEMPLATES } from './campOneTemplates.js';
import { resolveInTimeSelfieUrl } from './campOps.lifecycle.js';
import { CampOpsCamp } from './campOps.model.js';
import { istMinutesOfDay, istTodayIso } from './istTime.js';

const MINUTE = 60_000;
const KINDS = ['cancelledByTylo', 'cancelledByClient', 'hcwCancelled', 'hcwReleased'];
/** Short, because "at once" matters when someone is about to travel. */
const SWEEP_INTERVAL_MS = MINUTE;
const URGENT_MS = 3 * 60 * MINUTE;
/** Lets a camp cancelled just before its start still be announced by the next sweep. */
const START_GRACE_MS = 5 * MINUTE;
/** A camp moved to another time usually goes back to the same HCW; wait before saying they are off it. */
const RESCHEDULE_WAIT_MS = 30 * MINUTE;
const MAX_CAMPS = 2000;

const isClosed = (camp) => ['cancelled', 'rejected'].includes(camp.status);

/** Whether a change made at `changedAt` should be announced now. Pure. */
export function isChangeDue(camp, changedAt, hours, now = new Date(), settleMs = SETTLE_MS) {
  const changed = msOf(changedAt);
  const at = now.getTime();
  if (changed == null || changed > at || at - changed > MAX_AGE_MS) return false;
  if (camp.campDateUnconfirmed || oneLine(camp.inTime) || resolveInTimeSelfieUrl(camp)) return false;
  const start = campStartMs(camp);
  if (start == null) {
    // No start time was given, so on the camp day it could be any moment.
    const today = istTodayIso(now);
    if (campDay(camp) < today) return false;
    if (campDay(camp) === today) return true;
  } else {
    if (changed >= start || at >= start + START_GRACE_MS) return false;
    if (start - at <= URGENT_MS) return true;
  }
  return at - changed >= settleMs && within(hours, istMinutesOfDay(now));
}

/** 8A or 8B, or null. Pure. */
export function contactCancellation(camp, now = new Date()) {
  if (camp.bulkBooking || !isClosed(camp) || !isChangeDue(camp, camp.closedAt, CONTACT_HOURS, now)) return null;
  if (camp.status === 'cancelled' && camp.cancelledBy === 'brand') return 'cancelledByClient';
  return camp.status === 'rejected' && camp.closureSubReason === 'duplicate_request' ? null : 'cancelledByTylo';
}

/** HCWs who lost this camp and still think they have it: each one's last assignment, and what they were told. */
function leftHcws(camp, messages, now) {
  const last = new Map();
  for (const entry of Array.isArray(camp.hcwAssignmentHistory) ? camp.hcwAssignmentHistory : []) {
    const phone = firstPhone(entry.hcwContact);
    if (phone) last.set(phone, entry);
  }
  const out = [];
  for (const [phone, entry] of last) {
    if (!entry.endedAt || (!isClosed(camp) && phone === firstPhone(camp.hcwContact))) continue;
    const settle = entry.endReason === 'rescheduled' && !isClosed(camp) ? RESCHEDULE_WAIT_MS : SETTLE_MS;
    if (!isChangeDue(camp, entry.endedAt, HCW_HOURS, now, settle)) continue;
    const since = messages.filter((m) => m.createdAt >= (entry.assignedAt || ''));
    const told = ['campAssigned', 'dayBefore', 'startSoon'].map((kind) => lastTold(since, kind, camp, phone));
    const alreadyOff = ['hcwCancelled', 'hcwReleased'].some((kind) => lastTold(since, kind, camp, phone));
    if (!told.some(Boolean) || alreadyOff) continue;
    out.push({ entry, phone, told });
  }
  return out;
}

/** The camp as this HCW was last told it, so they recognise it even when it has changed since. */
function detailsTold([assigned, dayBefore]) {
  const single = [dayBefore, assigned].filter((m) => m && !m.idempotencyKey.startsWith('dayBeforeList'))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
  if (!single) return null;
  // Message 3 has the programme before the doctor.
  return single.template.params.slice(single === assigned ? 3 : 2).slice(0, 4);
}

let running = false;

/** @param {{ now?: Date, enabled?: boolean }} [opts] */
export async function runCampClosedSweep({ now = new Date(), enabled = env.campOneMessagesEnabled } = {}) {
  if (!enabled) return { skipped: 'off' };
  if (running) return { skipped: 'already_running' };
  running = true;
  try {
    const result = { queued: 0, blocked: 0, incomplete: 0, noPhone: 0, failed: 0 };
    const camps = onlyMessaged((await CampOpsCamp.find({
      isDeleted: false, campDate: { $gte: istTodayIso(now) }, updatedAt: { $gte: new Date(now.getTime() - MAX_AGE_MS).toISOString() },
    }).select(SELECT).limit(MAX_CAMPS).maxTime(8000)).map((row) => (row.toObject ? row.toObject() : row))
      .filter((camp) => isClosed(camp) || camp.hcwAssignmentHistory?.some((entry) => entry.endedAt)));
    if (!camps.length) return result;

    // Checked before sending: a refused message is recorded as final and would not be tried again.
    const ready = {};
    for (const kind of KINDS) ready[kind] = await whatsapp.isTemplateReady(CAMP_ONE_TEMPLATES[kind]);
    const attempt = async (message) => {
      if (!ready[message.kind]) return;
      try {
        const outcome = await sendCampOneMessage(message);
        if (outcome in result) result[outcome] += 1;
      } catch (err) {
        result.failed += 1;
        console.error(`[camp-closed] ${message.kind} for ${message.camp.campId || message.camp._id} not sent:`, err?.code || err?.message);
      }
    };

    // An HCW's combined schedule is filed under one of its camps, so look at the whole day.
    const days = [...new Set(camps.map(campDay))];
    const sameDays = await CampOpsCamp.find({ campDate: { $in: days } }).select('campDate').limit(MAX_CAMPS).maxTime(8000);
    const messages = await whatsapp.listDeliverableMessages({
      sourceModule: SOURCE_MODULE, sourceRefs: [...new Set([...camps, ...sameDays].map((camp) => String(camp._id)))],
    });
    for (const camp of camps) {
      const kind = contactCancellation(camp, now);
      if (kind) {
        await attempt({
          kind, camp, phone: contactOf(camp).phone, params: paramsFor(kind, camp, now), idempotencyKey: [kind, camp._id, camp.closedAt, ''].join('|'),
        });
      }
      for (const { entry, phone, told } of leftHcws(camp, messages, now)) {
        const hcwKind = isClosed(camp) ? 'hcwCancelled' : 'hcwReleased';
        const row = { ...camp, hcwName: entry.hcwName, hcwContact: entry.hcwContact };
        const params = paramsFor(hcwKind, row, now);
        const details = detailsTold(told);
        await attempt({
          kind: hcwKind,
          camp,
          phone,
          params: details && params ? [...params.slice(0, 2), ...details] : params,
          idempotencyKey: [hcwKind, camp._id, entry.endedAt, phone].join('|'),
        });
      }
    }
    return result;
  } finally {
    running = false;
  }
}

/** Started by the server after startCampOneMessages, which decides whether the messages are on. */
export function startCampClosedMessages() {
  const run = () => runCampClosedSweep()
    .then((r) => {
      if (r.queued || r.blocked || r.failed) {
        console.log(`[camp-closed] queued=${r.queued} blocked=${r.blocked} incomplete=${r.incomplete} no phone=${r.noPhone} failed=${r.failed}`);
      }
    })
    .catch((err) => console.error('[camp-closed] sweep failed:', err?.message || err));
  setTimeout(run, 45_000).unref?.();
  setInterval(run, SWEEP_INTERVAL_MS).unref?.();
}
