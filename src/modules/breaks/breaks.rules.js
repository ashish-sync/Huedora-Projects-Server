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

/** Shifts can be started Monday to Saturday, from 5 am until that shift ends. */
export function shiftsOpenNow(now) {
  const date = istDate(now);
  const isSunday = new Date(`${date}T00:00:00Z`).getUTCDay() === 0;
  if (isSunday || now < istMs(date, '05:00')) return [];
  return SHIFTS.filter((s) => now < istMs(date, s.to));
}

/** The shift whose start is closest to now. */
export function suggestShift(now) {
  const date = istDate(now);
  const gap = (s) => Math.abs(now - istMs(date, s.from));
  return shiftsOpenNow(now).sort((a, b) => gap(a) - gap(b))[0]?.id || null;
}

/** When a running break stops counting: now, the end of the shift, or the last time the PC was heard from. */
function runningUntil(day, now) {
  return Math.max(day.openAt, Math.min(now, day.to, day.lostAt || Infinity));
}

export const isOpen = (day) => day.openId !== 'none';

export function usedMs(day, now) {
  // Only time inside the shift counts, also after an admin corrects the shift.
  const inShift = (from, to) => Math.max(0, Math.min(to, day.to) - Math.max(from, day.from));
  const closed = day.breaks.reduce((sum, b) => sum + inShift(b.startAt, b.endAt), 0);
  return closed + (isOpen(day) ? inShift(day.openAt, runningUntil(day, now)) : 0);
}

function statusOf({ device, day, now }) {
  if (day && now >= day.to) return 'shift_over';
  if (day && isOpen(day)) {
    if (day.lostAt) return 'no_contact';
    return day.registered ? 'on_break' : 'not_registered';
  }
  const seenToday = device?.lastSeenAt && istDate(device.lastSeenAt) === istDate(now);
  if (!day) return seenToday && device.state === 'unlocked' ? 'not_started' : 'away';
  if (device?.state === 'off') return 'signed_off';
  if (!device?.lastSeenAt || (now - device.lastSeenAt > CONTACT_MS && !device.asleep)) return 'no_contact';
  return 'working';
}

/** One line of the admin page. */
export function describe({ device, day, name, now }) {
  const status = statusOf({ device, day, now });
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
    shift: SHIFTS.find((s) => s.id === day?.shift)?.label || '',
    shiftId: day?.shift || '',
    startedAt: day?.startedAt || null,
    since: day && isOpen(day) ? day.openAt : null,
    usedMs: used,
    breakCount: day ? day.breaks.length + (isOpen(day) ? 1 : 0) : 0,
    missedSlots: day ? day.breaks.filter((b) => !b.registered).length : 0,
  };
}
