/**
 * Message 7: asks the contact person for feedback once a camp is marked complete. Off unless CAMP_ONE_MESSAGES_ENABLED=true.
 *
 * | Version | When |
 * | --- | --- |
 * | 7C feedbackProblem | a problem the client would notice was recorded, or the coordinator says there was one |
 * | 7B feedbackLate | the HCW arrived more than 15 minutes late |
 * | 7A feedbackSmooth | neither, with the number of people screened |
 * | feedbackNeutral | no patient count, or the coordinator did not confirm in time how the camp went |
 *
 * Once per camp, from 10 AM (IST) on the day after the camp, for camps marked complete by then. A camp marked
 * complete later is not asked about. The night in between gives the coordinator time to call about a problem.
 *
 * When nothing explains why a camp was not fully chargeable, or why the HCW left early, the message waits
 * until 12 noon for the coordinator to say whether there was a problem (`feedbackCheck` on the camp).
 */
import { env } from '../../config/env.js';
import { setFieldsByIds } from '../../store/persistence.js';
import { whatsapp } from '../whatsapp/index.js';
import { findMany } from '../whatsapp/whatsapp.atomic.js';
import { sendCoordinatorAlert } from './campCoordinatorAlerts.js';
import {
  FEEDBACK, FEEDBACK_STATUS, lowRatingText, noteLowAlert, openFeedbackRequest, settleFeedbackRequest, unalertedLowAnswers,
} from './campFeedback.js';
import { addDays, campDay, contactOf } from './campMessageLayout.js';
import { SELECT, SETTLE_MS, msOf, paramsFor, sendCampOneMessage, within } from './campOneMessages.js';
import { onlyMessaged } from './campOnePilot.js';
import { CAMP_ONE_TEMPLATES } from './campOneTemplates.js';
import { leftEarlyMinutes, lateMinutes, peopleScreened } from './campOutcome.js';
import { normalizeAnyEscalation } from './campOps.lifecycle.js';
import { CampOpsCamp } from './campOps.model.js';
import { istMinutesOfDay, istTodayIso } from './istTime.js';

const SWEEP_INTERVAL_MS = 5 * 60_000;
const HOURS = { from: 10 * 60, until: 20 * 60 };
const CONFIRM_UNTIL = 12 * 60;
/** An answer that comes in at night is alerted from 8 AM. */
const LOW_ALERT_HOURS = { from: 8 * 60, until: 21 * 60 };
/** Covers the camp day and the day after it. */
const WINDOW_MS = 2 * 24 * 60 * 60_000;
const LATE_MINUTES = 15;
const EARLY_MINUTES = 30;
const MAX_CAMPS = 2000;
const KINDS = ['feedbackSmooth', 'feedbackLate', 'feedbackProblem', 'feedbackNeutral'];
const PROBLEMS = new Set(['HCW Backout', 'HCW Unavailability', 'Device / Inventory Issue', 'Grooming & Knowledge', 'SOP Not Followed']);

const feedbackDay = (camp) => addDays(campDay(camp), 1);
/** Marked complete by 10 AM on the day after the camp. Bulk bookings are never asked about. */
const isComplete = (camp) => !camp.bulkBooking && camp.status === 'executed' && !camp.campDateUnconfirmed && /^\d{4}-\d{2}-\d{2}$/.test(campDay(camp))
  && msOf(camp.markedCompleteAt) != null && msOf(camp.markedCompleteAt) <= Date.parse(`${feedbackDay(camp)}T10:00:00+05:30`);

/** Why the coordinator must say how the camp went; '' when what they recorded already tells. */
export function unclearReason(camp) {
  if (normalizeAnyEscalation(camp.anyEscalation) !== 'No Escalation') return '';
  if (['Non-Chargeable', 'Partial'].includes(camp.chargeableStatus)) return `Camp is marked ${camp.chargeableStatus}, with no problem recorded`;
  const early = leftEarlyMinutes(camp);
  return early > EARLY_MINUTES ? `HCW left ${early} minutes early, with no problem recorded` : '';
}

/** Whether the request can still go, today or tomorrow. */
const isStillAhead = (camp, now) => istTodayIso(now) <= feedbackDay(camp);

/** True while the coordinator's answer still decides the message. */
export function isFeedbackCheckOpen(camp, now = new Date()) {
  return isComplete(camp) && !camp.feedbackCheck?.result && Boolean(unclearReason(camp)) && isStillAhead(camp, now)
    && (istTodayIso(now) < feedbackDay(camp) || istMinutesOfDay(now) < CONFIRM_UNTIL);
}

/** Which version fits. Pure. */
export function feedbackVersion(camp) {
  const escalation = normalizeAnyEscalation(camp.anyEscalation);
  const late = lateMinutes(camp);
  const result = camp.feedbackCheck?.result;
  if (PROBLEMS.has(escalation) || result === 'problem') return 'feedbackProblem';
  if (escalation === 'Punctuality Related') return late > 0 ? 'feedbackLate' : 'feedbackProblem';
  if (late > LATE_MINUTES) return 'feedbackLate';
  if (unclearReason(camp) && result !== 'ok') return 'feedbackNeutral';
  // The approved sentence says "people were screened", so it needs two or more.
  return peopleScreened(camp) > 1 ? 'feedbackSmooth' : 'feedbackNeutral';
}

const isSettled = (camp, now) => now.getTime() - msOf(camp.markedCompleteAt) >= SETTLE_MS;
const isFeedbackTime = (camp, now) => isStillAhead(camp, now) && istTodayIso(now) === feedbackDay(camp) && within(HOURS, istMinutesOfDay(now));

/** The version due now, or null. Pure. */
export function dueFeedback(camp, now = new Date()) {
  if (!isComplete(camp) || isFeedbackCheckOpen(camp, now)) return null;
  return isSettled(camp, now) && isFeedbackTime(camp, now) ? feedbackVersion(camp) : null;
}

/** The coordinator says whether there was a problem. Only this field, so a colleague saving the camp loses nothing. */
export async function saveFeedbackCheck(camp, { result, actor = null, now = new Date() }) {
  const feedbackCheck = { result, at: now.toISOString(), byEmail: actor?.email || '' };
  const { failed } = await setFieldsByIds('camp_ops_camps', [{ id: String(camp._id), set: { feedbackCheck } }]);
  if (failed.length) throw new Error(`feedback check not saved: ${failed[0].error}`);
}

/** Tells the coordinator and their reporting manager about 1 and 2 star answers. The sweep sends the ones from the night. */
export async function alertLowRating(row, camp, now = new Date()) {
  if (!within(LOW_ALERT_HOURS, istMinutesOfDay(now))) return;
  await sendCoordinatorAlert({ camp, event: 'lowRating', what: lowRatingText(row.ratings), ref: row.submittedAt, now });
  await noteLowAlert(row._id, now);
}

const plain = (row) => (row?.toObject ? row.toObject() : row);

let running = false;

/** @param {{ now?: Date, enabled?: boolean }} [opts] */
export async function runCampFeedbackSweep({ now = new Date(), enabled = env.campOneMessagesEnabled } = {}) {
  if (!enabled) return { skipped: 'off' };
  if (running) return { skipped: 'already_running' };
  running = true;
  const result = { queued: 0, blocked: 0, incomplete: 0, noPhone: 0, failed: 0, alerts: 0 };
  const attempt = async (what, camp, work) => {
    try {
      await work();
    } catch (err) {
      result.failed += 1;
      console.error(`[camp-feedback] ${what} for ${camp.campId || camp._id} failed:`, err?.code || err?.message);
    }
  };
  try {
    // An alert is raised as the answer arrives; this repeats it in case that failed.
    for (const row of await unalertedLowAnswers(now)) {
      await attempt('low rating alert', row, async () => {
        const camp = plain(await CampOpsCamp.findOne({ _id: row._id, isDeleted: false }));
        if (camp) await alertLowRating(row, camp, now);
      });
    }

    const camps = onlyMessaged((await CampOpsCamp.find({
      isDeleted: false, status: 'executed', markedCompleteAt: { $gte: new Date(now.getTime() - WINDOW_MS).toISOString() },
    }).select(SELECT).limit(MAX_CAMPS).maxTime(8000)).map(plain));
    if (!camps.length) return result;

    for (const camp of camps) {
      if (!isComplete(camp) || !isStillAhead(camp, now) || !isSettled(camp, now)) continue;
      const unclear = isFeedbackCheckOpen(camp, now);
      if (!unclear && feedbackVersion(camp) !== 'feedbackProblem') continue;
      await attempt('coordinator alert', camp, async () => {
        const { notified } = await sendCoordinatorAlert({
          camp, ref: camp.markedCompleteAt, now, ...(unclear ? { event: 'confirmFeedback', what: unclearReason(camp) } : { event: 'problemCamp' }),
        });
        result.alerts += notified;
      });
    }

    // Checked before sending: a refused message is recorded as final and would not be tried again.
    const ready = {};
    for (const kind of KINDS) ready[kind] = await whatsapp.isTemplateReady(CAMP_ONE_TEMPLATES[kind]);

    const { data: rows } = await findMany(FEEDBACK, { _id: { $in: camps.map((camp) => String(camp._id)) } }, { limit: null, withTotal: false });
    const rowOf = new Map(rows.map((row) => [row._id, row]));
    for (const camp of camps.filter((c) => isFeedbackTime(c, now))) {
      const row = rowOf.get(String(camp._id));
      const kind = row?.status === FEEDBACK_STATUS.SENDING ? row.version : dueFeedback(camp, now);
      if (!kind || !ready[kind] || (row && row.status !== FEEDBACK_STATUS.SENDING)) continue;
      // The number the link was made for, even if the contact person was changed since.
      const phone = row?.contactPhone || contactOf(camp).phone;
      const params = paramsFor(kind, camp, now);
      if (!phone) result.noPhone += 1;
      else if (!params) result.incomplete += 1;
      if (!phone || !params) continue;
      await attempt('message 7', camp, async () => {
        const { row: request, url } = await openFeedbackRequest(camp, { version: kind, now });
        if (request.status !== FEEDBACK_STATUS.SENDING) return;
        // 7C says the coordinator has been informed, so that comes first.
        if (kind === 'feedbackProblem') await sendCoordinatorAlert({ camp, event: 'problemCamp', ref: camp.markedCompleteAt, now });
        const outcome = await sendCampOneMessage({ kind, camp, phone, params, buttonUrl: url, idempotencyKey: `feedback|${camp._id}||` });
        if (outcome in result) result[outcome] += 1;
        await settleFeedbackRequest(request._id, outcome !== 'blocked');
      });
    }
    return result;
  } finally {
    running = false;
  }
}

export function startCampFeedback() {
  if (!env.campOneMessagesEnabled) return false;
  const run = () => runCampFeedbackSweep()
    .then((r) => {
      if (r.queued || r.blocked || r.incomplete || r.noPhone || r.failed) {
        console.log(`[camp-feedback] queued=${r.queued} blocked=${r.blocked} incomplete=${r.incomplete} no phone=${r.noPhone} failed=${r.failed}`);
      }
    })
    .catch((err) => console.error('[camp-feedback] sweep failed:', err?.message || err));
  setTimeout(run, 75_000).unref?.();
  setInterval(run, SWEEP_INTERVAL_MS).unref?.();
  console.log('[camp-feedback] feedback requests to contact persons are on');
  return true;
}
