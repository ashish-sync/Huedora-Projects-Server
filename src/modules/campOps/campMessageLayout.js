/**
 * What every Camp One WhatsApp message shares: Zen's greeting, how details are written, and the
 * sign-off. Agreed style: greeting, one clear sentence, the camp details, what happens next. No emojis.
 */
import { parseToDate, formatTime } from '../../utils/dateFormat.js';
import { formatContactPersonName, formatDoctorName } from '../../utils/textFormat.js';
import { normalizePhone } from '../whatsapp/phone.js';
import { istMinutesOfDay } from './istTime.js';

export const SIGN_OFF = '– Zen, your Tylo Assistant';
export const NOT_GIVEN = 'Not given';
export const TIME_TO_BE_CONFIRMED = 'To be confirmed';

/** One line, because Meta refuses line breaks inside a value. */
export const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

/** 'Morning' before 12 PM, 'Afternoon' until 5 PM, then 'Evening' (IST). */
export function greetingPart(now = new Date()) {
  const minutes = istMinutesOfDay(now);
  if (minutes < 12 * 60) return 'Morning';
  return minutes < 17 * 60 ? 'Afternoon' : 'Evening';
}

/** The first two values of every message. */
export const greetingParams = (name, now = new Date()) => [greetingPart(now), formatContactPersonName(oneLine(name)) || 'Team'];

/** Template text. `details` are labels, or [label, fixed text before the value]; they are numbered after the greeting and any blank in `opening`. With `camps`, they repeat for each camp. */
export function messageBody({ opening, details, closing, camps = 0 }) {
  const first = 3 + (opening.match(/\{\{\d+\}\}/g) || []).length;
  const rows = (from) => details.map((row, i) => {
    const [label, before = ''] = [row].flat();
    return `*${label}:* ${before}{{${from + i}}}`;
  }).join('\n');
  const blocks = camps
    ? Array.from({ length: camps }, (_, i) => `*Camp ${i + 1}*\n${rows(first + i * details.length)}`)
    : [rows(first)];
  return [`Good {{1}}, {{2}}!\n\n${opening}`, ...blocks, closing, SIGN_OFF].join('\n\n');
}

const LONG_DATE = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const campDay = (camp) => String(camp?.campDate || '').slice(0, 10);

/** Friday, 15 January 2027 */
export function longDate(value) {
  const day = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !parseToDate(day)) return '';
  const parts = Object.fromEntries(LONG_DATE.formatToParts(new Date(`${day}T00:00:00Z`)).map((p) => [p.type, p.value]));
  return `${parts.weekday}, ${parts.day} ${parts.month} ${parts.year}`;
}

/** 10:30 AM – 01:30 PM; never a time nobody gave. */
export function campTiming(camp) {
  if (camp?.startTimeMissing || !oneLine(camp?.startTime)) return TIME_TO_BE_CONFIRMED;
  return [camp.startTime, camp.endTime].map((t) => formatTime(t)).filter(Boolean).join(' – ') || TIME_TO_BE_CONFIRMED;
}

/** The first usable number in a field that may hold several; '' when there is none. */
export const firstPhone = (value) => oneLine(value).split(/[,;/]+/).map((n) => normalizePhone(n)).find(Boolean) || '';

/** The first contact person, who gets the client's messages. `written` is the number as staff typed it. */
export function contactOf(camp) {
  const person = camp?.contactPersons?.[0];
  const written = oneLine(person?.phone || camp?.fieldPersonPhone);
  return { name: formatContactPersonName(oneLine(person?.name || camp?.fieldPersonName)), written, phone: firstPhone(written) };
}

export const doctorOf = (camp) => formatDoctorName(oneLine(camp?.doctorName));

/** When the camp starts, in milliseconds; null when the date or the start time was not given. */
export function campStartMs(camp) {
  if (camp?.startTimeMissing) return null;
  const [, h, m] = /^(\d{1,2}):(\d{2})/.exec(oneLine(camp?.startTime)) || [];
  const at = h ? Date.parse(`${campDay(camp)}T${h.padStart(2, '0')}:${m}:00+05:30`) : NaN;
  return Number.isNaN(at) ? null : at;
}
