/**
 * Zen for clients in Client One: live, read-only answers about their own camps.
 *
 * Who sees what: exactly what this login already sees in Client One. Same programme, same region or
 * city limits, same section switches (Camps for camp answers, Dashboard for results, Clinic Insights
 * for today's check-in and selfie location). Answers are plain rules: no AI, so client camp data
 * never leaves TYLO ONE. Never included: chargeable status, typed remarks, HCW phone numbers,
 * internal reviews or payments.
 */
import { escapeRegex } from '../../utils/escapeRegex.js';
import { formatTime, formatWeekdayDate } from '../../utils/dateFormat.js';
import { formatDoctorName, toProperTitleCase } from '../../utils/textFormat.js';
import { resolveEffectiveFeatures } from '../clientOne/clientOne.features.js';
import { applyMemberCampVisibility } from '../clientOne/clientOne.members.js';
import { buildClientOneClinicInsights } from '../clientOne/clientOne.clinicInsights.js';
import { buildCampScopeFilter } from '../clientOne/clientOne.service.js';
import { extractNames, isHowTo, parseDateRange, plural, rangeLabel } from './skills/askShared.js';
import {
  attentionAnswer,
  attentionRange,
  campBrief,
  insightPeriods,
  insightsAnswer,
  liveAnswer,
  matchAttention,
  matchInsights,
  matchLive,
} from './skills/campAnswers.js';
import { extractCampIdentifier } from './skills/campLookup.js';
import { campRules, zenData, zenLoaders } from './skills/readOnlyData.js';
import { campStatusText, searchCamps } from './zen.whatsapp.js';

const { addDaysIso, campDayOf, istTodayIso, listAttention } = campRules;
const MAX_ITEMS = 5;
const MAX_CAMPS = 5000;
/** A slow read is given up, so Zen can never hold the database. */
const READ_MS = 8000;
/** A doctor or city named without dates is looked for in these days. */
const SEARCH_DAYS = { back: 90, ahead: 90 };
/** What one camp's card shows. Remarks and charges are never loaded. */
const CARD_FIELDS = `${campRules.CAMP_TODAY_FIELDS} selfieReceipts actualPatients`;

/** Tasks explained by the page's guides rather than looked up. */
const TASK_RE = /\b(book|rebook|export|download|upload|password|pin|sign in|log ?in|link|invoices?|purchase order|po|annexures?|share)\b/i;
const CAMP_WORDS_RE = /\b(camps?|dr\.?|doctor|clinic)\b/i;

const text = (value) => String(value ?? '').trim();

async function loadCamps({ access, member }, extra, fields) {
  const filter = applyMemberCampVisibility(buildCampScopeFilter(access), member);
  const rows = await zenData.camps.find({ $and: [filter, extra] }).select(fields).sort({ campDate: 1 }).limit(MAX_CAMPS).maxTime(READ_MS);
  return (rows || []).map((row) => (row?.toObject ? row.toObject() : row));
}
const campsToCheck = async (session, range, today) =>
  (await Promise.all(campRules.attentionReads(range, today).map((r) => loadCamps(session, { ...inDays(r.days), ...r.where }, r.fields)))).flat();
const inDays = ({ from, to }) => ({ campDate: { $gte: from, $lt: addDaysIso(to, 1) } });

/** Today's check-in details for this login, as Clinic Insights shows them; nothing when it is switched off. */
async function clinicInsights(session, features, now) {
  if (features.clinicInsights === false) return () => null;
  const { rows } = await buildClientOneClinicInsights({ access: session.access, member: session.member, isPreview: session.access.isPreview }, { now });
  const byCampId = new Map(rows.map((row) => [row.campId, row]));
  return (camp) => byCampId.get(camp.campId) || null;
}

const doctorOf = (camp) => (formatDoctorName(camp.doctorName) ? `Dr. ${formatDoctorName(camp.doctorName)}` : 'Doctor not entered');
const STATUS_TONE = { Completed: 'success', Cancelled: 'plain', 'Request not approved': 'plain', 'Healthcare worker has reached': 'success' };

function campItem(camp, issue) {
  const status = campStatusText(camp);
  const cancelled = campRules.isCampCancelled(camp);
  return {
    id: text(camp._id),
    title: doctorOf(camp),
    sub: text(camp.city),
    badge: { text: status, tone: STATUS_TONE[status] || 'info' },
    fields: [
      { label: 'When', value: [formatWeekdayDate(campDayOf(camp), { weekday: 'short' }), formatTime(camp.startTime)].filter(Boolean).join(', ') },
      ...(cancelled
        ? []
        : [
            { label: 'HCW', value: text(camp.hcwName) && !camp.hcwGapOverridePendingApproval ? toProperTitleCase(text(camp.hcwName)) : 'Not assigned yet' },
            { label: 'In time', value: formatTime(camp.inTime) },
            { label: 'Out time', value: formatTime(camp.outTime) },
            { label: 'People screened', value: Number(camp.actualPatients) > 0 ? String(Number(camp.actualPatients)) : '' },
          ]),
      ...(issue ? [{ label: 'Please note', value: `${issue.reason}. ${issue.nextStep}.` }] : []),
      { label: 'Camp ID', value: text(camp.campId) },
    ],
  };
}

const STATUS_WORDS = [
  [/\bcancel\w*\b/i, 'cancelled', (c) => campRules.isCampCancelled(c)],
  [/\b(completed|executed|finished|done)\b/i, 'completed', (c) => campRules.isCampDone(c)],
  [/\b(un-?assigned|no hcw|without (?:an? )?(?:hcw|healthcare worker))\b/i, 'without a healthcare worker yet', (c, now) => campRules.campState(c, now, null) === 'no_hcw'],
  [/\b(pending|waiting|not confirmed|being confirmed)\b/i, 'waiting to be confirmed', (c, now) => campRules.campState(c, now, null) === 'request'],
];

/** Camps by ID, doctor, city, dates and status, with a count. */
async function searchAnswer(question, session, { now, today, liveFor }) {
  const range = parseDateRange(question, now);
  const id = extractCampIdentifier(question);
  if (id) {
    const rows = await loadCamps(session, { campId: new RegExp(`^${escapeRegex(id)}$`, 'i') }, CARD_FIELDS);
    if (rows.length) return cardFor(rows, `Here is camp ${text(rows[0].campId)}.`);
  }
  if (id && !range) return { text: `I couldn’t find camp “${id}” among your camps. Please check the camp ID.`, card: null, resultCount: 0 };
  const place = extractNames(question).place;
  const status = STATUS_WORDS.find(([re]) => re.test(question));
  const names = /\b(?:dr\.?|doctor)\s/i.test(question) || (!range && !status && !place && !/\b(my|our|all|show|list|upcoming|next|coming|how many)\b/i.test(question));
  const days = range || (names || place ? { from: addDaysIso(today, -SEARCH_DAYS.back), to: addDaysIso(today, SEARCH_DAYS.ahead) } : status ? { from: `${today.slice(0, 8)}01`, to: today } : { from: today, to: addDaysIso(today, 7) });
  let rows = await loadCamps(session, inDays(days), campRules.CAMP_LIST_FIELDS);
  if (names) {
    const found = searchCamps(rows, question, now);
    if (!found) return null; // no camp, doctor or date in it: not a lookup
    rows = found;
  }
  if (place) rows = rows.filter((c) => new RegExp(escapeRegex(place), 'i').test(`${text(c.city)} ${text(c.state)}`));
  if (status) rows = rows.filter((c) => status[2](c, now));
  const what = `${status ? ` ${status[1]}` : ''}${place ? ` in ${place}` : ''}, ${rangeLabel(days)}`;
  return rows.length
    ? cardFor(rows, `I found ${plural(rows.length, 'camp')}${what}.`)
    : { text: `I couldn’t find any camps${what}. Try other dates, or a doctor’s name or camp ID.`, card: null, resultCount: 0 };

  async function cardFor(list, line) {
    // Coming camps first when no dates were asked for
    const ordered = range ? list : [...list.filter((c) => campDayOf(c) >= today), ...list.filter((c) => campDayOf(c) < today).reverse()];
    const picked = ordered.slice(0, MAX_ITEMS).map((c) => c._id);
    // The full card only for the few camps shown
    const cards = new Map((await loadCamps(session, { _id: { $in: picked } }, CARD_FIELDS)).map((c) => [c._id, c]));
    const shown = picked.map((key) => cards.get(key)).filter(Boolean);
    const [weatherFor, live] = await Promise.all([zenLoaders.savedCampWeather(shown, now), liveFor()]);
    const issues = new Map(listAttention(shown, { now, audience: 'client', weatherFor, liveFor: live }).map((r) => [r.camp, r.issues[0]]));
    return {
      text: line,
      card: { kind: 'records', label: 'Your camps', items: shown.map((c) => campItem(c, issues.get(c))), more: Math.max(0, list.length - MAX_ITEMS) },
      resultCount: list.length,
    };
  }
}

/**
 * A live answer for a client, or null when the page's guides should answer instead.
 * @param {{ question: string, session: { access: object, member: object|null }, now?: Date }} input
 * @returns {Promise<{ text: string, card: object|null, resultCount: number } | null>}
 */
export async function answerClientQuestion({ question, session, now = new Date() }) {
  const t = text(question);
  if (!t || isHowTo(t) || TASK_RE.test(t)) return null;
  const attention = matchAttention(t);
  const live = attention ? null : matchLive(t);
  const insights = attention || live ? null : matchInsights(t);
  if (!attention && !live && !insights && !CAMP_WORDS_RE.test(t) && !extractCampIdentifier(t)) return null;

  const features = resolveEffectiveFeatures(session.access, session.member);
  if (features.campTracker === false || (insights && features.dashboard === false)) {
    return { text: 'Your login does not include this information. Please ask your Tylo coordinator, or the person who manages Client One in your team.', card: null, resultCount: 0 };
  }
  const today = istTodayIso(now);
  let liveRows = null;
  const liveFor = async () => (liveRows ||= await clinicInsights(session, features, now));

  // Their own programme is all they see, so a client name in the question adds nothing
  const inPlace = (camps, place) => (place ? camps.filter((c) => new RegExp(escapeRegex(place), 'i').test(`${text(c.city)} ${text(c.state)}`)) : camps);
  if (attention) {
    const params = { ...attention, party: '' };
    // Clients are told about today and coming camps, never about paperwork on past ones
    const asked = attentionRange(t, today, now);
    const range = asked.from < today && asked.to >= today ? { ...asked, from: today } : asked;
    const [found, liveOf] = await Promise.all([campsToCheck(session, range, today), liveFor()]);
    const camps = inPlace(found, params.place);
    return attentionAnswer(camps, { audience: 'client', now, today, range, params, weatherFor: await zenLoaders.savedCampWeather(camps, now), liveFor: liveOf });
  }
  if (live) {
    const params = { ...live, party: '' };
    const [found, liveOf] = await Promise.all([loadCamps(session, inDays({ from: today, to: today }), campRules.CAMP_LIST_FIELDS), liveFor()]);
    return liveAnswer(inPlace(found, params.place), { audience: 'client', now, today, params, liveFor: liveOf });
  }
  if (insights) {
    const params = { ...insights, party: '' };
    const { current, previous } = insightPeriods(t, now);
    const [camps, before] = await Promise.all([current, previous].map((range) => loadCamps(session, inDays(range), campRules.CAMP_PERIOD_FIELDS)));
    return insightsAnswer(
      { camps: inPlace(camps, params.place), range: current, now },
      { camps: inPlace(before, params.place), range: previous },
      { audience: 'client', params },
    );
  }
  return searchAnswer(t, session, { now, today, liveFor });
}

/** The brief shown when a client opens Zen; null when their login has no camps section. */
export async function clientCampBrief({ session, now = new Date() }) {
  const features = resolveEffectiveFeatures(session.access, session.member);
  if (features.campTracker === false) return null;
  const today = istTodayIso(now);
  const [camps, monthCamps, liveFor] = await Promise.all([
    campsToCheck(session, { from: today, to: addDaysIso(today, campRules.ATTENTION_DAYS.ahead) }, today),
    features.dashboard === false ? null : loadCamps(session, inDays({ from: `${today.slice(0, 8)}01`, to: today }), campRules.CAMP_PERIOD_FIELDS),
    clinicInsights(session, features, now),
  ]);
  return campBrief(camps, {
    audience: 'client',
    now,
    today,
    weatherFor: await zenLoaders.savedCampWeather(camps, now),
    liveFor,
    monthCamps,
  });
}
