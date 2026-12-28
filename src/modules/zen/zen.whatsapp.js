/**
 * Zen on WhatsApp: a client's field person says hello, picks from a menu and checks their camps (status,
 * Health Care Worker, GPS selfie) without calling the coordinator. Off unless ZEN_WHATSAPP_ENABLED=true.
 * A greeting never shows camp details, and never tells anyone whether a number is registered.
 *
 * Who may ask: numbers in the Client One User Base or the Client Master SPOC list. They see exactly
 * the camps their Client One login shows. Every reply is fixed wording; anything else goes to a person.
 * AI may read a typed sentence to work out which of these replies it asks for (zen.whatsapp.read.js, off by default).
 */
import { formatTime, formatWeekdayDate } from '../../utils/dateFormat.js';
import { formatDoctorName, toProperTitleCase } from '../../utils/textFormat.js';
import { env } from '../../config/env.js';
import { applyMemberCampVisibility } from '../clientOne/clientOne.members.js';
import { resolveEffectiveFeatures } from '../clientOne/clientOne.features.js';
import { ClientOneAccess, ClientOneMember } from '../clientOne/clientOne.model.js';
import { buildCampScopeFilter, programmeKeysFromMaster } from '../clientOne/clientOne.service.js';
import { whatsapp } from '../whatsapp/index.js';
import { normalizePhone } from '../whatsapp/phone.js';
import { CHOICE_LIMITS } from '../whatsapp/whatsapp.constants.js';
import { alertTeam, findCamp, findCampContact, quotedCamp } from '../campOps/campWhatsAppReplies.js';
import { isCampExecutedForPayout, isExecutionClosedOut } from '../campOps/campOps.lifecycle.js';
import { CampOpsCamp, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { istTodayIso } from '../campOps/istTime.js';
import { CAMP_LIST_FIELDS, CAMP_PERIOD_FIELDS, listAttention } from '../campOps/campIntelligence.js';
import { insightLines, insightPeriods } from './skills/campAnswers.js';
import { rangeLabel } from './skills/askShared.js';
import { isReaderOn, readMessage } from './zen.whatsapp.read.js';
import { FILE_KINDS, askedFiles, asksIfSelfieCame, campFiles } from './zen.campFiles.js';

const SOURCE_MODULE = 'zen';
const MINUTE = 60_000;
/** A list or camp the person is choosing from is forgotten after this. */
const SESSION_MS = 30 * MINUTE;
/** After a person from Tylo writes, or is asked for, Zen answers only greetings, "Menu" and taps. */
const HUMAN_MS = 120 * MINUTE;
/** Messages delivered late by Meta are left for the team instead of being answered out of turn. */
const LATE_MS = 30 * MINUTE;
const MAX_REPLIES_PER_HOUR = 40;
/** Typed, or a button they pressed. */
const WRITTEN = new Set(['text', 'button', 'interactive']);
const LIST_SIZE = 8;
/** Files sent for one request. The coordinator can share the rest. */
const MAX_FILES = 10;
const LIST_DAYS = { back: 1, ahead: 7 };
const SEARCH_DAYS = { back: 45, ahead: 90 };
const MAX_CAMPS = 1000;

const words = (list) => new Set(list.split(' '));
/** Ignored around a greeting or a thank-you: "Hello sir", "ok thanks Zen". */
const FILLER = words('sir madam maam mam team zen tylo ji all dear there bhai good morning afternoon evening सर जी');
/** Compared with repeated letters removed, so "hiii", "heyyy" and "hellooo" match too. */
const GREETINGS = words('hi hie hy hye hey heya helo hlo hlw halo menu start help greetings gm namaste namasthe namastey namaskar namaskaram namaskara vanakam pranam suprabhat salam salaam asalamualaikum adab नमस्ते नमस्कार हाय हेलो हैलो हलो प्रणाम सुप्रभात নমস্কার નમસ્તે ਨਮਸਤੇ வணக்கம் నమస్కారం నమస్తే ನಮಸ್ಕಾರ നമസ്കാരം سلام');
/** Openings of more than one word. */
const OPENINGS = /\b(?:how (?:are|r) (?:you|u)(?: doing)?|how do you do|good day|kaise (?:ho|hain?)(?: aap)?|aap kaise (?:ho|hain?)|kem cho|sat sri akal|ram ram|radhe radhe|jai (?:hind|jinendra|shree? krishna|shree? ram|mata di)|as+al+am[uo]? ?al[ae]i?kum|(?:is )?(?:any ?one|any ?body) there|(?:i )?need (?:some )?help|(?:can|could) you (?:please )?help(?: me)?|(?:please )?help me)\b/g;
const ACKS = words('ok okay k thanks thank you thankyou thx noted yes no done sure haan nahi theek thik hai dhanyavaad shukriya great welcome ठीक है धन्यवाद');
/** Needs no answer from anyone. "yes" and "no" are not here: they may answer a question from the team. */
const THANKS = words('ok okay k thanks thank you thankyou thx noted done sure theek thik hai dhanyavaad shukriya great welcome ठीक है धन्यवाद');
/** Zen changes nothing, so these go to the coordinator. "cancelled" is not here: it asks for a status. */
const HUMAN_WORDS = words('0 coordinator human agent call callback cancel reschedule postpone prepone leave chutti absent unavailable late delay delayed change changes shift complaint complain problem issue urgent badal badalna badlo कॉल कैंसल शिकायत');
/** Asks for the camp list without naming a camp. */
const CAMP_WORDS = words('camp camps clinic clinics list schedule कैंप कैम्प');
/** Short questions about the camp just viewed. */
const FOLLOW_UPS = words('selfie gps photo hcw worker nurse technician status reached reach name naam time started start patients patient kaun kahan aaya aayi aaye pahucha pahuncha pahunch pahunchi pahuchi aayega aayegi aayenge aaega aaegi aarahi aaraha coming visiting arrived who where cancelled confirmed सेल्फी कौन कहाँ नाम');

/** Hindi and English day names, Sunday first. Short forms ("sun", "sat") are ordinary words, so not here. */
const WEEKDAYS = [['sunday', 'ravivar', 'itwar', 'रविवार'], ['monday', 'somvar', 'somwar', 'सोमवार'], ['tuesday', 'mangalvar', 'mangalwar', 'मंगलवार'], ['wednesday', 'budhvar', 'budhwar', 'बुधवार'],
  ['thursday', 'guruvar', 'guruwar', 'गुरुवार'], ['friday', 'shukravar', 'shukrawar', 'शुक्रवार'], ['saturday', 'shanivar', 'shaniwar', 'शनिवार']];
/** Tells whether "kal" and "parso" are ahead or behind. */
const AHEAD = /\b(?:raha hai|rahi hai|rahe hain?|hoga|hogi|honge|aa+[ye]*g[aei]|aayenge|jayeg[ai]|will|karna)\b/;
const BEHIND = /\b(?:tha|thi|hua|hui|hue|aaya|aayi|aaye|gaya|gayi|did|was)\b/;
/** "11 baje kar do", "make it 4 pm": a new time is for the coordinator. */
const NEW_TIME = /\b\d{1,2}(?: \d{2})? ?(?:baje|am|pm)\b.*\b(?:kar|karo|kardo|rakho|rakh|chalega)\b|\b(?:make|move|start) it\b.*\b\d/;

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

const SELECT = [
  'campId', 'clientId', 'clientName', 'campaignName', 'doctorName', 'campAddress', 'hospitalName', 'clinicName', 'city', 'campDate',
  'startTime', 'status', 'requestReviewStatus', 'executionStatus', 'hcwName', 'hcwContact', 'hcwGapOverridePendingApproval',
  'inTime', 'outTime', 'selfieReceipts', 'executionDocuments', 'inTimeSelfieUrl', 'outTimeSelfieUrl', 'actualPatients', 'executorFormStatus',
].join(' ');

const text = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const plain = (value) => text(value).toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s/-]/gu, ' ').replace(/\s+/g, ' ').trim() || (/👋/u.test(text(value)) ? 'hi' : '');
const campDay = (camp) => String(camp.campDate || '').slice(0, 10);
const wordsOf = (value) => plain(value).split(' ').filter(Boolean);
/** Every word is a greeting or thanks, give or take filler, with at least one that is not filler. */
const isOnly = (list, set) => list.every((w) => set.has(w) || FILLER.has(w)) && list.some((w) => set.has(w));
const isOpening = (word) => GREETINGS.has(word) || GREETINGS.has(word.replace(/([a-z])\1+/g, '$1'));
/** Any opening message: "Hello sir", "Namaste ji", "heyyy", "good morning, how are you". */
function isGreeting(input) {
  const list = plain(input).replace(OPENINGS, ' hi ').split(' ').filter(Boolean);
  return list.length > 0 && list.every((w) => isOpening(w) || FILLER.has(w)) && list.some((w) => isOpening(w) || ['good', 'zen'].includes(w));
}
const last10 = (value) => String(value || '').replace(/\D/g, '').slice(-10);

function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ── who is asking ───────────────────────────────────────────────────────────

const isLive = (access) => access.isActive !== false && !access.revokedAt
  && !(access.expiresAt && Date.parse(access.expiresAt) <= Date.now());

/**
 * summaryFilters: the programmes whose results (Dashboard) this person may also see.
 * fileFilters: the programmes whose camp photos and forms (Clinic Insights) they may also open.
 * @returns {Promise<{ name: string, filters: object[], summaryFilters: object[], fileFilters: object[], clientIds: string[] } | null>} null = not on either list
 */
export async function findClientPerson(phoneE164) {
  const phone = normalizePhone(phoneE164);
  if (!phone) return null;
  const digits = last10(phone);
  const [members, masters] = await Promise.all([
    ClientOneMember.find({ status: 'active', mobile: { $in: [...new Set([digits, phone, `0${digits}`])] } }),
    CampOpsClientMaster.find({ isDeleted: false }).select('clientId clientName programName drugTherapyName campName spocName spocNumber isActive'),
  ]);
  // The field can hold more than one number, separated by a comma or slash.
  const spocOf = masters.filter((m) => m.isActive !== false
    && String(m.spocNumber || '').split(/[,;/]+/).some((n) => normalizePhone(n) === phone));
  const mine = members.filter((m) => normalizePhone(m.mobile) === phone);
  if (!mine.length && !spocOf.length) return null;

  const masterIds = [...new Set([...mine.map((m) => m.clientMasterId), ...spocOf.map((m) => m._id)].map(String))];
  const accesses = await ClientOneAccess.find({ clientMasterId: { $in: masterIds } });
  const accessFor = (id) => accesses.filter((a) => String(a.clientMasterId) === String(id));
  const filters = [];
  const summaryFilters = [];
  const fileFilters = [];
  const clientIds = new Set();
  const allow = (scope, member, features = {}) => {
    const filter = applyMemberCampVisibility(buildCampScopeFilter(scope), member);
    filters.push(filter);
    if (features.dashboard !== false) summaryFilters.push(filter);
    if (features.clinicInsights !== false) fileFilters.push(filter);
    clientIds.add(String(scope.clientId));
  };

  for (const member of mine) {
    const access = accessFor(member.clientMasterId).find(isLive);
    const features = access && resolveEffectiveFeatures(access, member);
    if (features && features.campTracker !== false) allow(access, member, features);
  }
  for (const master of spocOf) {
    const rows = accessFor(master._id);
    const access = rows.find(isLive);
    // A SPOC needs no Client One login, but one that was switched off stays off.
    if (rows.length && !access) continue;
    const features = access ? resolveEffectiveFeatures(access) : {};
    if (features.campTracker === false) continue;
    if (master.clientId) allow(access || programmeKeysFromMaster(master), null, features);
  }
  if (!filters.length) return null;
  const clientNames = [...new Set(masters.filter((m) => clientIds.has(String(m.clientId))).map((m) => text(m.clientName)).filter(Boolean))];
  return { name: text(mine[0]?.fullName || spocOf[0]?.spocName), filters, summaryFilters, fileFilters, clientIds: [...clientIds], clientNames };
}

const campsFor = (person, { back, ahead }, now) => {
  const today = istTodayIso(now);
  return campsBetween(person.filters, { from: addDays(today, -back), to: addDays(today, ahead) }, SELECT);
};

async function campsBetween(filters, { from, to }, select) {
  const found = new Map();
  for (const filter of filters) {
    const rows = await CampOpsCamp.find({
      ...filter, campDate: { $gte: from, $lt: addDays(to, 1) },
    }).select(select).sort({ campDate: 1, startTime: 1 }).limit(MAX_CAMPS).maxTime(8000);
    for (const row of rows) found.set(String(row._id), row.toObject ? row.toObject() : row);
  }
  const key = (c) => `${campDay(c)} ${c.startTime}`;
  return [...found.values()].sort((a, b) => key(a).localeCompare(key(b)));
}

// ── what they are told ──────────────────────────────────────────────────────

function selfieTime(camp) {
  const receipt = (camp.selfieReceipts || []).find((r) => r.type === 'in');
  if (receipt?.receivedAt) {
    return new Date(receipt.receivedAt).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
  }
  const uploaded = camp.inTimeSelfieUrl || (camp.executionDocuments || []).some((d) => d?.docType === 'gps_selfie');
  return uploaded ? 'yes' : '';
}

function isCancelled(camp) {
  return ['cancelled', 'rejected'].includes(camp.status) || isExecutionClosedOut(camp.executionStatus);
}

export function campStatusText(camp) {
  if (camp.status === 'rejected') return 'Request not approved';
  if (isCancelled(camp)) return 'Cancelled';
  if (camp.status === 'executed' || isCampExecutedForPayout(camp)) return 'Completed';
  if (camp.status === 'approved') {
    if (text(camp.outTime)) return 'Camp finished, report being completed';
    if (text(camp.inTime) || selfieTime(camp)) return 'Health Care Worker has reached';
    return hasWorker(camp) ? 'Confirmed, Health Care Worker assigned' : 'Approved, Health Care Worker being arranged';
  }
  return camp.requestReviewStatus === 'information_requested' ? 'Waiting for more details from your team' : 'Request being reviewed';
}

const hasWorker = (camp) => Boolean(text(camp.hcwName)) && !camp.hcwGapOverridePendingApproval;
const doctorOf = (camp) => (formatDoctorName(camp.doctorName) ? `Dr. ${formatDoctorName(camp.doctorName)}` : 'Doctor not entered');

function dayLabel(iso, now) {
  const today = istTodayIso(now);
  if (iso === today) return 'Today';
  if (iso === addDays(today, 1)) return 'Tomorrow';
  if (iso === addDays(today, -1)) return 'Yesterday';
  return formatWeekdayDate(iso, { weekday: 'short' });
}

// Ids come back when a button or list line is tapped. A camp id only opens a camp this person may see.
const TAP = {
  menu: 'zen:menu', today: 'zen:today', coming: 'zen:coming', find: 'zen:find', photos: 'zen:photos', person: 'zen:person',
  camp: 'zen:camp:', summary: 'zen:summary', files: 'zen:files:', message: 'zen:message', absent: 'zen:absent',
};
const MENU_TAPS = new Set([TAP.menu, TAP.today, TAP.coming, TAP.find, TAP.photos, TAP.summary]);
const MY_CAMPS = { id: TAP.menu, title: 'My camps' };
const askCoordinator = (camp) => ({ id: camp ? `${TAP.person}:${camp._id}` : TAP.person, title: 'Ask coordinator' });
const BOTH = { buttons: [MY_CAMPS, askCoordinator()] };
/** What to send for a camp: file kinds joined by "-", or "menu" to choose. */
const fileTap = (camp, kinds = ['menu']) => `${TAP.files}${kinds.join('-')}:${camp._id}`;
const SUMMARY = { id: TAP.summary, title: 'This month' };
const ONLY_MY_CAMPS = { buttons: [MY_CAMPS] };
const ONLY_COORDINATOR = { buttons: [askCoordinator()] };
const clip = (value, max) => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);

/** Same labels and order as the approved camp messages, so every message about a camp reads alike. */
export function campDetailsText(camp) {
  const line = (label, value) => `*${label}:* ${value}`;
  const lines = [
    `*${doctorOf(camp)}*`,
    line('Status', campStatusText(camp)),
    line('Clinic Date', formatWeekdayDate(campDay(camp))),
    line('Clinic Timing', formatTime(camp.startTime)),
    line('Clinic Address', clip(text(camp.campAddress || camp.hospitalName || camp.clinicName || camp.city), 300) || 'Not entered'),
  ];
  if (!isCancelled(camp)) {
    lines.push(line('HCW Name', hasWorker(camp) ? toProperTitleCase(text(camp.hcwName)) : 'Not assigned yet'));
    if (hasWorker(camp) && text(camp.hcwContact)) lines.push(line('HCW Number', text(camp.hcwContact)));
    const selfie = selfieTime(camp);
    if (selfie) lines.push(line('GPS Selfie', `Received${selfie === 'yes' ? '' : ` at ${formatTime(selfie)}`}`));
    else if (hasWorker(camp)) lines.push(line('GPS Selfie', 'Not received yet'));
    if (text(camp.inTime)) lines.push(line('In Time', formatTime(camp.inTime)));
    if (text(camp.outTime)) lines.push(line('Out Time', formatTime(camp.outTime)));
    if (Number(camp.actualPatients) > 0) lines.push(line('People Screened', Number(camp.actualPatients)));
  }
  if (text(camp.campId)) lines.push(line('Camp ID', text(camp.campId)));
  return lines.join('\n');
}

/** A direct answer to "has the selfie come?". */
export function selfieAnswerText(camp, now) {
  if (camp.status === 'rejected') return campDetailsText(camp);
  const selfie = selfieTime(camp);
  const answer = () => {
    if (selfie) return `The Health Care Worker's GPS selfie was received${selfie === 'yes' ? '' : ` at ${formatTime(selfie)}`}.`;
    if (isCancelled(camp)) return 'This camp is cancelled, so there is no GPS selfie.';
    if (campDay(camp) > istTodayIso(now)) return 'This camp has not taken place yet. The GPS selfie is sent when the Health Care Worker reaches the clinic.';
    if (!hasWorker(camp)) return 'A Health Care Worker is still being arranged for this camp, so there is no GPS selfie yet.';
    return 'The Health Care Worker\'s GPS selfie has not been received yet. For an update, please tap *Ask coordinator*.';
  };
  return `*${doctorOf(camp)}*, ${formatWeekdayDate(campDay(camp))}\n\n${answer()}`;
}

function listText(heading, camps, now, purpose = 'to see its status, HCW and GPS selfie') {
  const shown = camps.slice(0, LIST_SIZE);
  return [
    ...heading,
    ...shown.map((c, i) => `${i + 1}. ${dayLabel(campDay(c), now)}, ${formatTime(c.startTime)}, ${doctorOf(c)}${text(c.city) ? `, ${text(c.city)}` : ''}${isCancelled(c) ? ' (cancelled)' : ''}`),
    ...(camps.length > shown.length ? [`and ${camps.length - shown.length} more`] : []),
    '',
    `Tap *${CHOOSE}* ${purpose}.`,
    'You can also type a doctor\'s name, a camp ID or a date like 15-01.',
  ].join('\n');
}

const CHOOSE = 'Choose a camp';

/** The same camps as a list to tap. Typing the number still works. */
function listChoices(camps, now, { summary = false, help = true, idFor = (c) => `${TAP.camp}${c._id}` } = {}) {
  const { ROW_TITLE, ROW_DETAIL } = CHOICE_LIMITS;
  return {
    list: {
      label: CHOOSE,
      sections: [
        {
          title: 'Camps',
          rows: camps.slice(0, LIST_SIZE).map((c) => ({
            id: idFor(c),
            title: clip(doctorOf(c), ROW_TITLE),
            description: clip([isCancelled(c) && 'Cancelled', dayLabel(campDay(c), now), formatTime(c.startTime), text(c.city)].filter(Boolean).join(', '), ROW_DETAIL),
          })),
        },
        ...(summary ? [{ title: 'Results', rows: [{ ...SUMMARY, description: 'Camps completed, and what we need from you' }] }] : []),
        ...(help ? [{ title: 'Need help?', rows: [{ ...askCoordinator(), description: 'We will tell your coordinator to reply here' }] }] : []),
      ],
    },
  };
}

const PATIENT_FORMS_WITHHELD = 'Patient Forms have patients\' personal details, so I cannot send them here. Your Tylo coordinator can help.';
const kindNames = (kinds) => kinds.map((kind) => FILE_KINDS[kind].label).join(', ');

/** Someone with several programmes may be allowed files in only some of them. */
async function mayOpenFiles(person, camp) {
  if (person.fileFilters.length === person.filters.length) return true;
  const found = await Promise.all(person.fileFilters.map((filter) => CampOpsCamp.findOne({ ...filter, _id: camp._id }).select('_id')));
  return found.some(Boolean);
}

/** The photos and forms of one camp, or a list to choose from. Returns { reply, choices, files }. */
async function campFilesAnswer({ person, camp, kinds, menu, patientFormsAllowed, now }) {
  const title = `*${doctorOf(camp)}*, ${formatWeekdayDate(campDay(camp))}`;
  const buttons = { buttons: [MY_CAMPS, askCoordinator(camp)] };
  if (!await mayOpenFiles(person, camp)) {
    return { reply: 'Camp photos and forms are not switched on for your programme. Your Tylo coordinator can help.', choices: buttons };
  }
  if (isCancelled(camp)) return { reply: `${title}\n\nThis camp was cancelled, so it has no photos or forms.`, choices: buttons };

  const allowed = Object.keys(FILE_KINDS).filter((kind) => kind !== 'pf' || patientFormsAllowed);
  const withheld = kinds.includes('pf') && !patientFormsAllowed ? PATIENT_FORMS_WITHHELD : '';
  const wanted = allowed.filter((kind) => !kinds.length || kinds.includes(kind));
  if (!wanted.length) return { reply: withheld, choices: buttons };
  const files = campFiles(camp, wanted);
  const ready = wanted.filter((kind) => files.some((file) => file.kind === kind));
  const missing = wanted.filter((kind) => !ready.includes(kind));
  const notYet = missing.length ? `*Not received yet:* ${kindNames(missing)}` : '';

  if (menu && files.length) {
    const count = (kind) => files.filter((file) => file.kind === kind).length;
    const rows = ready.map((kind) => ({
      id: fileTap(camp, [kind]), title: FILE_KINDS[kind].label, description: count(kind) > 1 ? `${count(kind)} files` : '',
    }));
    if (ready.length > 1) rows.push({ id: fileTap(camp, ready), title: 'All of these', description: `${files.length} files` });
    return {
      reply: [title, '', `*Ready:* ${kindNames(ready)}`, notYet, withheld && `\n${withheld}`].filter((line, i) => line || i === 1).join('\n'),
      choices: { list: { label: 'Choose a file', sections: [{ title: 'Photos and forms', rows }] } },
    };
  }

  const usable = await Promise.all(files.slice(0, MAX_FILES).map((file) => whatsapp.canSendFile(file.key)));
  const sending = files.slice(0, MAX_FILES).filter((_, i) => usable[i]);
  const broken = usable.filter((ok) => !ok).length;
  const notes = [
    notYet,
    broken && `I could not open ${broken === 1 ? 'one file' : `${broken} files`}. Your Tylo coordinator can share ${broken === 1 ? 'it' : 'them'}.`,
    files.length > MAX_FILES && `This camp has ${files.length} files and I sent the first ${MAX_FILES}. Your Tylo coordinator can share the rest.`,
    withheld,
  ].filter(Boolean);
  return {
    reply: notes.length ? [title, '', ...notes].join('\n') : null,
    choices: buttons,
    files: sending.map((file) => ({
      key: file.key,
      name: file.name,
      text: [`*${file.label}*`, `${doctorOf(camp)}, ${formatWeekdayDate(campDay(camp))}`, text(camp.campId) && `Camp ID: ${text(camp.campId)}`].filter(Boolean).join('\n'),
    })),
  };
}

/** Results for a month next to the month before, and the requests waiting for the client's own details. */
async function summaryText(person, input, now) {
  const { current, previous } = insightPeriods(/\b(?:last|pichl[ae]|previous)\b/i.test(input) ? 'last month' : 'this month', now);
  const today = istTodayIso(now);
  const [camps, before, coming] = await Promise.all([
    ...[current, previous].map((range) => campsBetween(person.summaryFilters, range, CAMP_PERIOD_FIELDS)),
    campsBetween(person.summaryFilters, { from: today, to: addDays(today, LIST_DAYS.ahead) }, CAMP_LIST_FIELDS),
  ]);
  const { lines, figures, before: earlier } = insightLines({ camps, now }, { camps: before }, { audience: 'client' });
  const waiting = listAttention(coming, { now, audience: 'client', codes: ['details_needed'], liveFor: () => null });
  return [
    '*Your Camp Results*',
    rangeLabel(current),
    ...(earlier.due ? [`Compared with ${rangeLabel(previous)}`] : []),
    '',
    ...(figures.due || earlier.due ? lines.map((l) => l.replace(/^([^:]+:)/, '*$1*')) : ['No camps have taken place in this period yet.']),
    ...(waiting.length
      ? ['', '*We Need Details From You*', ...waiting.slice(0, 3).map(({ camp }) => `- ${dayLabel(campDay(camp), now)}, ${doctorOf(camp)}`), ...(waiting.length > 3 ? [`and ${waiting.length - 3} more`] : [])]
      : []),
  ].join('\n');
}

/** "summary", "this month", "last month ka total", "mahine ka report" */
const wantsSummary = (list) => list.some((w) => ['summary', 'monthly', 'total', 'mahina', 'mahine', 'results'].includes(w))
  || (list.includes('month') && list.some((w) => ['this', 'last', 'is', 'iss', 'pichle', 'previous'].includes(w)));

const HOW_TO_FIND = 'type a doctor\'s name, a camp ID or a date like 15-01';
const helloFrom = (name) => `Hello${name ? ` ${toProperTitleCase(name)}` : ''}, I am Zen, the Tylo assistant. How can I help you today?`;

/** What a client may ask for, as one list to tap. Only what is switched on for them. */
function clientMenu(person) {
  return {
    list: {
      label: 'Choose an option',
      sections: [{
        title: 'Options',
        rows: [
          { id: TAP.today, title: 'Today\'s camps' },
          { id: TAP.coming, title: 'Coming camps', description: `The next ${LIST_DAYS.ahead} days` },
          { id: TAP.find, title: 'Find a camp', description: 'By doctor, camp ID or date' },
          ...(person.fileFilters.length ? [{ id: TAP.photos, title: 'Photos and forms', description: 'Selfies and forms of a camp' }] : []),
          ...(person.summaryFilters.length ? [{ id: TAP.summary, title: 'Camp summary', description: 'This month, and what we need from you' }] : []),
          { id: TAP.person, title: 'Talk to my coordinator', description: 'We will tell your coordinator to reply here' },
        ],
      }],
    },
  };
}

const WORKER_CAMPS = { id: TAP.menu, title: 'My coming camps' };
const WORKER_MESSAGE = { id: TAP.message, title: 'Message coordinator' };
const isWorker = (contact) => contact.role === 'Health Care Worker';
const workerMenu = (contact) => ({ buttons: [WORKER_CAMPS, ...(isWorker(contact) ? [{ id: TAP.absent, title: 'I can\'t attend' }] : []), WORKER_MESSAGE] });

/** The menu of a Health Care Worker or field person. null when the message is for their coordinator. */
async function contactAnswer({ contact, choice, word, greeting, conversation, phoneE164, state, now }) {
  const at = now.toISOString();
  if (greeting) return { reply: word === 'menu' ? 'Please choose an option.' : helloFrom(contact.name), choices: workerMenu(contact), state: { at } };
  const coming = contact.camps.filter((c) => c.status === 'approved' && campDay(c) >= istTodayIso(now)).slice(0, LIST_SIZE);
  const campLine = (c) => `${dayLabel(campDay(c), now)}, ${formatTime(c.startTime)}, ${doctorOf(c)}${text(c.city) ? `, ${text(c.city)}` : ''}`;

  if (choice === TAP.menu || ['my camps', 'coming camps', 'my coming camps'].includes(word)) {
    return {
      reply: coming.length ? ['*Your Coming Camps*', ...coming.map((c) => `- ${campLine(c)}`)].join('\n') : 'You have no coming camps.',
      choices: { buttons: workerMenu(contact).buttons.slice(1) },
      state: { ...state, at },
    };
  }
  // A new request, so the next message is acknowledged again.
  if (choice === TAP.message) return { reply: 'Please type your message here, and I will pass it to your coordinator.', state: { at } };
  if (choice === TAP.absent && isWorker(contact)) {
    if (!coming.length) return { reply: 'You have no coming camps. To tell your coordinator something, please type it here.', choices: { buttons: [WORKER_MESSAGE] }, state: { at } };
    return {
      reply: 'Which camp can you not attend? Tap *Choose a camp*, and I will tell your coordinator.',
      choices: listChoices(coming, now, { idFor: (c) => `${TAP.absent}:${c._id}`, help: false }),
      state: { ...state, at },
    };
  }
  if (choice.startsWith(`${TAP.absent}:`) && isWorker(contact)) {
    const camp = coming.find((c) => `${TAP.absent}:${c._id}` === choice);
    if (!camp) return { reply: 'That camp is no longer in your list.', choices: workerMenu(contact), state: { ...state, at } };
    await alertTeam({ conversationId: conversation._id, name: contact.name, role: contact.role, phone: `+${phoneE164}`, message: 'I can\'t attend this camp', camp, now });
    return {
      reply: `Thank you for telling us. I have told your Tylo coordinator that you can't attend this camp:\n\n${campLine(camp)}\n\nIt stays in your name until they confirm the change. If it is urgent, please call your coordinator.`,
      state: { at, handedOffAt: at },
    };
  }
  return null;
}

// ── what they asked ─────────────────────────────────────────────────────────

/** Dates the text names, as ISO days. "kal" is both yesterday and tomorrow. */
function askedDates(rawInput, now) {
  const input = String(rawInput || '').toLowerCase();
  const list = new Set(wordsOf(input));
  const has = (...names) => names.some((w) => list.has(w));
  const today = istTodayIso(now);
  if (has('today', 'aaj', 'आज')) return [today];
  if (has('tomorrow')) return [addDays(today, 1)];
  if (has('yesterday')) return [addDays(today, -1)];
  const either = (days) => (AHEAD.test(input) ? [addDays(today, days)] : BEHIND.test(input) ? [addDays(today, -days)] : [addDays(today, -days), addDays(today, days)]);
  if (has('kal', 'कल')) return either(1);
  if (has('parso', 'parson', 'परसों')) return either(2);
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const past = has('last', 'pichle', 'pichla', 'previous');
  if (has('week', 'hafte', 'hafta')) {
    const monday = addDays(today, -((weekday + 6) % 7) + (past ? -7 : has('next', 'agle', 'agla') ? 7 : 0));
    return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  }
  const named = WEEKDAYS.findIndex((names) => has(...names));
  if (named >= 0) return [addDays(today, past ? -((weekday - named + 7) % 7 || 7) : (named - weekday + 7) % 7)];

  const month = `(${MONTHS.join('|')})[a-z]*`;
  let m = /(?:^|\s)(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{4}|\d{2}))?(?=[\s,?!.]|$)/.exec(input);
  let [day, mon, year] = m ? [m[1], m[2], m[3]] : [];
  if (!m) {
    m = new RegExp(`(?:^|\\s)(\\d{1,2})(?:st|nd|rd|th)?[\\s-]*${month}(?:[\\s,-]+(\\d{4}))?`).exec(input);
    if (m) [day, mon, year] = [m[1], MONTHS.indexOf(m[2]) + 1, m[3]];
    else {
      m = new RegExp(`(?:^|\\s)${month}[\\s-]+(\\d{1,2})(?!\\d)`).exec(input);
      if (m) [day, mon] = [m[2], MONTHS.indexOf(m[1]) + 1];
    }
  }
  if (!m || !Number(day) || Number(day) > 31 || !Number(mon) || Number(mon) > 12) return [];
  const monthDay = `${String(mon).padStart(2, '0')}-${day.padStart(2, '0')}`;
  if (year) return [`${year.length === 2 ? `20${year}` : year}-${monthDay}`];
  // No year given: the nearest such date, so 15-01 asked in December means next month.
  const thisYear = Number(today.slice(0, 4));
  const distance = (y) => Math.abs(Date.parse(`${y}-${monthDay}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) || 0;
  return [`${[thisYear, thisYear - 1, thisYear + 1].sort((a, b) => distance(a) - distance(b))[0]}-${monthDay}`];
}

/** Camps matching a camp ID, a date, a city and/or a doctor's name; null when the text names none of these. */
export function searchCamps(camps, rawInput, now) {
  const input = wordsOf(rawInput);
  const compact = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const dates = askedDates(rawInput, now);
  const ids = input.filter((w) => /\d/.test(w)).map(compact);
  const whole = compact(rawInput);
  const byId = camps.filter((c) => {
    const id = compact(c.campId);
    if (id.length <= 3) return false;
    return ids.includes(id) || whole === id || (!dates.length && ids.some((w) => /^\d{4,}$/.test(w) && id.endsWith(w)));
  });
  if (byId.length) return byId;

  const saysDoctor = input.includes('dr') || input.includes('doctor');
  const asked = new Set(input.filter((w) => w.length >= (saysDoctor ? 2 : 3)));
  const score = (c) => wordsOf(formatDoctorName(c.doctorName)).filter((w) => asked.has(w)).length;
  // A city they have camps in, unless a doctor is called that
  const cityOf = (c) => wordsOf(c.city).filter((w) => w.length >= 4 && input.includes(w));
  const isDoctor = new Set(camps.flatMap((c) => wordsOf(formatDoctorName(c.doctorName))));
  const cities = new Set(camps.flatMap(cityOf).filter((w) => !isDoctor.has(w)));
  const pool = camps.filter((c) => (!dates.length || dates.includes(campDay(c))) && (!cities.size || cityOf(c).some((w) => cities.has(w))));
  const best = Math.max(0, ...pool.map(score));
  if (best) return pool.filter((c) => score(c) === best);
  if (dates.length || cities.size) return saysDoctor ? [] : pool;
  return saysDoctor ? [] : null;
}

// ── the conversation ────────────────────────────────────────────────────────

/** Someone from Tylo wrote after Zen's last reply, so this message is for them. */
async function teamIsWriting(conversation, state, now) {
  const since = new Date(Math.max(now.getTime() - HUMAN_MS, Date.parse(state.at) || 0)).toISOString();
  return Boolean(await whatsapp.countOutbound({ conversationId: conversation._id, byTeam: true, since }));
}

/** Works out the answer: { reply, files, state, passOn }, passOn meaning the team is alerted as well. With neither a reply nor files Zen stays silent, and the team is alerted instead. */
async function respond({ input, choice, pressed, phoneE164, person, contact, conversation, camp: quoted, patientFormsAllowed, now }) {
  const word = plain(input);
  const list = wordsOf(input);
  const greeting = isGreeting(input);
  const wantsPerson = list.some((w) => HUMAN_WORDS.has(w)) || NEW_TIME.test(word);
  const state = conversation.zen || {};
  const active = state.at && now.getTime() - Date.parse(state.at) < SESSION_MS ? state : {};
  const waiting = state.handedOffAt && now.getTime() - Date.parse(state.handedOffAt) < HUMAN_MS;
  const tappedCamp = choice.startsWith(TAP.camp) ? choice.slice(TAP.camp.length) : '';
  if (!tappedCamp && (!word || isOnly(list, ACKS))) return { reply: null };
  const at = now.toISOString();

  if (!phoneE164) {
    // Zen knows people only by their registered number, and this person's WhatsApp hides it.
    if (!greeting && !wantsPerson && !list.some((w) => FOLLOW_UPS.has(w))) return { reply: null };
    return {
      reply: 'Hello, I am Zen, the Tylo assistant. WhatsApp is not showing me your mobile number. Tap the button below to share it, and I will find your camps.',
      askNumber: true,
    };
  }
  if (!person) {
    const answer = contact && await contactAnswer({ contact, choice, word, greeting, conversation, phoneE164, state, now });
    if (answer) return answer;
    // Someone we do not know is never told whether their number is registered.
    if (greeting) return { reply: `${helloFrom('')} Please type your name, company and question.`, state: { at } };
    // Told once that the message was passed on; the team is alerted about every message.
    // Someone who pressed a button is always answered, or it looks broken.
    if (!pressed && (waiting || await teamIsWriting(conversation, state, now))) return { reply: null };
    if (!contact) {
      return {
        reply: 'Thank you. I have passed your message to the Tylo team, who will reply here during working hours.', state: { at, handedOffAt: at }, passOn: true,
      };
    }
    await alertTeam({
      conversationId: conversation._id, name: contact.name, role: contact.role, phone: `+${phoneE164}`, message: input, camp: quoted || contact.camps[0], now,
    });
    return {
      reply: 'Thank you. I have passed your message to your Tylo coordinator, who will reply here during working hours. If it is urgent, please call your coordinator.',
      state: { ...active, at, handedOffAt: at },
    };
  }
  const pressedPerson = word === '0' || (pressed && wantsPerson);
  const tappedSummary = choice === TAP.summary;
  const [tappedKinds, tappedFilesOf] = choice.startsWith(TAP.files) ? choice.slice(TAP.files.length).split(':') : [];
  if (!greeting && !tappedCamp && !pressedPerson && !tappedFilesOf && !MENU_TAPS.has(choice)) {
    if (waiting) return { reply: null };
    if (await teamIsWriting(conversation, state, now)) return { reply: null };
  }

  if (greeting) return { reply: word === 'menu' ? 'Please choose an option.' : helloFrom(person.name), choices: clientMenu(person), state: { at } };
  if (choice === TAP.find) return { reply: `Please ${HOW_TO_FIND}.`, state: { ...active, at } };

  const all = await campsFor(person, SEARCH_DAYS, now);
  const byId = new Map(all.map((camp) => [String(camp._id), camp]));
  const { want, ...kept } = active; // want: the files asked for before the camp was chosen
  const hasFiles = (camp, kinds = []) => person.fileFilters.length > 0 && !isCancelled(camp)
    && campFiles(camp, kinds.length ? kinds : undefined).some((file) => file.kind !== 'pf' || patientFormsAllowed);
  const showCamp = (camp) => ({
    reply: !pressed && asksIfSelfieCame(word) ? selfieAnswerText(camp, now) : campDetailsText(camp),
    choices: { buttons: [...(hasFiles(camp) ? [{ id: fileTap(camp), title: 'Photos and forms' }] : []), MY_CAMPS, askCoordinator(camp)] },
    state: { ...kept, campId: String(camp._id), at },
  });
  const showList = (heading, camps) => ({
    reply: listText(heading, camps, now), choices: listChoices(camps, now, { summary: person.summaryFilters?.length > 0 }), state: { list: camps.slice(0, LIST_SIZE).map((c) => String(c._id)), at },
  });
  const showFiles = async (camp, { kinds, menu }) => ({
    ...await campFilesAnswer({ person, camp, kinds, menu, patientFormsAllowed, now }), state: { ...kept, campId: String(camp._id), at },
  });
  const showDays = (heading, none, from, to) => {
    const today = istTodayIso(now);
    const found = all.filter((c) => campDay(c) >= addDays(today, from) && campDay(c) <= addDays(today, to));
    return found.length ? showList([heading], found) : { reply: `${none}\n\nTo find another camp, ${HOW_TO_FIND}.`, choices: BOTH, state: { at } };
  };
  const gone = { reply: 'That camp is no longer in your list.', choices: BOTH, state: { ...active, at } };

  if (tappedCamp) return byId.has(tappedCamp) ? showCamp(byId.get(tappedCamp)) : gone;
  if (tappedFilesOf) {
    const kinds = tappedKinds.split('-').filter((kind) => Object.hasOwn(FILE_KINDS, kind));
    return byId.has(tappedFilesOf) ? showFiles(byId.get(tappedFilesOf), { kinds, menu: !kinds.length }) : gone;
  }

  if (choice === TAP.today) return showDays('*Today\'s Camps*', 'You have no camps today.', 0, 0);
  if (choice === TAP.coming) return showDays('*Coming Camps*', `You have no camps in the next ${LIST_DAYS.ahead} days.`, 1, LIST_DAYS.ahead);

  // AI costs credits, so it reads only what these free rules cannot.
  const known = wantsPerson || (/^\d{1,2}$/.test(word) || searchCamps(all, input, now) !== null || askedFiles(word) || wantsSummary(list) || list.some((w) => FOLLOW_UPS.has(w) || CAMP_WORDS.has(w)));
  const read = pressed || choice || known || !isReaderOn() ? null : await readMessage({ input, who: phoneE164, camps: all, now });

  if (person.summaryFilters?.length && (tappedSummary || (read ? read.wants === 'summary' : !wantsPerson && wantsSummary(list)))) {
    return { reply: await summaryText(person, input, now), choices: BOTH, state: { ...active, at } };
  }

  if (wantsPerson || read?.wants === 'coordinator') {
    const about = choice.startsWith(`${TAP.person}:`) ? byId.get(choice.slice(TAP.person.length + 1)) : null;
    const named = pressed ? null : searchCamps(all, input, now);
    const camp = about || (named?.length === 1 ? named[0] : (quoted && byId.get(String(quoted._id))) || byId.get(active.campId));
    // Asked again about the same thing. A different camp is a new request.
    if (waiting && (!camp || String(camp._id) === state.askedCampId)) {
      return { reply: 'Your coordinator already has your request and will reply here during working hours.', choices: ONLY_MY_CAMPS, state };
    }
    const told = await alertTeam({
      conversationId: conversation._id, name: person.name, role: 'client', phone: `+${phoneE164}`, message: word === '0' || pressed ? '' : input, camp, clientIds: person.clientIds, now,
    });
    return {
      reply: told
        ? 'I have told your Tylo coordinator. They will reply here during working hours. You can type your question now, and they will see it.'
        : 'Your message is with the Tylo team, who will reply here during working hours. You can type your question now.',
      choices: ONLY_MY_CAMPS,
      state: { ...active, at, handedOffAt: at, askedCampId: camp ? String(camp._id) : '' },
    };
  }

  if (/^\d{1,2}$/.test(word) && active.list) {
    const camp = byId.get(active.list[Number(word) - 1]);
    if (camp) return want ? showFiles(camp, want) : showCamp(camp);
    return { reply: `Please reply with a number from 1 to ${active.list.length}.`, choices: BOTH, state: { ...active, at } };
  }

  // From the menu, always ask which camp.
  const fromMenu = choice === TAP.photos;
  const asked = fromMenu ? { kinds: [], menu: true, rest: '' }
    : read ? read.wants === 'files' && { kinds: [], menu: true, rest: '' } : askedFiles(word);
  if (asked) {
    const found = searchCamps(all, asked.rest, now);
    if (found && !found.length) return { reply: `I could not find that camp. Please check the doctor's name, camp ID or date.`, choices: BOTH, state: { ...active, at } };
    const today = all.filter((c) => campDay(c) === istTodayIso(now));
    const about = found ? found.length === 1 && found[0]
      : !fromMenu && ((quoted && byId.get(String(quoted._id))) || byId.get(active.campId) || (today.length === 1 && today[0]));
    if (about) return showFiles(about, asked);
    const { kinds, menu } = asked;
    if (kinds.join() === 'pf' && !patientFormsAllowed) return { reply: PATIENT_FORMS_WITHHELD, choices: BOTH, state: { ...active, at } };
    const past = (found || all).filter((c) => hasFiles(c, kinds)).reverse(); // newest first
    if (!past.length) return { reply: `I found no camp with ${kinds.length ? `a ${kindNames(kinds).replace(/, (?=[^,]*$)/, ' or ')}` : 'photos or forms'} yet.`, choices: BOTH, state: { ...active, at } };
    return {
      reply: listText(['*Which Camp?*'], past, now, 'to get its photos and forms'),
      choices: listChoices(past, now, { idFor: (c) => fileTap(c, menu ? ['menu'] : kinds) }),
      state: { list: past.slice(0, LIST_SIZE).map((c) => String(c._id)), want: { kinds, menu }, at },
    };
  }

  const myCamps = choice === TAP.menu;
  if (!myCamps) {
    const found = searchCamps(all, input, now);
    if (found?.length === 1) return showCamp(found[0]);
    if (found?.length) return showList(['*Camps Found*'], found);
    if (found) return { reply: `I could not find that camp. Please check the doctor's name, camp ID or date.`, choices: BOTH, state: { ...active, at } };
    // "Has the selfie come?" means the camp just viewed, or else today's only camp.
    if (read?.wants === 'camps' || list.some((w) => FOLLOW_UPS.has(w))) {
      const todays = all.filter((c) => campDay(c) === istTodayIso(now));
      const camp = (quoted && read && byId.get(String(quoted._id))) || byId.get(active.campId) || (todays.length === 1 && todays[0]);
      if (camp) return showCamp(camp);
    } else if (!list.some((w) => CAMP_WORDS.has(w))) {
      return { reply: `Sorry, I did not understand that. Please choose an option, or ${HOW_TO_FIND}.`, choices: clientMenu(person), state: { ...active, at } };
    }
  }

  const today = istTodayIso(now);
  const near = all.filter((c) => campDay(c) >= addDays(today, -LIST_DAYS.back) && campDay(c) <= addDays(today, LIST_DAYS.ahead));
  // Today and later first, so yesterday never pushes today's camps off the list.
  const ordered = [...near.filter((c) => campDay(c) >= today), ...near.filter((c) => campDay(c) < today)];
  if (ordered.length) return showList(['*Your Camps*'], ordered);
  return {
    reply: `You have no camps from yesterday to the next ${LIST_DAYS.ahead} days.\n\nTo find another camp, ${HOW_TO_FIND}.`,
    choices: ONLY_COORDINATOR,
    state: { at },
  };
}

/** Called for each new inbound message on the WhatsApp Centre number: Zen answers it, or the team is alerted. */
export async function handleWhatsAppReply({ sendingOn, contextWamid, senderName, ...message }, { now = new Date(), ...options } = {}) {
  const { type, input, phoneE164, conversation } = message;
  const list = wordsOf(input);
  if (type === 'reaction' || (WRITTEN.has(type) && (!list.length || isOnly(list, THANKS)))) return 'no_answer_needed';
  const camp = await quotedCamp(contextWamid);
  const person = await findClientPerson(phoneE164);
  const contact = person ? null : await findCampContact(phoneE164, now);
  const knownAs = person
    ? { name: toProperTitleCase(person.name), role: ['Client', person.clientNames.slice(0, 3).join(', ')].filter(Boolean).join(', ') }
    : contact && { name: contact.name, role: contact.role.replace(/^./, (c) => c.toUpperCase()) };
  if (knownAs && (knownAs.name !== conversation.knownAs?.name || knownAs.role !== conversation.knownAs?.role)) await whatsapp.saveKnownAs(conversation._id, knownAs);
  let outcome = 'ignored';
  try {
    if (sendingOn) outcome = await answerOnWhatsApp({ ...message, camp, person, contact }, { now, ...options });
  } catch (err) {
    console.error('[zen-whatsapp] no reply sent:', err?.code || err?.message);
  }
  if (outcome === 'replied') return outcome;

  const { campId, at } = conversation.zen || {};
  const viewed = person && now.getTime() - Date.parse(at) < HUMAN_MS ? await findCamp(campId) : null;
  await alertTeam({
    conversationId: conversation._id,
    name: person?.name || contact?.name || senderName,
    role: person ? 'client' : contact?.role || 'not in our lists',
    phone: person || contact ? `+${phoneE164}` : '',
    message: input,
    camp: camp || viewed || contact?.camps[0],
    clientIds: person?.clientIds,
    now,
  });
  return 'team_alerted';
}

async function answerOnWhatsApp({ wamid, at, type, input, choice = '', phoneE164, person, contact, waContactId, conversation, camp, patientFormsAllowed = false }, { now = new Date(), enabled = env.zenWhatsAppEnabled } = {}) {
  if (!enabled || !WRITTEN.has(type) || now.getTime() - Date.parse(at) > LATE_MS) return 'ignored';
  const recent = await whatsapp.countOutbound({
    conversationId: conversation._id, sourceModule: SOURCE_MODULE, since: new Date(now.getTime() - 60 * MINUTE).toISOString(),
  });
  if (recent >= MAX_REPLIES_PER_HOUR) return 'limited';
  const { reply, files = [], state, choices, askNumber = false, passOn = false } = await respond({
    input, choice, pressed: type !== 'text', phoneE164, person, contact, conversation, camp, patientFormsAllowed, now,
  });
  if (!reply && !files.length) return 'silent';
  const send = (key, message) => whatsapp.sendMessage({
    actor: { type: 'system' },
    idempotencyKey: `${key}:${wamid}`,
    to: { waContactId },
    purpose: 'service',
    sourceModule: SOURCE_MODULE,
    sourceRef: conversation._id,
    ...message,
  });
  for (const [i, { key, name, text: caption }] of files.entries()) await send(`file${i}`, { type: 'file', file: { key, name }, text: caption });
  if (reply) await send('reply', { type: 'text', text: reply, askNumber, choices });
  if (state) await whatsapp.saveAssistantState(conversation._id, state);
  return passOn ? 'replied_and_passed_on' : 'replied';
}
