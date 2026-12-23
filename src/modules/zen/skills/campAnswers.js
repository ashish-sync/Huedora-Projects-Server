/**
 * Camp answers shared by staff Zen, Client One Zen and WhatsApp: which question is being asked, and
 * the wording and cards for "what needs attention", "how is today going" and "how are we doing".
 * Pure: it works on camps the caller has already loaded and limited to what the person may see.
 */
import { formatDate, formatTime, formatWeekdayDate } from '../../../utils/dateFormat.js';
import { formatDoctorName, toProperTitleCase } from '../../../utils/textFormat.js';
import { extractNames, isHowTo, parseDateRange, plural, rangeLabel, thisMonth } from './askShared.js';
import { campRules } from './readOnlyData.js';

const { ATTENTION_DAYS, ATTENTION_LABEL, addDaysIso, campDayOf, comparisonPeriods, daySnapshot, listAttention, summarizePeriod } = campRules;
const MAX_ITEMS = 5;
const MAX_LIVE_ITEMS = 8;

const text = (value) => String(value ?? '').trim();

// ── which question is it? ───────────────────────────────────────────────────

const CAMP_RE = /\bcamps?\b/i;
/** Another module's words: "stock issues" and "payouts needing attention" are not about camps. */
const OTHER_MODULE_RE =
  /\b(goods|stock|invoices?|bills?|payouts?|payments?|devices?|assets?|requests?|agreements?|documents?|verifications?|shipments?|dispatch\w*|repairs?|courier|awb|clients?['’]? invoices?)\b/i;
const STRONG_RE = /\b(needs? (?:my |our |your |urgent )?(?:attention|action)|needing (?:attention|action)|attention required|at risk|red flags?|focus on|chase today)\b/i;
const WEAK_RE = /\b(attention|risks?|risky|problems?|issues?|urgent|priorit(?:y|ies)|wrong|chase|follow[- ]?ups?|stuck|delayed|not closed)\b/i;

/** Words that narrow the list to one kind of reason. */
const REASON_WORDS = [
  [/\b(weather|rain\w*|storms?|heat|fog)\b/i, ['weather']],
  [/\b(un-?assigned|without (?:an? )?hcw|no hcw)\b/i, ['no_hcw', 'hcw_approval']],
  [/\b(not closed|not marked|incomplete|execution details)\b/i, ['not_closed']],
  [/\b(wrong (?:place|location)|gps|location)\b/i, ['wrong_place']],
];

/** The client and place a question names; "Pune" in "camps in Pune at risk" and nothing in "camps at risk". */
function filtersOf(question) {
  const { party, place } = extractNames(question.replace(STRONG_RE, ' ').replace(/\bat risk\b/gi, ' '));
  const plain = (name) => (/^(?:weather|rain|risk|moment|present|attention)\b/i.test(name) ? '' : name);
  return { party: plain(party), place: plain(place) };
}

/** "What needs attention?", "Any camps at risk tomorrow?", "Which camps have weather risk?" */
export function matchAttention(question) {
  const t = text(question);
  if (isHowTo(t) || OTHER_MODULE_RE.test(t)) return null;
  if (!STRONG_RE.test(t) && !(CAMP_RE.test(t) && (WEAK_RE.test(t) || REASON_WORDS[0][0].test(t)))) return null;
  return { question: t, codes: REASON_WORDS.find(([re]) => re.test(t))?.[1] || null, ...filtersOf(t) };
}

const ARRIVAL_RE = /\b(reached|arrived|checked[- ]in|turned up|not come|no[- ]shows?)\b/i;
const LIVE_RE = /\b(live|right now|at the moment|so far today|in progress|running now|going on now)\b/i;

/** "Show today's camps live", "Who has not reached yet?", "How many HCWs have arrived?" */
export function matchLive(question) {
  const t = text(question);
  if (isHowTo(t) || OTHER_MODULE_RE.test(t)) return null;
  const range = parseDateRange(t);
  const today = parseDateRange('today');
  if (range && (range.from !== today.from || range.to !== today.to)) return null;
  const arrival = ARRIVAL_RE.test(t) && /\b(who|which|has|have|hasn|haven|how many|any|hcws?|camps?)\b/i.test(t);
  if (!arrival && !(LIVE_RE.test(t) && CAMP_RE.test(t))) return null;
  return { question: t, onlyMissing: arrival && /\b(not|no|hasn|haven|yet|missing)\b/i.test(t), ...filtersOf(t) };
}

const INSIGHT_RE =
  /\b(insights?|trends?|analy(?:sis|se|tics)|highlights?|summary|overview|snapshot|performance|how (?:are|is|was|were|did|have)\b.*\b(?:doing|going|go|been|perform\w*))\b/i;
const COMPARE_RE = /\b(compar\w+|versus|vs\.?|better|worse|than)\b/i;
/** One status, a ranking or another module: the lookups for those answer better. */
const NOT_INSIGHT_RE =
  /\b(unassigned|planned|executed|cancel\w*|refus\w*|reject\w*|overdue|hiring|pipeline|schedule|selfies?|sab theek|operations?|which client|who)\b/i;

/** "How are our camps doing this month?", "Camp insights for Pune", "Compare camps this month and last month" */
export function matchInsights(question) {
  const t = text(question);
  if (isHowTo(t) || !CAMP_RE.test(t) || OTHER_MODULE_RE.test(t) || NOT_INSIGHT_RE.test(t)) return null;
  const first = parseDateRange(t);
  const second = first && parseDateRange(t.replace(first.phrase, ' '));
  if (!INSIGHT_RE.test(t) && !(COMPARE_RE.test(t) && second)) return null;
  const names = filtersOf(t);
  // "Pune and Nagpur" side by side is two lookups, not one
  if ([names.party, names.place].some((n) => /\s(?:and|or|&|vs\.?|versus)\s|,/i.test(n))) return null;
  return { question: t, ...names };
}

// ── loading what a question covers ──────────────────────────────────────────

/** Days to check: the ones asked for, or the last week to the next three days. */
export function attentionRange(question, today, now) {
  return parseDateRange(question, now) || { from: addDaysIso(today, -ATTENTION_DAYS.back), to: addDaysIso(today, ATTENTION_DAYS.ahead) };
}

/** The two periods to compare. Two periods named in the question are used as they are, except that a running month is cut to today. */
export function insightPeriods(question, now) {
  const first = parseDateRange(question, now);
  const second = first && parseDateRange(question.replace(first.phrase, ' '), now);
  const range = second && second.from > first.from ? second : first || thisMonth(now);
  const fair = comparisonPeriods(range, now);
  if (!second) return fair;
  const other = range === first ? second : first;
  const adjacent = other.to === addDaysIso(range.from, -1) && fair.previous.from === other.from;
  return adjacent ? fair : { current: fair.current, previous: { from: other.from, to: other.to } };
}

// ── wording ─────────────────────────────────────────────────────────────────

const URGENCY_BADGE = {
  urgent: { text: 'Urgent', tone: 'danger' },
  soon: { text: 'Soon', tone: 'warning' },
  check: { text: 'Check', tone: 'info' },
};
const STATE_LABEL = {
  not_reached: ['HCW not checked in', 'danger'],
  no_hcw: ['No HCW yet', 'danger'],
  due: ['Not started', 'info'],
  reached: ['HCW reached', 'success'],
  done: ['Completed', 'success'],
};
const STATE_ORDER = ['not_reached', 'no_hcw', 'due', 'reached', 'done'];

const campPath = (camp) => `/camp-one/manage?findCampId=${encodeURIComponent(text(camp.campId))}`;
const doctorOf = (camp) => (formatDoctorName(camp.doctorName) ? `Dr. ${formatDoctorName(camp.doctorName)}` : 'Doctor not entered');
const cityOf = (camp) => text(camp.city) || text(camp.district);
const hcwOf = (camp) => (text(camp.hcwName) ? toProperTitleCase(text(camp.hcwName)) : '');
const whenOf = (camp, today) => {
  const day = campDayOf(camp);
  const label = day === today ? 'Today' : day === addDaysIso(today, 1) ? 'Tomorrow' : formatWeekdayDate(day, { weekday: 'short' });
  return [label, formatTime(camp.startTime)].filter(Boolean).join(', ');
};

/** The team knows camps by ID; a client's people know them by the doctor. */
function campCardItem(camp, { audience, today, badge, fields }) {
  const client = audience === 'client';
  return {
    id: text(camp._id),
    title: client ? doctorOf(camp) : `Camp ${text(camp.campId) || 'without ID'}`,
    sub: cityOf(camp),
    ...(client ? {} : { to: campPath(camp) }),
    badge,
    fields: [
      ...fields,
      { label: 'When', value: whenOf(camp, today) },
      { label: 'HCW', value: hcwOf(camp) },
      client ? { label: 'Camp ID', value: text(camp.campId) } : { label: 'Client', value: text(camp.clientName) },
    ],
  };
}

const forWhat = ({ party, place }) => `${party ? ` for ${party}` : ''}${place ? ` in ${place}` : ''}`;
const dash = (parts) => parts.map((p) => `• ${p}`).join('\n');

function reasonCounts(rows) {
  const counts = new Map();
  for (const { issues } of rows) for (const code of new Set(issues.map((i) => i.code))) counts.set(code, (counts.get(code) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([code, n]) => `${n} ${ATTENTION_LABEL[code]}`);
}

/** @returns {{ text: string, card: object|null, resultCount: number }} */
export function attentionAnswer(camps, { audience = 'team', now, today, range, params = {}, weatherFor, liveFor }) {
  const rows = listAttention(camps, { now, audience, weatherFor, liveFor, codes: params.codes || null });
  const kind = params.codes?.length === 1 ? ` (${ATTENTION_LABEL[params.codes[0]]})` : '';
  const days = rangeLabel(range);
  if (!rows.length) {
    return {
      text: `Good news: no camp${forWhat(params)} needs attention${kind}, ${days}.`,
      card: null,
      resultCount: 0,
    };
  }
  const urgent = rows.filter((r) => r.urgency === 'urgent').length;
  return {
    text: [
      `${plural(rows.length, 'camp')}${forWhat(params)} ${rows.length === 1 ? 'needs' : 'need'} attention${kind}${urgent ? `, ${urgent} urgent` : ''} (${days}).`,
      ...(params.codes?.length === 1 ? [] : [dash(reasonCounts(rows))]),
    ].join('\n'),
    card: {
      kind: 'records',
      label: 'Camps needing attention',
      items: rows.slice(0, MAX_ITEMS).map(({ camp, issues, urgency }) =>
        campCardItem(camp, {
          audience,
          today,
          badge: URGENCY_BADGE[urgency],
          fields: [
            { label: 'Why', value: issues.map((i) => i.reason).join('. ') },
            { label: 'Do next', value: issues[0].nextStep },
          ],
        })),
      more: Math.max(0, rows.length - MAX_ITEMS),
    },
    resultCount: rows.length,
  };
}

/** @returns {{ text: string, card: object|null, resultCount: number }} */
export function liveAnswer(camps, { audience = 'team', now, today, params = {}, liveFor }) {
  const { total, states, rows } = daySnapshot(camps, today, now, liveFor);
  if (!total) {
    return {
      text: `There are no camps${forWhat(params)} today, ${formatDate(today)}.${states.cancelled ? ` ${plural(states.cancelled, 'camp')} for today ${states.cancelled === 1 ? 'was' : 'were'} cancelled.` : ''}`,
      card: null,
      resultCount: 0,
    };
  }
  const arrived = states.reached + states.done;
  const wanted = params.onlyMissing ? ['not_reached', 'no_hcw', 'due'] : STATE_ORDER;
  const listed = rows
    .filter((r) => wanted.includes(r.state))
    .sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || text(a.camp.startTime).localeCompare(text(b.camp.startTime)));
  const parts = [
    states.done && `${states.done} completed`,
    states.reached && `${states.reached} with the HCW on site`,
    states.not_reached && `${states.not_reached} where the HCW has not checked in`,
    states.no_hcw && `${states.no_hcw} with no HCW yet`,
    states.due && `${states.due} not started`,
    states.cancelled && `${states.cancelled} cancelled (not counted above)`,
  ].filter(Boolean);
  return {
    text: `Today${forWhat(params)} at ${formatTime(now)}: ${plural(total, 'camp')}, HCW reached at ${arrived}.\n${dash(parts)}`,
    card: listed.length
      ? {
          kind: 'records',
          label: 'Today’s camps',
          items: listed.slice(0, MAX_LIVE_ITEMS).map(({ camp, state }) =>
            campCardItem(camp, {
              audience,
              today,
              badge: { text: STATE_LABEL[state][0], tone: STATE_LABEL[state][1] },
              fields: [{ label: 'In time', value: formatTime(camp.inTime) }],
            })),
          more: Math.max(0, listed.length - MAX_LIVE_ITEMS),
          ...(audience === 'team' ? { link: { to: '/sab-theek', label: 'Open Sab Theek' } } : {}),
        }
      : null,
    resultCount: total,
  };
}

function change(now, before, unit = '') {
  if (now == null || before == null) return '';
  if (now === before) return ', no change';
  return `, ${now > before ? 'up' : 'down'} from ${before.toLocaleString('en-IN')}${unit}`;
}

/** Plain facts about a period, compared with the one before; used in the app and on WhatsApp. */
export function insightLines(current, previous, { audience = 'team' } = {}) {
  const c = summarizePeriod(current.camps, current.now);
  const p = summarizePeriod(previous.camps, current.now);
  const compare = p.due > 0;
  const lines = [
    `Completed: ${c.done} of ${plural(c.due, 'camp')}${c.doneRate == null ? '' : ` (${c.doneRate}%)`}${compare ? `, was ${p.done} of ${p.due} (${p.doneRate}%)` : ''}`,
    `Cancelled: ${c.cancelled}${c.cancelled ? ` (${c.cancelledByClient} by client, ${c.cancelledByTylo} by Tylo)` : ''}${compare ? change(c.cancelled, p.cancelled) : ''}`,
  ];
  if (audience === 'client' && c.open) lines.push(`Report being completed: ${plural(c.open, 'camp')}`);
  if (c.screened || p.screened) lines.push(`People screened: ${c.screened.toLocaleString('en-IN')}${compare ? change(c.screened, p.screened) : ''}`);
  if (c.rated) lines.push(`HCWs on time: ${c.onTimeRate}% of ${plural(c.rated, 'camp')}${p.rated ? change(c.onTimeRate, p.onTimeRate, '%') : ''}`);
  if (c.topCities.length > 1) lines.push(`Most camps: ${c.topCities.map((t) => `${t.name} ${t.count}`).join(', ')}`);

  const notes = [];
  if (audience === 'team' && c.open) notes.push(`${plural(c.open, 'camp')} ${c.open === 1 ? 'is' : 'are'} over but not marked executed or cancelled, so these figures will still change.`);
  for (const h of c.hotspots) {
    notes.push(h.kind === 'cancelled'
      ? `${h.count} of ${h.of} cancellations were in ${h.city}.${audience === 'team' ? ' Check HCW cover and clinic confirmations there.' : ''}`
      : `${h.count} of ${h.of} late arrivals were in ${h.city}.${audience === 'team' ? ' Plan more travel time there.' : ''}`);
  }
  if (compare && c.due >= 5 && p.due >= 5 && p.doneRate - c.doneRate >= 10) notes.push(`The completion rate fell by ${p.doneRate - c.doneRate} points.`);
  return { lines, notes, figures: c, before: p };
}

/** @returns {{ text: string, card: null, resultCount: number }} */
export function insightsAnswer(current, previous, { audience = 'team', params = {} } = {}) {
  const { lines, notes, figures, before } = insightLines(current, previous, { audience });
  const label = rangeLabel(current.range);
  if (!figures.due && !before.due) {
    return { text: `No camps${forWhat(params)} have taken place, ${label}, so there is nothing to compare yet.`, card: null, resultCount: 0 };
  }
  return {
    text: [
      `Camps${forWhat(params)}, ${label}${before.due ? `, compared with ${rangeLabel(previous.range)}` : ''}:`,
      dash(lines),
      ...(notes.length ? ['', 'What stands out:', dash(notes)] : []),
    ].join('\n'),
    card: null,
    resultCount: figures.due,
  };
}

/**
 * The short brief shown when Zen opens: figures to tap, and the most urgent camps.
 * Each tile carries the question it asks, so tapping always opens the matching answer.
 */
export function campBrief(camps, { audience = 'team', now, today, weatherFor, liveFor, monthCamps = null }) {
  const day = daySnapshot(camps, today, now, liveFor);
  const attention = listAttention(camps, { now, audience, weatherFor, liveFor });
  const urgent = attention.some((r) => r.urgency === 'urgent');
  const tiles = [
    { key: 'today', label: 'Camps today', value: day.total, tone: 'plain', ask: 'Show today’s camps live' },
    { key: 'reached', label: 'HCW reached', value: day.states.reached + day.states.done, tone: day.states.not_reached ? 'warning' : 'plain', ask: day.states.not_reached ? 'Which HCWs have not reached yet?' : 'Show today’s camps live' },
    { key: 'attention', label: 'Need attention', value: attention.length, tone: urgent ? 'danger' : attention.length ? 'warning' : 'success', ask: 'Which camps need attention?' },
  ];
  if (audience === 'client') {
    if (monthCamps) tiles.push({ key: 'month', label: 'Done this month', value: summarizePeriod(monthCamps, now).done, tone: 'plain', ask: 'How are our camps doing this month?' });
  } else {
    const tomorrow = daySnapshot(camps, addDaysIso(today, 1), now);
    tiles.push({ key: 'tomorrow', label: 'No HCW tomorrow', value: tomorrow.states.no_hcw, tone: tomorrow.states.no_hcw ? 'danger' : 'plain', ask: 'Which camps need attention tomorrow?' });
  }
  return {
    asOf: now.toISOString(),
    tiles,
    top: attention.slice(0, 2).map(({ camp, issues, urgency }) => ({
      id: text(camp._id),
      title: [audience === 'client' ? doctorOf(camp) : `Camp ${text(camp.campId)}`, cityOf(camp)].filter(Boolean).join(', '),
      reason: issues[0].reason,
      tone: URGENCY_BADGE[urgency].tone,
      ask: text(camp.campId) ? `What is the status of camp ${text(camp.campId)}?` : 'Which camps need attention?',
    })),
  };
}

/** One sentence about a single camp, for a status answer. */
export function campNote(camp, options) {
  const [row] = listAttention([camp], options);
  return row ? `${row.issues[0].reason}. Do next: ${row.issues[0].nextStep}.` : '';
}

