/**
 * Healthcare worker scorecard: what is measured, and how camps become a score.
 *
 * Pure functions: no database, no clock. Missing information is never counted as a fault; a
 * measure with too little information is left out and the rest carry its weight.
 */
import { closureForClient } from '../campOps/campOps.closure.js';
import { isCampExecutedForPayout, resolvePunctuality } from '../campOps/campOps.lifecycle.js';
import { istMinutesOfDay, istTodayIso } from '../campOps/istTime.js';
import { parseTimeToMinutes } from '../campOps/campOps.helpers.js';
import { compareNames } from '../../utils/compareNames.js';

/** Changing a target, floor or weight changes past months too, until months can be locked. */
export const HCW_KPIS = Object.freeze([
  { key: 'kept', label: 'Camps kept', weight: 30, floor: 85, target: 98, help: 'Camps not cancelled because the worker backed out, came late, or had a grooming or knowledge issue.' },
  { key: 'punctuality', label: 'Punctuality', weight: 25, floor: 70, target: 95, help: 'Up to 5 minutes late counts in full, up to 15 minutes counts half, and later counts as zero.' },
  { key: 'selfie', label: 'In Selfie', weight: 15, floor: 70, target: 95, help: 'Selfie taken within 5 minutes of the start time and within 250 m of the clinic.' },
  { key: 'grooming', label: 'Attire and lab coat', weight: 15, floor: 80, target: 100, help: 'No issue marked for attire or lab coat.' },
  { key: 'escalations', label: 'No escalation', weight: 15, floor: 85, target: 100, help: 'No escalation about punctuality, grooming and knowledge, or SOP.' },
]);

export const SCORE_RULES = Object.freeze({
  minCamps: 5,
  /** Share of the scorecard's weight that must be measurable. */
  minWeight: 60,
  /** A measure needs information from this share of the worker's camps. */
  minMeasured: 0.5,
  graceMinutes: 5,
  strong: 85,
  onTrack: 70,
});

/** Cancellations the worker is answerable for. "HCW Unavailability" is not: nobody may have been free. */
const WORKER_LOST = new Set(['hcw_backout', 'punctuality', 'compliance_knowledge', 'grooming_issue']);
/** "HCW Backout" is left out: on a held camp it is about the worker who left, not the one who came. */
const WORKER_ESCALATIONS = new Set(['Punctuality Related', 'Grooming & Knowledge', 'SOP Not Followed']);
const PUNCTUALITY_POINTS = { Consistent: 1, Variable: 0.5, Irregular: 0 };
/** Server and In Time further apart than this are pointed out. */
const TIME_MISMATCH_MINUTES = 10;

const trim = (value) => (value == null ? '' : String(value).trim());
const day = (value) => trim(value).slice(0, 10);

/** One key per worker: the contact when linked, else name and phone. */
export function workerKey({ hcwContactId, hcwName, hcwContact } = {}) {
  if (trim(hcwContactId)) return `c:${trim(hcwContactId)}`;
  const name = trim(hcwName).toLowerCase();
  return name ? `n:${name}|${trim(hcwContact).replace(/\D/g, '').slice(-10)}` : '';
}

/** When the worker's own In Selfie reached the server, if it did on the camp day. */
function serverArrival(camp) {
  const history = Array.isArray(camp.hcwAssignmentHistory) ? camp.hcwAssignmentHistory : [];
  const since = trim(history.find((entry) => !entry.endedAt)?.assignedAt);
  const receipts = (Array.isArray(camp.selfieReceipts) ? camp.selfieReceipts : [])
    .filter((r) => r?.type === 'in' && r.source === 'executor' && trim(r.receivedAt) && (!since || r.receivedAt >= since))
    .sort((a, b) => (a.receivedAt < b.receivedAt ? -1 : 1));
  // Camps from before receipts were kept have the time and place of the latest selfie only.
  const first = receipts[0]
    || (trim(camp.executorGps?.capturedAt) ? { receivedAt: camp.executorGps.capturedAt, withinRadius: camp.executorGps.withinRadius } : null);
  if (!first) return null;
  const at = new Date(first.receivedAt);
  if (Number.isNaN(at.getTime()) || istTodayIso(at) !== day(camp.campDate)) return null;
  return { minutes: istMinutesOfDay(at), withinRadius: first.withinRadius ?? null };
}

const clock = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** A camp the worker held: 0 to 1 for each measure, or null when there is nothing to go on. */
function judgeHeld(camp) {
  const start = parseTimeToMinutes(camp.startTime);
  const server = serverArrival(camp);
  const typed = parseTimeToMinutes(camp.inTime);
  const arrival = server ? clock(server.minutes) : typed == null ? '' : clock(typed);
  const punctuality = start == null || !arrival ? '' : resolvePunctuality(camp.startTime, arrival);

  let selfie = null;
  if (server && start != null) {
    if (server.minutes - start > SCORE_RULES.graceMinutes || server.withinRadius === false) selfie = 0;
    else if (server.withinRadius === true) selfie = 1;
  }
  const checks = [trim(camp.attire), trim(camp.labCoat)].filter(Boolean);
  const escalation = trim(camp.anyEscalation);

  return {
    results: {
      kept: 1,
      punctuality: PUNCTUALITY_POINTS[punctuality] ?? null,
      selfie,
      grooming: checks.length ? Number(!checks.includes('Issues')) : null,
      escalations: Number(!WORKER_ESCALATIONS.has(escalation)),
    },
    arrival,
    arrivalSource: server ? 'server' : arrival ? 'in_time' : '',
    timeMismatch: Boolean(server && typed != null && Math.abs(server.minutes - typed) > TIME_MISMATCH_MINUTES),
    note: WORKER_ESCALATIONS.has(escalation) ? escalation : '',
  };
}

/**
 * Turn one camp into what it says about each worker.
 * `skipped` says why a camp counts for nobody: open (not marked executed yet), unnamed (lost to a
 * worker reason, but the worker was not kept), other (not about the worker).
 */
export function judgeCamp(camp = {}) {
  const base = { campId: trim(camp.campId), id: String(camp._id || ''), date: day(camp.campDate), startTime: trim(camp.startTime), city: trim(camp.city), clientName: trim(camp.clientName) };
  const person = (source) => ({
    key: workerKey(source),
    name: trim(source.hcwName),
    category: trim(source.hcwCategory),
  });

  if (['cancelled', 'rejected'].includes(trim(camp.status))) {
    const reason = trim(camp.closureSubReason);
    if (trim(camp.status) !== 'cancelled' || trim(camp.cancelledBy) === 'brand' || !WORKER_LOST.has(reason)) return { skipped: 'other' };
    const history = Array.isArray(camp.hcwAssignmentHistory) ? camp.hcwAssignmentHistory : [];
    const entry = [...history].reverse().find((e) => e.endReason === 'cancelled_by_tylo') || (workerKey(camp) ? camp : null);
    const worker = entry ? person(entry) : null;
    if (!worker?.key) return { skipped: 'unnamed' };
    const label = trim(camp.closureSubReasonLabel) || closureForClient(camp, 'Cancelled by Tylo').reason;
    return { worker, camp: { ...base, held: false, results: { kept: 0, punctuality: null, selfie: null, grooming: null, escalations: null }, arrival: '', arrivalSource: '', timeMismatch: false, note: label } };
  }

  if (!isCampExecutedForPayout(camp)) return { skipped: 'open' };
  const worker = person(camp);
  if (!worker.key) return { skipped: 'other' };
  return { worker, camp: { ...base, held: true, ...judgeHeld(camp) } };
}

const round1 = (n) => Math.round(n * 10) / 10;

/** Score one worker's camps. `score` is null, with `reason`, when there is not enough to go on. */
export function scoreCamps(camps = []) {
  const kpis = HCW_KPIS.map((kpi) => {
    // Everything but "kept" can only be seen on camps that were held.
    const pool = kpi.key === 'kept' ? camps : camps.filter((c) => c.held);
    const measured = pool.map((c) => c.results[kpi.key]).filter((v) => v != null);
    const counts = measured.length > 0 && measured.length >= pool.length * SCORE_RULES.minMeasured;
    const percent = measured.length ? (measured.reduce((a, b) => a + b, 0) / measured.length) * 100 : null;
    const points = counts ? Math.max(0, Math.min(100, ((percent - kpi.floor) / (kpi.target - kpi.floor)) * 100)) : null;
    return { key: kpi.key, percent: percent == null ? null : round1(percent), points, measured: measured.length, camps: pool.length };
  });
  const weightOf = (key) => HCW_KPIS.find((k) => k.key === key).weight;
  const used = kpis.filter((k) => k.points != null);
  const weight = used.reduce((sum, k) => sum + weightOf(k.key), 0);
  const raw = weight ? used.reduce((sum, k) => sum + k.points * weightOf(k.key), 0) / weight : null;

  let reason = '';
  if (camps.length < SCORE_RULES.minCamps) reason = 'few_camps';
  else if (weight < SCORE_RULES.minWeight) reason = 'few_details';
  const score = reason ? null : Math.round(raw);
  const band = score == null ? 'none' : score >= SCORE_RULES.strong ? 'strong' : score >= SCORE_RULES.onTrack ? 'on_track' : 'support';
  return { score, band, reason, weight, kpis: kpis.map((k) => ({ ...k, points: k.points == null ? null : Math.round(k.points) })) };
}

/** Every worker in a set of camps, by name: a list to coach from, not a ranking. */
export function scoreWorkers(campList = []) {
  const workers = new Map();
  const skipped = { open: 0, unnamed: 0 };
  for (const row of campList) {
    const judged = judgeCamp(row);
    if (judged.skipped) {
      if (judged.skipped in skipped) skipped[judged.skipped] += 1;
      continue;
    }
    const { worker, camp } = judged;
    const known = workers.get(worker.key);
    if (known) {
      known.camps.push(camp);
      // The latest camp has the current spelling of the name.
      if (camp.date >= known.asOf) Object.assign(known, { name: worker.name || known.name, category: worker.category || known.category, asOf: camp.date });
    } else {
      workers.set(worker.key, { ...worker, asOf: camp.date, camps: [camp] });
    }
  }
  const rows = [...workers.values()].map(({ asOf, camps, ...worker }) => ({
    ...worker,
    camps: camps.sort((a, b) => (a.date === b.date ? a.startTime.localeCompare(b.startTime) : a.date < b.date ? 1 : -1)),
    ...scoreCamps(camps),
  }));
  rows.sort((a, b) => compareNames(a.name, b.name));
  return { rows, skipped };
}
