/** Break Monitoring over many days: who was in, on which dates, and the Excel file. */
import { User } from '../users/user.model.js';
import { formatDate, formatTime, formatWeekdayDate } from '../../utils/dateFormat.js';
import { DAILY_LIMIT_MS, EVERYONE, attendanceOf, breaksOf, datesBetween, dayId, istDate, shiftLabel, usedMs } from './breaks.rules.js';
import { listDays, listDevices, listMarks } from './breaks.store.js';

/**
 * Everyone who counts between two dates, each with their dates in order: { date, day, mark }.
 * Someone with a PC has every date since it was added. Someone without one only has dates with a record.
 */
export async function attendance(from, to, now) {
  const [devices, days, marks] = await Promise.all([listDevices(), listDays(from, to), listMarks(from, to)]);
  const dayOf = new Map(days.map((d) => [d._id, d]));
  const markOf = new Map(marks.map((m) => [m._id, m.mark]));
  const deviceOf = new Map(devices.map((d) => [d._id, d]));
  const ids = [...new Set([...devices, ...days, ...marks].map((d) => d.userId || d._id))].filter((id) => id !== EVERYONE);
  const users = ids.length ? await User.find({ _id: { $in: ids } }) : [];
  const userOf = new Map(users.map((u) => [String(u._id), u]));
  const dates = datesBetween(from, to);
  const people = ids.map((id) => {
    const device = deviceOf.get(id);
    const since = device ? istDate(Date.parse(device.createdAt) || now) : '9999';
    return {
      id,
      name: userOf.get(id)?.fullName || userOf.get(id)?.email || 'Former employee',
      usualShift: userOf.get(id)?.shift || '',
      device,
      dates: dates
        .map((date) => ({
          date,
          day: dayOf.get(dayId(date, id)),
          mark: markOf.get(dayId(date, id)) || markOf.get(dayId(date, EVERYONE)),
          own: markOf.has(dayId(date, id)),
        }))
        .filter(({ date, day, own }) => day || own || date >= since),
    };
  });
  return {
    people: people.filter((p) => p.dates.length).sort((a, b) => a.name.localeCompare(b.name)),
    holidays: dates.filter((date) => markOf.has(dayId(date, EVERYONE))),
  };
}

/** One person's totals over their dates. */
export function summaryOf({ id, name, device, dates }, now) {
  const on = { present: [], absent: [], leave: [], holiday: [], not_marked: [], day_off: [], waiting: [] };
  let breakCount = 0;
  let missedSlots = 0;
  let total = 0;
  let overDays = 0;
  for (const { date, day, mark } of dates) {
    on[attendanceOf({ day, mark, date, now })].push(date);
    if (!day) continue;
    const breaks = breaksOf(day, now);
    const used = usedMs(day, now);
    breakCount += breaks.length;
    missedSlots += breaks.filter((b) => !b.registered).length;
    total += used;
    if (used > DAILY_LIMIT_MS) overDays += 1;
  }
  return {
    userId: id, name, pcName: device?.pcName || '',
    present: on.present.length, absent: on.absent, leave: on.leave, holiday: on.holiday, notMarked: on.not_marked,
    breakCount, missedSlots, usedMs: total, averageMs: on.present.length ? total / on.present.length : 0, overDays,
  };
}

const ATTENDANCE = {
  present: 'Present', absent: 'Absent', leave: 'On leave', holiday: 'Holiday', not_marked: 'Not marked', day_off: 'Sunday', waiting: 'Not in yet',
};
const minutes = (ms) => Math.round(ms / 6000) / 10;
const time = (ms) => formatTime(new Date(ms));

/** Three sheets: totals per person, one line per person per day, and every break. */
export function exportSheets(people, holidays, now) {
  const today = istDate(now);
  const daily = [];
  const breaks = [];
  for (const { name, device, dates } of people) {
    for (const { date, day, mark } of dates) {
      const attended = attendanceOf({ day, mark, date, now });
      const list = day ? breaksOf(day, now) : [];
      const used = day ? usedMs(day, now) : 0;
      daily.push([
        date, formatWeekdayDate(new Date(`${date}T12:00:00+05:30`)).split(',')[0], name, device?.pcName || '',
        attended === 'waiting' && date > today ? '' : ATTENDANCE[attended],
        day ? shiftLabel(day.shift) : '',
        day ? time(day.startedAt) : '',
        day ? Math.max(0, Math.floor((day.startedAt - day.from) / 60_000)) : '',
        day ? list.length : '', day ? minutes(used) : '', day ? (used > DAILY_LIMIT_MS ? 'Yes' : 'No') : '',
        day ? list.filter((b) => !b.registered).length : '',
      ]);
      for (const b of list) breaks.push([date, name, time(b.startAt), b.open ? 'Still on break' : time(b.endAt), minutes(b.ms), b.registered ? 'Yes' : 'No']);
    }
  }
  return [
    {
      name: 'Summary',
      headers: ['Employee', 'PC', 'Days Present', 'Days Absent', 'Days On Leave', 'Holidays', 'Days Not Marked', 'Breaks', 'Break Time (min)', 'Average A Day (min)', 'Days Over 1 Hour', 'Breaks Without A Slot'],
      rows: people.map((p) => summaryOf(p, now)).map((s) => [
        s.name, s.pcName, s.present, s.absent.length, s.leave.length, s.holiday.length, s.notMarked.length,
        s.breakCount, minutes(s.usedMs), minutes(s.averageMs), s.overDays, s.missedSlots,
      ]),
    },
    {
      name: 'Daily',
      headers: ['Date', 'Day', 'Employee', 'PC', 'Attendance', 'Shift', 'Started', 'Started Late By (min)', 'Breaks', 'Break Time (min)', 'Over 1 Hour', 'Breaks Without A Slot'],
      rows: daily.sort((a, b) => a[0].localeCompare(b[0])),
    },
    { name: 'Breaks', headers: ['Date', 'Employee', 'From', 'To', 'Minutes Counted', 'Had A Slot'], rows: breaks.sort((a, b) => a[0].localeCompare(b[0])) },
    { name: 'Office Holidays', headers: ['Date'], rows: holidays.map((date) => [formatDate(date)]) },
  ];
}
