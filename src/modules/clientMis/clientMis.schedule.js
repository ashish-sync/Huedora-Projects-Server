/** When an MIS goes out and which camp dates it covers. Pure date rules, all in India time. */
import { formatDate, formatTime } from '../../utils/dateFormat.js';
import { istTodayIso } from '../campOps/istTime.js';

export const FREQUENCIES = [
  { id: 'daily', label: 'Every day' },
  { id: 'weekdays', label: 'On selected days' },
  { id: 'weekly', label: 'Once a week' },
  { id: 'monthly', label: 'Once a month' },
];

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
/** Every month has these, so a monthly MIS is never skipped. */
export const MAX_DAY_OF_MONTH = 28;

/**
 * Every MIS reports the 1st of the month up to and including the day it is sent, and also lists the camps
 * still to come that month (up to `monthEnd`).
 */
export function misRange(today) {
  const [year, month] = today.split('-').map(Number);
  const monthEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { from: `${today.slice(0, 7)}-01`, to: today, monthEnd };
}

export function rangeLabel({ from, to }) {
  return from === to ? formatDate(from) : `${formatDate(from)} to ${formatDate(to)}`;
}

export function timingLabel(schedule) {
  const time = formatTime(schedule.sendTime);
  const names = (schedule.weekdays || []).map((day) => WEEKDAYS[day - 1]).filter(Boolean);
  if (schedule.frequency === 'weekdays') return `${names.map((name) => name.slice(0, 3)).join(', ')}, ${time}`;
  if (schedule.frequency === 'weekly') return `Every ${names[0]}, ${time}`;
  if (schedule.frequency === 'monthly') return `Day ${schedule.dayOfMonth} of every month, ${time}`;
  return `Daily, ${time}`;
}

const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

function fallsOn(schedule, date) {
  if (schedule.frequency === 'daily') return true;
  if (schedule.frequency === 'monthly') return Number(date.slice(8)) === schedule.dayOfMonth;
  return (schedule.weekdays || []).includes(new Date(`${date}T00:00:00Z`).getUTCDay() || 7);
}

/** The first send time going back (step -1) or forward (step 1) from now, as { date, at }. */
function findSlot(schedule, now, step) {
  const today = istTodayIso(now);
  for (let days = 0; days <= 31; days += 1) {
    const date = addDays(today, days * step);
    const at = new Date(`${date}T${schedule.sendTime}:00+05:30`);
    if (fallsOn(schedule, date) && (step < 0 ? at <= now : at > now)) return { date, at };
  }
  return null;
}

export const latestSlot = (schedule, now = new Date()) => findSlot(schedule, now, -1);
export const nextSlot = (schedule, now = new Date()) => findSlot(schedule, now, 1);
