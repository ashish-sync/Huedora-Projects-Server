/**
 * Operations Dashboard → camp activity over time and previous-period window.
 * Pure helpers on plain YYYY-MM-DD dates (UTC arithmetic, no time zones involved).
 */
const DAY_MS = 86400000;
const MAX_DAILY_SPAN = 31;
const MAX_WEEKLY_SPAN = 184;
const MAX_MONTHS = 24;

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;

function toUtc(iso) {
  const match = ISO_DAY.exec(String(iso || ''));
  if (!match) return null;
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(time) ? null : time;
}

function toIso(time) {
  return new Date(time).toISOString().slice(0, 10);
}

/** The window of equal length that ends the day before `fromIso`. Null without both dates. */
export function previousPeriod(fromIso, toIsoDay) {
  const from = toUtc(fromIso);
  const to = toUtc(toIsoDay);
  if (from == null || to == null || to < from) return null;
  const days = Math.round((to - from) / DAY_MS) + 1;
  return { from: toIso(from - days * DAY_MS), to: toIso(from - DAY_MS), days };
}

function monthStart(time) {
  const d = new Date(time);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function nextMonth(time) {
  const d = new Date(time);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/**
 * @param {{ date: string, cancelled: boolean }[]} entries one per counted camp
 * @returns {{ unit: 'day'|'week'|'month', points: object[], truncated: boolean }}
 */
export function buildCampTrend(entries = [], { fromIso = '', toIso: toIsoDay = '' } = {}) {
  const dated = entries
    .map((entry) => ({ time: toUtc(entry.date), cancelled: Boolean(entry.cancelled) }))
    .filter((entry) => entry.time != null);

  let first = toUtc(fromIso);
  let last = toUtc(toIsoDay);
  for (const { time } of dated) {
    if (!fromIso && (first == null || time < first)) first = time;
    if (!toIsoDay && (last == null || time > last)) last = time;
  }
  if (first == null || last == null || last < first) {
    return { unit: 'day', points: [], truncated: false };
  }

  const span = Math.round((last - first) / DAY_MS) + 1;
  const unit = span <= MAX_DAILY_SPAN ? 'day' : span <= MAX_WEEKLY_SPAN ? 'week' : 'month';

  let truncated = false;
  if (unit === 'month') {
    const end = new Date(last);
    const earliest = Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - (MAX_MONTHS - 1), 1);
    if (first < earliest) {
      truncated = dated.some((entry) => entry.time < earliest);
      first = earliest;
    }
  }

  const points = [];
  const indexByStart = new Map();
  for (let start = first; start <= last;) {
    const next = unit === 'month'
      ? nextMonth(start)
      : start + (unit === 'week' ? 7 : 1) * DAY_MS;
    const key = unit === 'month' ? monthStart(start) : start;
    indexByStart.set(key, points.length);
    points.push({
      from: toIso(start),
      to: toIso(Math.min(next - DAY_MS, last)),
      active: 0,
      cancelled: 0,
    });
    start = next;
  }

  for (const { time, cancelled } of dated) {
    if (time < first || time > last) continue;
    let key = time;
    if (unit === 'month') key = monthStart(time);
    else if (unit === 'week') key = first + Math.floor((time - first) / (7 * DAY_MS)) * 7 * DAY_MS;
    const point = points[indexByStart.get(key)];
    if (!point) continue;
    if (cancelled) point.cancelled += 1;
    else point.active += 1;
  }

  return { unit, points, truncated };
}
