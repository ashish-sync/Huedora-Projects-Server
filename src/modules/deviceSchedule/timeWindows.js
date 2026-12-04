/** Expand a booking window by turnaround after end (minutes). */
export function expandWindowWithTurnaround(startAt, endAt, turnaroundMinutes = 0) {
  const startMs = Date.parse(startAt);
  const endMs = Date.parse(endAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return null;
  }
  const gap = Math.max(0, Number(turnaroundMinutes) || 0) * 60 * 1000;
  return { startMs, endMs: endMs + gap };
}

export function windowsOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

export function intervalConflicts(candidate, existing, turnaroundMinutes = 0) {
  const left = expandWindowWithTurnaround(candidate.startAt, candidate.endAt, turnaroundMinutes);
  if (!left) return true;
  for (const row of existing || []) {
    const right = expandWindowWithTurnaround(row.startAt, row.endAt, 0);
    if (!right) continue;
    if (windowsOverlap(left.startMs, left.endMs, right.startMs, right.endMs)) return true;
  }
  return false;
}

/** Build UTC ISO bounds from camp date + HH:mm in IST (+05:30). */
export function campWindowToUtcIso(campDate, startTime, endTime) {
  const date = String(campDate || '').trim().slice(0, 10);
  const start = normalizeHm(startTime);
  const end = normalizeHm(endTime);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !start || !end) return null;
  const startAt = istLocalToUtcIso(date, start);
  let endAt = istLocalToUtcIso(date, end);
  if (!startAt || !endAt) return null;
  if (Date.parse(endAt) <= Date.parse(startAt)) {
    // Overnight: push end to next calendar day IST.
    const [y, m, d] = date.split('-').map(Number);
    const next = new Date(Date.UTC(y, m - 1, d + 1));
    const nextDate = next.toISOString().slice(0, 10);
    endAt = istLocalToUtcIso(nextDate, end);
  }
  return { startAt, endAt };
}

function normalizeHm(value) {
  const raw = String(value || '').trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!m) return '';
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return '';
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function istLocalToUtcIso(dateYmd, hm) {
  const [y, mo, d] = dateYmd.split('-').map(Number);
  const [hh, mi] = hm.split(':').map(Number);
  // IST = UTC+5:30 → UTC = local - 5:30
  const utcMs = Date.UTC(y, mo - 1, d, hh, mi) - (5 * 60 + 30) * 60 * 1000;
  return new Date(utcMs).toISOString();
}
