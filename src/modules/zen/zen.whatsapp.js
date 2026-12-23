/**
 * Zen on WhatsApp: a client's field person sends "Hi" and checks their camps (status, healthcare
 * worker, GPS selfie) without calling the coordinator. Off unless ZEN_WHATSAPP_ENABLED=true.
 *
 * Who may ask: numbers in the Client One User Base or the Client Master SPOC list. They see exactly
 * the camps their Client One login shows. Fixed replies only, no AI; anything else goes to a person.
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
import { alertTeam, findCamp, findCampContact, quotedCamp } from '../campOps/campWhatsAppReplies.js';
import { isCampExecutedForPayout, isExecutionClosedOut } from '../campOps/campOps.lifecycle.js';
import { CampOpsCamp, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { istTodayIso } from '../campOps/istTime.js';

const SOURCE_MODULE = 'zen';
const MINUTE = 60_000;
/** A list or camp the person is choosing from is forgotten after this. */
const SESSION_MS = 30 * MINUTE;
/** After a person from Tylo writes, or is asked for, Zen answers only "Hi" and "Menu". */
const HUMAN_MS = 120 * MINUTE;
/** Messages delivered late by Meta are left for the team instead of being answered out of turn. */
const LATE_MS = 30 * MINUTE;
const MAX_REPLIES_PER_HOUR = 40;
/** Typed, or a button they pressed. */
const WRITTEN = new Set(['text', 'button', 'interactive']);
const LIST_SIZE = 8;
const LIST_DAYS = { back: 1, ahead: 7 };
const SEARCH_DAYS = { back: 45, ahead: 90 };
const MAX_CAMPS = 1000;

const words = (list) => new Set(list.split(' '));
/** Ignored around a greeting or a thank-you: "Hello sir", "ok thanks Zen". */
const FILLER = words('sir madam maam mam team zen tylo ji all dear there bhai good morning afternoon evening सर जी');
const GREETINGS = words('hi hii hiii hello helo hey namaste namaskar menu start help नमस्ते नमस्कार हाय हेलो');
const ACKS = words('ok okay k thanks thank you thankyou thx noted yes no done sure haan nahi theek thik hai dhanyavaad shukriya great welcome ठीक है धन्यवाद');
/** Needs no answer from anyone. "yes" and "no" are not here: they may answer a question from the team. */
const THANKS = words('ok okay k thanks thank you thankyou thx noted done sure theek thik hai dhanyavaad shukriya great welcome ठीक है धन्यवाद');
/** Zen changes nothing, so these go to the coordinator. "cancelled" is not here: it asks for a status. */
const HUMAN_WORDS = words('0 coordinator human agent call callback cancel reschedule postpone prepone change changes shift complaint complain problem issue urgent badal badalna badlo कॉल कैंसल शिकायत');
/** Short questions about the camp just viewed. */
const FOLLOW_UPS = words('selfie gps photo hcw worker nurse technician status reached reach name naam time started start patients patient kaun kahan aaya aayi aaye pahucha pahuncha pahunch who where cancelled confirmed सेल्फी कौन कहाँ नाम');

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

const SELECT = [
  'campId', 'clientId', 'clientName', 'campaignName', 'doctorName', 'campAddress', 'hospitalName', 'clinicName', 'city', 'campDate',
  'startTime', 'status', 'requestReviewStatus', 'executionStatus', 'hcwName', 'hcwContact', 'hcwGapOverridePendingApproval',
  'inTime', 'outTime', 'selfieReceipts', 'executionDocuments', 'inTimeSelfieUrl', 'actualPatients', 'executorFormStatus',
].join(' ');

const text = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const plain = (value) => text(value).toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s/-]/gu, ' ').replace(/\s+/g, ' ').trim();
const campDay = (camp) => String(camp.campDate || '').slice(0, 10);
const wordsOf = (value) => plain(value).split(' ').filter(Boolean);
/** Every word is a greeting or thanks, give or take filler, with at least one that is not filler. */
const isOnly = (list, set) => list.every((w) => set.has(w) || FILLER.has(w)) && list.some((w) => set.has(w));
const isGreeting = (list) => isOnly(list, GREETINGS) || (list.length > 0 && list.every((w) => FILLER.has(w)) && list.some((w) => ['good', 'zen'].includes(w)));
const last10 = (value) => String(value || '').replace(/\D/g, '').slice(-10);

function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ── who is asking ───────────────────────────────────────────────────────────

const isLive = (access) => access.isActive !== false && !access.revokedAt
  && !(access.expiresAt && Date.parse(access.expiresAt) <= Date.now());

/** @returns {Promise<{ name: string, filters: object[], clientIds: string[] } | null>} null = not on either list */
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
  const clientIds = new Set();
  const allow = (scope, member) => {
    filters.push(applyMemberCampVisibility(buildCampScopeFilter(scope), member));
    clientIds.add(String(scope.clientId));
  };

  for (const member of mine) {
    const access = accessFor(member.clientMasterId).find(isLive);
    if (access && resolveEffectiveFeatures(access, member).campTracker !== false) allow(access, member);
  }
  for (const master of spocOf) {
    const rows = accessFor(master._id);
    const access = rows.find(isLive);
    // A SPOC needs no Client One login, but one that was switched off stays off.
    if (rows.length && !access) continue;
    if (access && resolveEffectiveFeatures(access).campTracker === false) continue;
    if (master.clientId) allow(access || programmeKeysFromMaster(master), null);
  }
  if (!filters.length) return null;
  return { name: text(mine[0]?.fullName || spocOf[0]?.spocName), filters, clientIds: [...clientIds] };
}

async function campsFor(person, { back, ahead }, now) {
  const today = istTodayIso(now);
  const found = new Map();
  for (const filter of person.filters) {
    const rows = await CampOpsCamp.find({
      ...filter, campDate: { $gte: addDays(today, -back), $lt: addDays(today, ahead + 1) },
    }).select(SELECT).sort({ campDate: 1, startTime: 1 }).limit(MAX_CAMPS).maxTime(8000);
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
    if (text(camp.inTime) || selfieTime(camp)) return 'Healthcare worker has reached';
    return hasWorker(camp) ? 'Confirmed, healthcare worker assigned' : 'Approved, healthcare worker being arranged';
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

const FOOTER = 'Reply MENU for your camps, or 0 to reach your coordinator.';

export function campDetailsText(camp) {
  const lines = [
    `*${doctorOf(camp)}*`,
    `${formatWeekdayDate(campDay(camp))}, ${formatTime(camp.startTime)}`,
    text(camp.campId) ? `Camp ID: ${text(camp.campId)}` : false,
    `Address: ${text(camp.campAddress || camp.hospitalName || camp.clinicName || camp.city) || 'Not entered'}`,
    '',
    `Status: *${campStatusText(camp)}*`,
  ];
  if (!isCancelled(camp)) {
    lines.push(`Healthcare worker: ${hasWorker(camp) ? [toProperTitleCase(text(camp.hcwName)), text(camp.hcwContact)].filter(Boolean).join(', ') : 'Not assigned yet'}`);
    const selfie = selfieTime(camp);
    if (selfie) lines.push(`GPS selfie: Received${selfie === 'yes' ? '' : ` at ${formatTime(selfie)}`}`);
    else if (hasWorker(camp)) lines.push('GPS selfie: Not received yet');
    if (text(camp.inTime)) lines.push(`In time: ${formatTime(camp.inTime)}`);
    if (text(camp.outTime)) lines.push(`Out time: ${formatTime(camp.outTime)}`);
    if (Number(camp.actualPatients) > 0) lines.push(`Patients screened: ${Number(camp.actualPatients)}`);
  }
  return [...lines.filter((line) => line !== false), '', FOOTER].join('\n');
}

function listText(heading, camps, now) {
  const shown = camps.slice(0, LIST_SIZE);
  return [
    heading,
    ...shown.map((c, i) => `${i + 1}. ${dayLabel(campDay(c), now)}, ${formatTime(c.startTime)}, ${doctorOf(c)}${text(c.city) ? `, ${text(c.city)}` : ''}${isCancelled(c) ? ' (cancelled)' : ''}`),
    ...(camps.length > shown.length ? [`and ${camps.length - shown.length} more`] : []),
    '',
    'Reply with a number to see the status, healthcare worker and GPS selfie.',
    'Or type a doctor\'s name, a camp ID or a date like 15-01.',
    'Reply 0 to reach your coordinator.',
  ].join('\n');
}

/** A healthcare worker or field person who says hello sees their own coming camps, nothing else. */
function workerGreeting({ name, camps }, now) {
  const coming = camps.filter((c) => c.status === 'approved' && campDay(c) >= istTodayIso(now)).slice(0, LIST_SIZE);
  return [
    `Hello${name ? ` ${name}` : ''}, I am Zen, the Tylo assistant.`,
    ...(coming.length ? ['Your coming camps:', ...coming.map((c) => `- ${dayLabel(campDay(c), now)}, ${formatTime(c.startTime)}, ${doctorOf(c)}${text(c.city) ? `, ${text(c.city)}` : ''}`)] : []),
    '',
    'Type your message here, for example if you cannot attend, and I will pass it to your coordinator.',
  ].join('\n');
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
  if (has('kal', 'कल')) return [addDays(today, -1), addDays(today, 1)];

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

/** Camps matching a camp ID, a date and/or a doctor's name; null when the text names none of these. */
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
  const pool = dates.length ? camps.filter((c) => dates.includes(campDay(c))) : camps;
  const best = Math.max(0, ...pool.map(score));
  if (best) return pool.filter((c) => score(c) === best);
  if (dates.length) return saysDoctor ? [] : pool;
  return saysDoctor ? [] : null;
}

// ── the conversation ────────────────────────────────────────────────────────

/** Someone from Tylo wrote after Zen's last reply, so this message is for them. */
async function teamIsWriting(conversation, state, now) {
  const since = new Date(Math.max(now.getTime() - HUMAN_MS, Date.parse(state.at) || 0)).toISOString();
  return Boolean(await whatsapp.countOutbound({ conversationId: conversation._id, byTeam: true, since }));
}

/** Works out the reply. Returns { reply, state }; reply null means stay silent, and the team is alerted instead. */
async function respond({ input, phoneE164, conversation, camp: quoted, now }) {
  const word = plain(input);
  const list = wordsOf(input);
  const greeting = isGreeting(list);
  const wantsPerson = list.some((w) => HUMAN_WORDS.has(w));
  const state = conversation.zen || {};
  const active = state.at && now.getTime() - Date.parse(state.at) < SESSION_MS ? state : {};
  const waiting = state.handedOffAt && now.getTime() - Date.parse(state.handedOffAt) < HUMAN_MS;
  if (!word || isOnly(list, ACKS)) return { reply: null };
  const at = now.toISOString();

  if (!phoneE164) {
    // Zen knows people only by their registered number, and this person's WhatsApp hides it.
    if (!greeting && !wantsPerson && !list.some((w) => FOLLOW_UPS.has(w))) return { reply: null };
    return {
      reply: 'Hello, I am Zen, the Tylo assistant. WhatsApp is not showing me your mobile number. Tap the button below to share it, and I will find your camps.',
      askNumber: true,
    };
  }
  const person = await findClientPerson(phoneE164);
  if (!person) {
    const contact = await findCampContact(phoneE164, now);
    if (greeting) {
      return {
        reply: contact
          ? workerGreeting(contact, now)
          : 'Hello, I am Zen, the Tylo assistant. This mobile number is not registered for a Tylo programme, so I cannot share camp details. Please type your name and your question, and the Tylo team will reply here during working hours.',
      };
    }
    // Told once that the message was passed on; the team is alerted about every message.
    if (!contact || waiting || await teamIsWriting(conversation, state, now)) return { reply: null };
    await alertTeam({
      conversationId: conversation._id, name: contact.name, role: contact.role, phone: `+${phoneE164}`, message: input, camp: quoted || contact.camps[0], now,
    });
    return {
      reply: 'Thank you. I have passed your message to your Tylo coordinator, who will reply here during working hours. If it is urgent, please call your coordinator.',
      state: { ...active, at, handedOffAt: at },
    };
  }
  if (!greeting && word !== '0') {
    if (waiting) return { reply: null };
    if (await teamIsWriting(conversation, state, now)) return { reply: null };
  }

  const all = await campsFor(person, SEARCH_DAYS, now);
  const byId = new Map(all.map((camp) => [String(camp._id), camp]));
  const showCamp = (camp) => ({ reply: campDetailsText(camp), state: { ...active, campId: String(camp._id), at } });
  const showList = (heading, camps) => ({
    reply: listText(heading, camps, now), state: { list: camps.slice(0, LIST_SIZE).map((c) => String(c._id)), at },
  });

  if (wantsPerson) {
    if (waiting) return { reply: 'Your coordinator already has your request. Reply MENU to check your camps meanwhile.', state };
    const named = searchCamps(all, input, now);
    const camp = named?.length === 1 ? named[0] : (quoted && byId.get(String(quoted._id))) || byId.get(active.campId);
    const told = await alertTeam({
      conversationId: conversation._id, name: person.name, role: 'client', phone: `+${phoneE164}`, message: word === '0' ? '' : input, camp, clientIds: person.clientIds, now,
    });
    return {
      reply: told
        ? 'I have told your Tylo coordinator. They will reply here during working hours. You can type your question now, and they will see it.'
        : 'Your message is with the Tylo team, who will reply here during working hours. You can type your question now.',
      state: { ...active, at, handedOffAt: at },
    };
  }

  if (/^\d{1,2}$/.test(word) && active.list) {
    const camp = byId.get(active.list[Number(word) - 1]);
    if (camp) return showCamp(camp);
    return { reply: `Please reply with a number from 1 to ${active.list.length}.\n${FOOTER}`, state: { ...active, at } };
  }

  if (!greeting) {
    const found = searchCamps(all, input, now);
    if (found?.length === 1) return showCamp(found[0]);
    if (found?.length) return showList('I found these camps:', found);
    if (found) return { reply: `I could not find that camp. Please check the doctor's name, camp ID or date.\n${FOOTER}`, state: { ...active, at } };
    // "Has the selfie come?" means the camp just viewed, or else today's only camp.
    if (list.some((w) => FOLLOW_UPS.has(w))) {
      const todays = all.filter((c) => campDay(c) === istTodayIso(now));
      const camp = byId.get(active.campId) || (todays.length === 1 && todays[0]);
      if (camp) return showCamp(camp);
    }
  }

  const today = istTodayIso(now);
  const near = all.filter((c) => campDay(c) >= addDays(today, -LIST_DAYS.back) && campDay(c) <= addDays(today, LIST_DAYS.ahead));
  // Today and later first, so yesterday never pushes today's camps off the list.
  const ordered = [...near.filter((c) => campDay(c) >= today), ...near.filter((c) => campDay(c) < today)];
  const hello = greeting ? `Hello${person.name ? ` ${toProperTitleCase(person.name)}` : ''}, I am Zen, the Tylo assistant.\n` : '';
  if (ordered.length) return showList(`${hello}Your camps:`, ordered);
  return {
    reply: `${hello}You have no camps from yesterday to the next ${LIST_DAYS.ahead} days.\nType a doctor's name, a camp ID or a date like 15-01 to find another camp, or reply 0 to reach your coordinator.`,
    state: { at },
  };
}

/** Called for each new inbound message on the WhatsApp Centre number: Zen answers it, or the team is alerted. */
export async function handleWhatsAppReply({ sendingOn, contextWamid, senderName, ...message }, { now = new Date(), ...options } = {}) {
  const { type, input, phoneE164, conversation } = message;
  const list = wordsOf(input);
  if (type === 'reaction' || (WRITTEN.has(type) && (!list.length || isOnly(list, THANKS)))) return 'no_answer_needed';
  const camp = await quotedCamp(contextWamid);
  let outcome = 'ignored';
  try {
    if (sendingOn) outcome = await answerOnWhatsApp({ ...message, camp }, { now, ...options });
  } catch (err) {
    console.error('[zen-whatsapp] no reply sent:', err?.code || err?.message);
  }
  if (outcome === 'replied') return outcome;

  const person = await findClientPerson(phoneE164);
  const contact = person ? null : await findCampContact(phoneE164, now);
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

async function answerOnWhatsApp({ wamid, at, type, input, phoneE164, waContactId, conversation, camp }, { now = new Date(), enabled = env.zenWhatsAppEnabled } = {}) {
  if (!enabled || !WRITTEN.has(type) || now.getTime() - Date.parse(at) > LATE_MS) return 'ignored';
  const recent = await whatsapp.countOutbound({
    conversationId: conversation._id, sourceModule: SOURCE_MODULE, since: new Date(now.getTime() - 60 * MINUTE).toISOString(),
  });
  if (recent >= MAX_REPLIES_PER_HOUR) return 'limited';
  const { reply, state, askNumber = false } = await respond({ input, phoneE164, conversation, camp, now });
  if (!reply) return 'silent';
  await whatsapp.sendMessage({
    actor: { type: 'system' },
    idempotencyKey: `reply:${wamid}`,
    to: { waContactId },
    type: 'text',
    purpose: 'service',
    text: reply,
    askNumber,
    sourceModule: SOURCE_MODULE,
    sourceRef: conversation._id,
  });
  if (state) await whatsapp.saveAssistantState(conversation._id, state);
  return 'replied';
}
