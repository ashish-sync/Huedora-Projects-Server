/**
 * Shared question understanding for Zen skills (plain text matching, no AI, no data access):
 * date ranges ("last month", "in November", "01-12-2026 to 10-12-2026"), list vs count questions,
 * how-to questions, and the client / city named in a question. Dates are Indian time (IST).
 */
import { formatDate } from '../../../utils/dateFormat.js';

const DAY_MS = 86400000;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
// Years 19xx / 20xx only: a camp ID such as 26-12-0012 is not a date
const DATE_RE = '((?:19|20)\\d{2}-\\d{2}-\\d{2}|\\d{1,2}[/-]\\d{1,2}[/-](?:19|20)\\d{2})';

const istFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Any stored date (Date, ISO date-time, YYYY-MM-DD, DD-MM-YYYY) → YYYY-MM-DD in IST, or ''. */
export function istDay(value) {
  if (!value) return '';
  const s = value instanceof Date ? '' : String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const d = value instanceof Date ? value : new Date(s);
  return Number.isNaN(d.getTime()) ? '' : istFormat.format(d);
}

const utc = (iso) => new Date(`${iso}T00:00:00Z`);
const iso = (d) => d.toISOString().slice(0, 10);
export const addDays = (day, n) => iso(new Date(utc(day).getTime() + n * DAY_MS));
const ymd = (y, m, d) => iso(new Date(Date.UTC(y, m, d)));

function monthRange(y, m) {
  return { from: ymd(y, m, 1), to: ymd(y, m + 1, 0) };
}

function parts(day) {
  const [y, m, d] = day.split('-').map(Number);
  return { y, m: m - 1, d };
}

/** Each phrase Zen understands, most specific first. build(match, today) → { from, to } or null. */
const PHRASES = [
  [new RegExp(`\\b(?:between|from)?\\s*${DATE_RE}\\s*(?:to|and|till|until|-|–)\\s*${DATE_RE}`, 'i'), (m) => {
    const a = istDay(m[1]);
    const b = istDay(m[2]);
    return a && b ? (a <= b ? { from: a, to: b } : { from: b, to: a }) : null;
  }],
  [/\b(?:the\s+)?(?:last|past|previous)\s+(\d{1,3})\s+days?\b/i, (m, t) => ({ from: addDays(t, 1 - Math.max(1, Number(m[1]))), to: t })],
  [/\b(?:the\s+)?next\s+(\d{1,3})\s+days?\b/i, (m, t) => ({ from: t, to: addDays(t, Math.max(1, Number(m[1])) - 1) })],
  [/\bday before yesterday\b/i, (_m, t) => ({ from: addDays(t, -2), to: addDays(t, -2) })],
  [/\b(?:the\s+)?day after tomorrow\b/i, (_m, t) => ({ from: addDays(t, 2), to: addDays(t, 2) })],
  [/\byesterday(?:['’]s)?\b/i, (_m, t) => ({ from: addDays(t, -1), to: addDays(t, -1) })],
  [/\btomorrow(?:['’]s)?\b/i, (_m, t) => ({ from: addDays(t, 1), to: addDays(t, 1) })],
  [/\b(?:today|tonight)(?:['’]s)?\b/i, (_m, t) => ({ from: t, to: t })],
  // Weeks run Monday to Sunday
  [/\b(this|current|last|previous|past|next)\s+week(?:['’]s)?\b/i, (m, t) => {
    const monday = addDays(t, -((utc(t).getUTCDay() + 6) % 7));
    const shift = /next/i.test(m[1]) ? 7 : /this|current/i.test(m[1]) ? 0 : -7;
    return { from: addDays(monday, shift), to: addDays(monday, shift + 6) };
  }],
  [/\b(this|current|last|previous|past|next)\s+month(?:['’]s)?\b/i, (m, t) => {
    const { y, m: mo } = parts(t);
    return monthRange(y, mo + (/next/i.test(m[1]) ? 1 : /this|current/i.test(m[1]) ? 0 : -1));
  }],
  [/\b(this|current|last|previous|past)\s+quarter(?:['’]s)?\b/i, (m, t) => {
    const { y, m: mo } = parts(t);
    const start = Math.floor(mo / 3) * 3 + (/this|current/i.test(m[1]) ? 0 : -3);
    return { from: ymd(y, start, 1), to: ymd(y, start + 3, 0) };
  }],
  // Indian financial year: April to March
  [/\b(this|current|last|previous|past)\s+(?:financial year|fiscal year|fy)\b/i, (m, t) => {
    const { y, m: mo } = parts(t);
    const start = (mo >= 3 ? y : y - 1) + (/this|current/i.test(m[1]) ? 0 : -1);
    return { from: ymd(start, 3, 1), to: ymd(start + 1, 2, 31) };
  }],
  [/\b(this|current|last|previous|past)\s+year(?:['’]s)?\b/i, (m, t) => {
    const y = parts(t).y + (/this|current/i.test(m[1]) ? 0 : -1);
    return { from: ymd(y, 0, 1), to: ymd(y, 11, 31) };
  }],
  // "November 2026", or "in/for/last November" (the latest one that has started)
  [new RegExp(`\\b(?:in\\s+|for\\s+|of\\s+|during\\s+)?${MONTH_RE}\\s+(\\d{4})\\b`, 'i'), (m) => monthRange(Number(m[2]), monthIndex(m[1]))],
  [new RegExp(`\\b(?:in|for|of|during|last)\\s+${MONTH_RE}\\b(?!\\s*\\d)`, 'i'), (m, t) => {
    const { y, m: mo } = parts(t);
    const idx = monthIndex(m[1]);
    return monthRange(idx > mo ? y - 1 : y, idx);
  }],
  [new RegExp(`\\b(?:on\\s+|for\\s+)?${DATE_RE}(?![\\w/-])`, 'i'), (m) => {
    const d = istDay(m[1]);
    return d && !Number.isNaN(utc(d).getTime()) ? { from: d, to: d } : null;
  }],
];

function monthIndex(name) {
  return MONTHS.findIndex((m) => m.startsWith(String(name).toLowerCase().slice(0, 3)));
}

/** @returns {{ from: string, to: string, label: string, phrase: string } | null} */
export function parseDateRange(text, now = new Date()) {
  const t = String(text || '');
  const today = istDay(now);
  for (const [re, build] of PHRASES) {
    const m = t.match(re);
    if (!m) continue;
    let range = null;
    try {
      range = build(m, today);
    } catch {
      range = null; // impossible dates such as 45-13-2026
    }
    if (range) return { ...range, label: rangeLabel(range), phrase: m[0].trim() };
  }
  return null;
}

export function rangeLabel({ from, to }) {
  return from === to ? formatDate(from) : `${formatDate(from)} to ${formatDate(to)}`;
}

/** The current calendar month, the default for camp questions (same as Home). */
export function thisMonth(now = new Date()) {
  return parseDateRange('this month', now);
}

export function stripDatePhrases(text) {
  let t = String(text || '');
  for (const [re] of PHRASES) t = t.replace(re, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

export function inRange(value, range) {
  if (!range) return true;
  const day = istDay(value);
  return Boolean(day) && day >= range.from && day <= range.to;
}

/** Asking how something works, not for data: leave these to Zen's guidance. */
const HOW_TO_RE =
  /^\s*(?:(?:please|zen|and|but|so|ok(?:ay)?|then|also)[,\s]+)*(?:how\s+(?:do|does|can|could|to|should|would)\b|explain\b|what\s+does\b|where\s+(?:do|can)\b|can\s+i\s+(?:add|create|raise|edit|change|update|delete|remove|approve|reject|cancel|undo|export|download|upload|import)\b|who\s+can\b|what\s+is\s+the\s+difference)|\bhow\s+to\b|\bsteps\s+to\b|\bwhat\s+(?:do|should)\s+(?:i|we)\s+do\b|\bhow\s+(?:do|can)\s+(?:i|we)\s+fix\b|\bwhy\s+can(?:no|['’])?t\s+(?:i|we)\b|\bkaise\s+(?:kar|ban|daal|dal|bhej|le|de|ho(?:ga|ti|ta))\w*/i;
export const isHowTo = (text) => HOW_TO_RE.test(String(text || ''));

/** Greetings and thanks with nothing else in them. */
const CHAT_HEAD_RE = /^\s*(?:(?:hi+|hey|hello|namaste|thanks?(?: you)?|ok(?:ay)?|great|perfect|nice|cool|got it|good (?:morning|afternoon|evening)|bye)\b[\s,.!-]*)+/i;
const CHAT_REST_RE = /^(?:(?:zen|there|a lot|so much|very much|team|all|sir|ma['’]?am|dear|job|work|for (?:the|your) help)[\s,.!]*)*$/i;
/** "Ok, only the Pune ones" → "only the Pune ones"; plain chat ("Thanks a lot") → ''. */
export function withoutGreeting(text) {
  const rest = String(text || '').replace(CHAT_HEAD_RE, '').trim();
  return CHAT_REST_RE.test(rest) ? '' : rest;
}

/** Hindi in Roman letters ("aaj kitne camps hai"): the keywords below are English only. */
const HINGLISH_RE =
  /\b(?:kitn[aei]|kaun(?:s[aei])?|kab|kahan|kaise|kyu+n?|kyon|kya|aaj|kal|parso|abhi|baa?ki|hai|hain|hua|hue|hui|mein|wal[aei]|batao|bata|dikhao|nahi+|chahiye)\b|[\u0900-\u097F]/i;
export const isHinglish = (text) => HINGLISH_RE.test(String(text || ''));

/** Subjects a question can be about. A short message without one leans on what was said before. */
export const TOPICS = [
  /\bcamps?\b(?!\s+(?:payouts?|payments?))/i,
  /\b(?:payouts?|camp payments?)\b/i,
  /\b(?:client )?(?:invoices?|billing|outstanding|receivables?)\b/i,
  /\bvendors?\b/i,
  /\b(?:devices?|assets?|machines?)\b/i,
  /\brequests?\b/i,
  /\b(?:agreements?|mous?|certificates?|documents?)\b/i,
  /\b(?:stock|goods|dispatch(?:es)?|shipments?)\b/i,
  /\bselfies?\b/i,
  /\bpo\b/i,
];
const POINTS_BACK_RE =
  /^\s*(?:and|only|just|what about|how about|then|also|but|now|same)\b|\b(?:those|these|them|they|that(?!\s+(?:are|is|were|was|have|has|had|need|needs|did|do)\b)|this one|it|its|the same|the rest|the others?|this client)\b/i;
export const pointsBack = (text) => POINTS_BACK_RE.test(withoutGreeting(text));
const MAX_SHORT_WORDS = 6;
/** Does this only make sense with the earlier messages? ("Only Pune", "cancelled ones?", "Why?") */
export function isFollowUp(text) {
  const t = withoutGreeting(text);
  if (!t || t.length > 400) return false;
  return POINTS_BACK_RE.test(t) || (t.split(/\s+/).length <= MAX_SHORT_WORDS && !TOPICS.some((re) => re.test(t)));
}

/** Yes/no, "why" and "how did we do" questions read badly as "I found 3 …": these get a worded answer. */
const WORDED_RE =
  /^\s*(?:so\s+|and\s+|but\s+)?(?:is|are|was|were|do|does|did|has|have|will|should|any|anything|anyone|why|how (?:did|are|is|was|were|has|have) (?!many|much))\b|\b(?:enough|on track|worried|normal|good|bad)\b/i;
export const wantsWords = (text) => {
  const t = withoutGreeting(text);
  return !isHowTo(t) && (WORDED_RE.test(t) || isHinglish(t));
};

const COUNT_RE = /\b(how many|how much|count|number of|total|summary|summari[sz]e|breakdown)\b/i;
export const wantsCount = (text) => COUNT_RE.test(String(text || ''));

/** "Which invoices…", "List the…", "Show me…" (and not a count or a how-to). */
const LIST_RE = /\b(which|list|show|display|names? of|give me (?:the |a |all )*(?:list|names?|details?))\b/i;
export const wantsList = (text) => LIST_RE.test(String(text || '')) && !wantsCount(text) && !isHowTo(text);

/** Words that follow "for" / "in" without naming a client or a place. */
export const GENERIC_WORDS = new Set(
  (
    'a an the our my me us we you your this that these those all any each every it them now so far yet and or of in on at to by is are was were be been ' +
    'tylo one tcpl home app system team user users client clients customer company brand vendor vendors supplier suppliers hcw hcws doctor doctors staff ' +
    'camp camps request requests review reviews assignment assignments execution financial finance stage stages status statuses pipeline schedule slot slots ' +
    'morning noon evening pending confirmation confirmations confirmed payment payments hold unassigned assigned planned executed cancelled canceled approval approvals ' +
    'refusal refused rejected info information requested hiring progress process processing overdue unpaid paid due outstanding draft drafts issued approved ' +
    'invoice invoices bill bills payout payouts billing receivables payables amount amounts total count month week year quarter day date days stock warehouse warehouses ' +
    'goods receipt receipts issue issues dispatch transit delivery delivered agreement agreements document documents signature signing asset assets device devices ' +
    'verification verifications operations ops operation business workspace everything dashboard tracking detail details list summary overview more attention danger caution safe ' +
    'action work camp-one sab theek master movement verify notifications inbox each module modules programme programmes program programs held'
  ).split(/\s+/),
);

const END = '(?=\\s+(?:for|of|by|from|under|in|at|near|on|with|that|which|who|are|is|was|were|have|has|and|please|pls)\\b|[?!,;]|\\.(?:\\s|$)|$)';

function cleanName(raw) {
  const words = String(raw || '')
    .replace(/[“”"`]/g, '')
    .replace(/['’]s$/i, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  // "Hold Pharma" is a name; "the client Demo Pharma" and "pending camps" are not
  const startsName = () =>
    words.length > 1 &&
    /^[A-Z]/.test(words[0]) &&
    /^[A-Z]/.test(words[1]) &&
    !GENERIC_WORDS.has(words[1].toLowerCase()) &&
    !/^(?:the|our|clients?|customer|company|brand|vendors?|suppliers?)$/i.test(words[0]);
  while (words.length && GENERIC_WORDS.has(words[0].toLowerCase()) && !startsName()) words.shift();
  while (words.length && GENERIC_WORDS.has(words[words.length - 1].toLowerCase())) words.pop();
  const name = words.join(' ').slice(0, 80);
  return name.length >= 2 && /[a-z]/i.test(name) ? name : '';
}

function firstName(text, prepositions) {
  const re = new RegExp(`\\b(?:${prepositions})\\s+(.+?)${END}`, 'gi');
  for (const m of text.matchAll(re)) {
    const name = cleanName(m[1]);
    if (name) return name;
  }
  return '';
}

/** "… for Demo Pharma in Pune last month" → { party: 'Demo Pharma', place: 'Pune' } */
export function extractNames(text) {
  const t = stripDatePhrases(text);
  return { party: firstName(t, 'for|of|by|from|under'), place: firstName(t, 'in|at|near') };
}

const COMPANY_SUFFIX_RE = /\s+(?:pvt\.?|private|ltd\.?|limited|llp|inc\.?|corp\.?|co\.?)(?=\s|$)/gi;
/** "Demo Pharma Ltd" → "Demo Pharma", so it still finds "Demo Pharma Limited". */
export function coreCompanyName(name) {
  const core = String(name || '').replace(COMPANY_SUFFIX_RE, '').trim();
  return core.length >= 2 ? core : String(name || '');
}

/** "Pending 4, Approved 2" (largest first). */
export function tally(rows, pick) {
  const counts = new Map();
  for (const row of rows) {
    const key = String(pick(row) || '').trim() || 'Not set';
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
}

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const IDENT_RE = /(?:^|[\s:#"“(])([A-Za-z0-9][A-Za-z0-9\-/_.]*\d[A-Za-z0-9\-/_.]*)(?=$|[\s?!,;)"”])/g;
/** First record number in the question (something with a digit that isn't a date or a small number). */
export function extractIdentifier(text) {
  for (const m of stripDatePhrases(text).matchAll(IDENT_RE)) {
    const id = m[1].replace(/[.\-/_]+$/, '');
    if (id.length >= 4 && id.length <= 60) return id;
  }
  return '';
}
