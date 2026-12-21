/** Break Monitoring rules: shifts, times and what each person's row shows. No database here. */
import { istTodayIso } from '../campOps/istTime.js';

export const MAX_ON_BREAK = 3;
export const DAILY_LIMIT_MS = 60 * 60_000;
/** A locked PC that goes silent keeps its slot this long (restart, crash, network loss). */
export const SILENT_MS = 15 * 60_000;
/** The helper checks in every 30 seconds; after this the PC shows as out of contact. */
export const CONTACT_MS = 2 * 60_000;

export const SHIFTS = [
  { id: 'A', label: '9:00 am to 6:00 pm', from: '09:00', to: '18:00' },
  { id: 'B', label: '9:30 am to 6:30 pm', from: '09:30', to: '18:30' },
  { id: 'C', label: '10:00 am to 7:00 pm', from: '10:00', to: '19:00' },
];

const istMs = (date, time) => Date.parse(`${date}T${time}:00+05:30`);
export const istDate = (ms) => istTodayIso(new Date(ms));
export const dayId = (date, userId) => `${date}:${userId}`;

export function shiftTimes(date, shiftId) {
  const shift = SHIFTS.find((s) => s.id === shiftId);
  return shift ? { from: istMs(date, shift.from), to: istMs(date, shift.to) } : null;
}

export const SHIFT_IDS = SHIFTS.map((s) => s.id);
export const shiftLabel = (id) => SHIFTS.find((s) => s.id === id)?.label || '';
const isSunday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay() === 0;

/** Every date from `from` to `to`, both included. */
export function datesBetween(from, to) {
  const dates = [];
  const last = Date.parse(`${to}T00:00:00Z`);
  for (let at = Date.parse(`${from}T00:00:00Z`); at <= last; at += 86_400_000) dates.push(new Date(at).toISOString().slice(0, 10));
  return dates;
}

/** What an admin can record for someone who is not in. A mark for EVERYONE is an office holiday. */
export const MARK_TYPES = ['absent', 'leave', 'holiday'];
export const EVERYONE = 'all';

/** One person's attendance on one date. Recorded work always wins over a mark. */
export function attendanceOf({ day, mark, date, now }) {
  if (day) return 'present';
  if (mark) return mark;
  if (isSunday(date)) return 'day_off';
  return now < Math.max(...SHIFTS.map((s) => istMs(date, s.to))) ? 'waiting' : 'not_marked';
}

/** Shifts can be started Monday to Saturday, from 5 am until that shift ends. */
export function shiftsOpenNow(now) {
  const date = istDate(now);
  if (isSunday(date) || now < istMs(date, '05:00')) return [];
  return SHIFTS.filter((s) => now < istMs(date, s.to));
}

/** When a running break stops counting: now, the end of the shift, or the last time the PC was heard from. */
function runningUntil(day, now) {
  return Math.max(day.openAt, Math.min(now, day.to, day.lostAt || Infinity));
}

export const isOpen = (day) => day.openId !== 'none';

/** Every break of the day. `ms` is what counts: only time inside the shift, also after an admin corrects it. */
export function breaksOf(day, now) {
  const running = isOpen(day)
    ? [{ startAt: day.openAt, endAt: runningUntil(day, now), registered: day.registered, open: now < day.to && !day.lostAt }]
    : [];
  return [...day.breaks, ...running].map((b) => ({ ...b, ms: Math.max(0, Math.min(b.endAt, day.to) - Math.max(b.startAt, day.from)) }));
}

export const usedMs = (day, now) => breaksOf(day, now).reduce((sum, b) => sum + b.ms, 0);

function statusOf({ device, day, mark, now }) {
  if (day && now >= day.to) return 'shift_over';
  if (day && isOpen(day)) {
    if (day.lostAt) return 'no_contact';
    return day.registered ? 'on_break' : 'not_registered';
  }
  if (!day && mark) return mark;
  const seenToday = device?.lastSeenAt && istDate(device.lastSeenAt) === istDate(now);
  if (!day) return seenToday && device.state === 'unlocked' ? 'not_started' : 'away';
  if (device?.state === 'off') return 'signed_off';
  if (!device?.lastSeenAt || (now - device.lastSeenAt > CONTACT_MS && !device.asleep)) return 'no_contact';
  return 'working';
}

/** One line of the admin page. */
export function describe({ device, day, mark, usualShift, name, now, date = istDate(now) }) {
  const status = statusOf({ device, day, mark, now });
  const used = day ? usedMs(day, now) : 0;
  const over = used > DAILY_LIMIT_MS;
  const alerts = [];
  if (day && now < day.to) {
    if (status === 'not_registered' && !day.ackedLock) alerts.push('not_registered');
    if (over && !day.ackedLimit) alerts.push('over_limit');
  }
  return {
    userId: String(device?._id || day?.userId),
    name,
    pcName: device?.pcName || '',
    status,
    over,
    alerts,
    attendance: attendanceOf({ day, mark, date, now }),
    mark: day ? '' : mark || '',
    shift: shiftLabel(day?.shift || usualShift),
    startedAt: day?.startedAt || null,
    since: day && isOpen(day) ? day.openAt : null,
    usedMs: used,
    breakCount: day ? day.breaks.length + (isOpen(day) ? 1 : 0) : 0,
    missedSlots: day ? day.breaks.filter((b) => !b.registered).length : 0,
  };
}
