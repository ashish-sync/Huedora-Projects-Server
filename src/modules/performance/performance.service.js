/** Healthcare worker scores for a month, worked out from the camps each time they are opened. */
import { AppError } from '../../utils/helpers.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { istTodayIso } from '../campOps/istTime.js';
import { HCW_KPIS, SCORE_RULES, scoreWorkers } from './hcwScore.js';

const TREND_MONTHS = 3;

const CAMP_SELECT = [
  '_id', 'campId', 'campDate', 'startTime', 'city', 'clientName', 'status', 'cancelledBy', 'executionStatus',
  'closureReasonCategory', 'closureReasonCode', 'closureSubReason', 'closureSubReasonLabel',
  'hcwContactId', 'hcwName', 'hcwContact', 'hcwCategory', 'hcwAssignmentHistory',
  'inTime', 'selfieReceipts', 'executorGps', 'attire', 'labCoat', 'anyEscalation', 'isDeleted',
].join(' ');

function shiftMonth(month, by) {
  const d = new Date(`${month}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + by);
  return d.toISOString().slice(0, 7);
}

/** 'YYYY-MM', this month if left out. A future month has nothing to score. */
export function resolveMonth(value, now = new Date()) {
  const current = istTodayIso(now).slice(0, 7);
  const month = String(value || '').trim() || current;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new AppError('Choose a month', 400, 'VALIDATION_ERROR');
  if (month > current) throw new AppError('Choose this month or an earlier one', 400, 'VALIDATION_ERROR');
  return month;
}

/** Includes archived camps: a score must not change because a camp was filed away. */
async function loadCamps(from, to) {
  const rows = await CampOpsCamp.find({ isDeleted: false, campDate: { $gte: from, $lte: to } }).select(CAMP_SELECT).maxTime(15000);
  return (rows || []).map((row) => (row?.toObject ? row.toObject() : row));
}

export async function buildHcwScorecards(monthValue, { now = new Date() } = {}) {
  const month = resolveMonth(monthValue, now);
  const today = istTodayIso(now);
  const months = Array.from({ length: TREND_MONTHS }, (_, i) => shiftMonth(month, i - TREND_MONTHS + 1));
  const monthEnd = `${month}-31`;
  const camps = await loadCamps(`${months[0]}-01`, monthEnd < today ? monthEnd : today);

  const byMonth = months.map((m) => scoreWorkers(camps.filter((c) => String(c.campDate).startsWith(m))));
  const { rows, skipped } = byMonth.at(-1);
  const trends = byMonth.map((result) => new Map(result.rows.map((row) => [row.key, row.score])));
  return {
    month,
    kpis: HCW_KPIS,
    rules: SCORE_RULES,
    skipped,
    rows: rows.map((row) => ({ ...row, trend: months.map((m, i) => ({ month: m, score: trends[i].get(row.key) ?? null })) })),
  };
}
