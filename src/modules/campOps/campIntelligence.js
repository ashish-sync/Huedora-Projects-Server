/**
 * Camp intelligence: which camps need someone to act, how today is going, and how a period compares
 * with the one before. Plain rules over camp records: no AI, no database, nothing is changed.
 *
 * Used by Zen for the Tylo team (audience 'team') and for clients (audience 'client', in the web
 * portal and on WhatsApp), so both sides always work from the same facts. Clients get their own
 * wording, and never internal matters such as review delays, approvals or unfinished paperwork.
 */
import { formatTime } from '../../utils/dateFormat.js';
import { parseTimeToMinutes } from './campOps.helpers.js';
import {
  isCampExecutedForPayout,
  normalizePunctuality,
  resolveCancelledClosureExecutionStatus,
  resolvePunctuality,
} from './campOps.lifecycle.js';
import { MONITORING_EXCEPTION, isCancelledForMonitoring, projectCampMonitoring } from './campOps.monitoring.js';
import { resolveRequestReviewBoardStatus } from './campOps.requestReview.js';
import { istMinutesOfDay, istTodayIso } from './istTime.js';

/** Days before and after today that are checked for camps needing action. */
export const ATTENTION_DAYS = Object.freeze({ back: 7, ahead: 3 });
/** An HCW who is this late with no selfie is urgent. */
const NO_SHOW_URGENT_MINUTES = 30;
/** Fewer camps than this say nothing reliable about a pattern. */
const MIN_PATTERN = 3;

export const URGENCY = Object.freeze({ URGENT: 'urgent', SOON: 'soon', CHECK: 'check' });
const URGENCY_RANK = { urgent: 0, soon: 1, check: 2 };

/** Every reason a camp can be listed, in the words used for counts. */
export const ATTENTION_LABEL = Object.freeze({
  no_hcw: 'no HCW yet',
  hcw_approval: 'HCW clash waiting for approval',
  not_reached: 'HCW not checked in',
  wrong_place: 'selfie away from the clinic',
  late: 'HCW reached late',
  details_needed: 'details needed',
  review: 'request not reviewed',
  weather: 'weather risk',
  not_closed: 'camp over but not closed',
});

/** What a list of camps needs. Loading only this keeps Zen quick: a full camp record is many times larger. */
export const CAMP_LIST_FIELDS = [
  '_id', 'campId', 'campDate', 'startTime', 'endTime', 'clientName', 'doctorName', 'city', 'district', 'state', 'stateName',
  'latitude', 'longitude', 'status', 'requestReviewStatus', 'requestIncomplete', 'submittedAt', 'assignmentStatus',
  'hcwContactId', 'hcwName', 'hcwGapOverridePendingApproval', 'executionStatus', 'inTime', 'outTime', 'isDeleted',
].join(' ');
/** With the selfie and location, which only today's camps are judged on. */
export const CAMP_TODAY_FIELDS = `${CAMP_LIST_FIELDS} executionDocuments inTimeSelfieUrl executorGps`;
/** What summarizePeriod counts. */
export const CAMP_PERIOD_FIELDS = [
  'campDate', 'startTime', 'city', 'district', 'state', 'status', 'executionStatus', 'assignmentRefusalReason', 'cancelledBy',
  'inTime', 'punctuality', 'actualPatients', 'isDeleted',
].join(' ');

/**
 * The reads that find every camp needing action in some days: today's camps with their selfies, and
 * only the unfinished ones on other days (a finished or cancelled camp on another day needs nothing).
 * @returns {{ days: { from: string, to: string }, where: object, fields: string }[]}
 */
export function attentionReads({ from, to }, today) {
  const open = { status: { $nin: ['executed', 'cancelled', 'rejected'] } };
  const reads = [
    { days: { from, to: to < today ? to : addDaysIso(today, -1) }, where: open, fields: CAMP_LIST_FIELDS },
    { days: { from: from > today ? to : today, to: to < today ? from : today }, where: {}, fields: CAMP_TODAY_FIELDS },
    { days: { from: from > today ? from : addDaysIso(today, 1), to }, where: open, fields: CAMP_LIST_FIELDS },
  ];
  return reads.filter(({ days }) => days.from <= days.to);
}

const text = (value) => String(value ?? '').trim();
export const campDayOf = (camp) => text(camp?.campDate).slice(0, 10);

export function addDaysIso(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

export const isCampCancelled = (camp) => isCancelledForMonitoring(camp);
export const isCampDone = (camp) => !isCampCancelled(camp) && (text(camp.status) === 'executed' || isCampExecutedForPayout(camp));
const isRequest = (camp) => ['pending_review', 'draft', ''].includes(text(camp.status)) && !isCampDone(camp);
const hasHcw = (camp) => text(camp.assignmentStatus) === 'Assigned' || Boolean(text(camp.hcwContactId) || text(camp.hcwName));

/**
 * Where one camp stands right now:
 * cancelled | request | no_hcw | upcoming | due (today, not started) | reached | not_reached | done | open (past, not closed)
 * @param {object|null} [live] today's monitoring row; worked out here when left out. null = this person may not see it.
 */
export function campState(camp, now = new Date(), live) {
  if (isCampCancelled(camp)) return 'cancelled';
  if (isCampDone(camp)) return 'done';
  if (isRequest(camp)) return 'request';
  const today = istTodayIso(now);
  const day = campDayOf(camp);
  if (day < today) return 'open';
  if (!hasHcw(camp)) return 'no_hcw';
  if (day > today) return 'upcoming';
  if (text(camp.outTime)) return 'done';
  const row = live === undefined ? projectCampMonitoring(camp, now) : live;
  if (text(camp.inTime) || row?.selfieStatus === 'uploaded') return 'reached';
  return row?.selfieStatus === 'missing' ? 'not_reached' : 'due';
}

const whenWords = (days) => (days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`);

function teamIssues(camp, { days, state, live, lateBy, now }) {
  const issues = [];
  const add = (code, urgency, reason, nextStep) => issues.push({ code, urgency, reason, nextStep });
  const start = formatTime(camp.startTime);
  if (state === 'open' || (state === 'request' && days < 0)) {
    const past = -days;
    const reason = state === 'request'
      ? 'The camp date has passed and the request was never reviewed'
      : hasHcw(camp)
        ? `The camp was ${past === 1 ? 'yesterday' : `${past} days ago`} and is not marked executed`
        : 'The camp date has passed with no HCW assigned';
    add('not_closed', past >= 3 ? URGENCY.SOON : URGENCY.CHECK, reason,
      state === 'open' && hasHcw(camp) ? 'Complete the execution details, or record why it did not happen' : 'Cancel the camp, or agree a new date with the client');
    return issues;
  }
  if (state === 'request') {
    const review = resolveRequestReviewBoardStatus(camp, now);
    const close = days <= 1;
    if (review === 'information_requested') {
      if (days <= ATTENTION_DAYS.ahead) add('details_needed', close ? URGENCY.URGENT : URGENCY.SOON, `The camp is ${whenWords(days)} and the client still has to send details`, 'Call the client’s SPOC for the missing details');
    } else if (review === 'review_overdue' || close) {
      add('review', close ? URGENCY.URGENT : URGENCY.SOON,
        close ? `The camp is ${whenWords(days)} and the request is not reviewed` : 'The request has waited longer than six working hours for review', 'Approve it, refuse it or ask for details');
    }
    return issues;
  }
  if (state === 'no_hcw' && days <= ATTENTION_DAYS.ahead) {
    const hiring = text(camp.assignmentStatus) === 'Hiring Requested';
    add('no_hcw', days <= 1 ? URGENCY.URGENT : URGENCY.SOON,
      `The camp is ${whenWords(days)}${start ? ` at ${start}` : ''} and ${hiring ? 'the hiring request is still open' : 'no HCW is assigned'}`,
      days === 0 ? 'Assign an HCW now, or call the client to move the camp' : hiring ? 'Follow up on the hiring request, or assign another HCW' : 'Assign an HCW');
  }
  if (camp.hcwGapOverridePendingApproval && hasHcw(camp) && days >= 0 && days <= ATTENTION_DAYS.ahead && state !== 'done') {
    add('hcw_approval', days <= 1 ? URGENCY.URGENT : URGENCY.SOON, 'The HCW has another camp too close in time, and this is waiting for approval', 'Ask the Reporting Manager to approve, or choose another HCW');
  }
  if (days !== 0) return issues;
  if (state === 'not_reached') {
    add('not_reached', lateBy > NO_SHOW_URGENT_MINUTES ? URGENCY.URGENT : URGENCY.SOON,
      `No in-time selfie, ${lateBy} minutes after the ${start} start`, 'Call the HCW, then update the client');
  }
  if (state === 'reached' || state === 'done') {
    const away = (live?.exceptions || []).find((e) => e.code === MONITORING_EXCEPTION.GPS_MISMATCH);
    if (away && state === 'reached') {
      add('wrong_place', URGENCY.SOON, `The selfie was taken ${live.distanceMeters ? `${live.distanceMeters.toLocaleString('en-IN')} m from` : 'away from'} the clinic`, 'Call the HCW and confirm the clinic address');
    }
    if (state === 'reached' && resolvePunctuality(camp.startTime, camp.inTime) === 'Irregular') {
      add('late', URGENCY.CHECK, `The HCW reached at ${formatTime(camp.inTime)} for a ${start} start`, 'Check that the doctor and client know');
    }
  }
  return issues;
}

function clientIssues(camp, { days, state, live, now }) {
  const issues = [];
  const add = (code, urgency, reason, nextStep) => issues.push({ code, urgency, reason, nextStep });
  const ASK = 'Ask your Tylo coordinator for an update';
  if (days < 0) return issues;
  if (state === 'request') {
    if (resolveRequestReviewBoardStatus(camp, now) === 'information_requested') {
      add('details_needed', days <= 1 ? URGENCY.URGENT : URGENCY.SOON, 'We need a few more details from your team to confirm this camp', 'Send the details to your Tylo coordinator');
    } else if (days <= 1) add('review', URGENCY.CHECK, `The camp is ${whenWords(days)} and is still being confirmed`, ASK);
    return issues;
  }
  if ((state === 'no_hcw' || camp.hcwGapOverridePendingApproval) && days <= 1 && state !== 'done') {
    add('no_hcw', URGENCY.SOON, `The Health Care Worker for ${whenWords(days)} is still being arranged`, ASK);
  }
  if (days !== 0) return issues;
  if (state === 'not_reached') add('not_reached', URGENCY.SOON, `The Health Care Worker has not checked in yet for the ${formatTime(camp.startTime)} start`, ASK);
  if (state === 'reached' && (live?.exceptions || []).some((e) => e.code === MONITORING_EXCEPTION.GPS_MISMATCH)) {
    add('wrong_place', URGENCY.CHECK, 'The arrival selfie does not match the clinic location', 'Your Tylo coordinator can confirm where the Health Care Worker is');
  }
  if (state === 'reached' && resolvePunctuality(camp.startTime, camp.inTime) === 'Irregular') {
    add('late', URGENCY.CHECK, `The Health Care Worker reached at ${formatTime(camp.inTime)} for a ${formatTime(camp.startTime)} start`, ASK);
  }
  return issues;
}

/**
 * Why one camp needs someone to act, most urgent first; empty when it does not.
 * @param {object} camp
 * @param {{ now?: Date, audience?: 'team'|'client', weather?: { high: boolean, reason: string, advice: string } | null, live?: object|null }} [options]
 *   live: today's monitoring row, or null when this person may not see it
 */
export function campAttention(camp, { now = new Date(), audience = 'team', weather = null, live } = {}) {
  const day = campDayOf(camp);
  if (!day || camp.isDeleted) return [];
  const today = istTodayIso(now);
  const row = live === undefined && day === today ? projectCampMonitoring(camp, now) : live || null;
  const state = campState(camp, now, row);
  if (state === 'cancelled') return [];
  const days = daysBetween(today, day);
  const start = parseTimeToMinutes(camp.startTime);
  const context = { days, state, live: row, lateBy: start == null ? 0 : Math.max(0, istMinutesOfDay(now) - start), now };
  const issues = audience === 'client' ? clientIssues(camp, context) : teamIssues(camp, context);
  if (weather && days >= 0 && ['no_hcw', 'upcoming', 'due'].includes(state)) {
    issues.push({
      code: 'weather',
      urgency: weather.high ? URGENCY.SOON : URGENCY.CHECK,
      reason: `${weather.reason} ${whenWords(days)}`,
      nextStep: audience === 'client' ? 'Keep some waiting space indoors, and allow extra travel time' : weather.advice,
    });
  }
  return issues.sort((a, b) => URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency]);
}

/**
 * Every camp that needs action, most urgent and soonest first.
 * @param {object[]} camps
 * @param {{ now?: Date, audience?: string, weatherFor?: (camp) => object|null, liveFor?: (camp) => object|null|undefined, codes?: string[]|null }} [options]
 *   codes: only these reasons
 * @returns {{ camp: object, issues: object[], urgency: string }[]}
 */
export function listAttention(camps, { now = new Date(), audience = 'team', weatherFor = () => null, liveFor = () => undefined, codes = null } = {}) {
  const today = istTodayIso(now);
  const rows = [];
  for (const camp of camps) {
    const issues = campAttention(camp, { now, audience, weather: weatherFor(camp), live: liveFor(camp) }).filter((i) => !codes || codes.includes(i.code));
    if (issues.length) rows.push({ camp, issues, urgency: issues[0].urgency });
  }
  // Today and later before days that are already over
  const order = (r) => `${URGENCY_RANK[r.urgency]}${campDayOf(r.camp) < today ? 1 : 0}${campDayOf(r.camp)}${text(r.camp.startTime).padStart(5, '0')}`;
  return rows.sort((a, b) => order(a).localeCompare(order(b)));
}

/** How one day is going: how many camps, and how many in each state (see campState). */
export function daySnapshot(camps, day, now = new Date(), liveFor = () => undefined) {
  const states = { request: 0, no_hcw: 0, upcoming: 0, due: 0, reached: 0, not_reached: 0, done: 0, open: 0, cancelled: 0 };
  const rows = [];
  for (const camp of camps) {
    if (campDayOf(camp) !== day || camp.isDeleted) continue;
    const state = campState(camp, now, liveFor(camp));
    states[state] += 1;
    rows.push({ camp, state });
  }
  return { day, total: rows.length - states.cancelled - states.request, states, rows };
}

// ── a period, and the one before it ─────────────────────────────────────────

const endOfMonth = (iso) => {
  const [y, m] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

/**
 * The fair period to compare with. A month still running is compared with the same days of the month
 * before (1 to 24 December with 1 to 24 November); a finished month with the whole month before;
 * anything else with the same number of days just before it.
 */
export function comparisonPeriods({ from, to }, now = new Date()) {
  const today = istTodayIso(now);
  const end = to > today && from <= today ? today : to;
  const current = { from, to: end };
  if (from.endsWith('-01') && from.slice(0, 7) === to.slice(0, 7) && to === endOfMonth(from)) {
    const prevFrom = `${addDaysIso(from, -1).slice(0, 7)}-01`;
    const prevEnd = endOfMonth(prevFrom);
    const sameDay = `${prevFrom.slice(0, 8)}${end.slice(8)}`;
    return { current, previous: { from: prevFrom, to: end === to || sameDay > prevEnd ? prevEnd : sameDay } };
  }
  const length = daysBetween(from, end) + 1;
  return { current, previous: { from: addDaysIso(from, -length), to: addDaysIso(from, -1) } };
}

function topOf(counts, limit) {
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([name, count]) => ({ name, count }));
}
const cityOf = (camp) => text(camp.city) || text(camp.district);
const countBy = (camps, pick) => {
  const counts = new Map();
  for (const camp of camps) {
    const key = pick(camp);
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
};
const percent = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : null);

/** Figures for one period. "Due" camps are those whose day is over, plus today's that are done or cancelled. */
export function summarizePeriod(camps, now = new Date()) {
  const today = istTodayIso(now);
  const due = camps.filter((c) => !c.isDeleted && text(c.status) !== 'rejected' && campDayOf(c)
    && (campDayOf(c) < today || (campDayOf(c) === today && (isCampDone(c) || isCampCancelled(c)))));
  const done = due.filter(isCampDone);
  const cancelled = due.filter(isCampCancelled);
  const closure = countBy(cancelled, (c) => resolveCancelledClosureExecutionStatus(c));
  const rated = done.map((c) => normalizePunctuality(c.punctuality) || resolvePunctuality(c.startTime, c.inTime)).filter(Boolean);
  const onTime = rated.filter((p) => p === 'Consistent').length;
  return {
    due: due.length,
    done: done.length,
    doneRate: percent(done.length, due.length),
    cancelled: cancelled.length,
    cancelledByClient: closure.get('Cancelled by Client') || 0,
    cancelledByTylo: closure.get('Cancelled by Tylo') || 0,
    open: due.length - done.length - cancelled.length,
    screened: done.reduce((n, c) => n + (Number(c.actualPatients) > 0 ? Number(c.actualPatients) : 0), 0),
    rated: rated.length,
    onTimeRate: percent(onTime, rated.length),
    topCities: topOf(countBy(due, cityOf), 3),
    // One city behind most of the cancellations or late arrivals
    hotspots: [
      ['cancelled', cancelled],
      ['late', done.filter((c) => (normalizePunctuality(c.punctuality) || resolvePunctuality(c.startTime, c.inTime)) === 'Irregular')],
    ].flatMap(([kind, list]) => {
      const [top] = topOf(countBy(list, cityOf), 1);
      return top && list.length >= MIN_PATTERN && top.count >= 2 && top.count / list.length >= 0.5 ? [{ kind, city: top.name, count: top.count, of: list.length }] : [];
    }),
  };
}
