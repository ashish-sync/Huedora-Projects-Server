/**
 * The client's feedback on a camp. Each camp marked complete can have one record: made when message 7 is
 * sent, answered once on the public form (/f/:token), then read by staff on the camp and as averages.
 */
import { AppError } from '../../utils/helpers.js';
import { formatDate, formatDateTime } from '../../utils/dateFormat.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { findById, findMany, findOneWhere, insertIfAbsent, transition, updateById } from '../whatsapp/whatsapp.atomic.js';
import { hashExecutionToken, mintExecutionToken, sealExecutionToken, unsealExecutionToken } from './campExecute.service.js';
import { normalizeDoctorName } from './campDuplicate.js';
import { campDay, contactOf, doctorOf, longDate, oneLine } from './campMessageLayout.js';
import { CampOpsCamp } from './campOps.model.js';
import { arrivalMinutes } from './campOutcome.js';

export const FEEDBACK = 'camp_ops_feedback';
const DAY_MS = 24 * 60 * 60 * 1000;
const LINK_DAYS = 7;
const COMMENT_MAX = 1000;
const NAME_MAX = 100;
const LOW_STARS = 2;
/** Admins may say whether a rating below this was fair. */
const EVALUATE_BELOW = 4;
const EVALUATION_TEXT = { valid: 'Valid', notValid: 'Not valid' };
const EVALUATION_NOTE_MAX = 500;
const MAX_ROWS = 5000;

/** sending → open → answered. `notSent`: WhatsApp refused it. `skipped`: the person was asked about a later camp. */
export const FEEDBACK_STATUS = Object.freeze({
  SENDING: 'sending', OPEN: 'open', ANSWERED: 'answered', NOT_SENT: 'notSent', SKIPPED: 'skipped',
});
const ANSWERABLE = [FEEDBACK_STATUS.SENDING, FEEDBACK_STATUS.OPEN];

export const RATINGS = Object.freeze({
  punctuality: 'Punctuality',
  behaviour: 'Behaviour and grooming',
  knowledge: 'Knowledge and skill',
  equipment: 'Equipment and supplies',
  overall: 'Overall experience',
});
const KEYS = Object.keys(RATINGS);

const recordOf = (camp, now) => {
  const contact = contactOf(camp);
  return {
    _id: String(camp._id),
    campId: oneLine(camp.campId),
    campDate: campDay(camp),
    clientId: camp.clientId || null,
    clientName: oneLine(camp.clientName),
    // Camps keep Division / Therapy and Method under these older names.
    division: oneLine(camp.campaignType),
    method: oneLine(camp.campaignName),
    hcwContactId: camp.hcwContactId || null,
    hcwName: oneLine(camp.hcwName),
    contactName: contact.name,
    contactPhone: contact.phone,
    requestedAt: now.toISOString(),
  };
};

/** Doctors are matched within one client, so nobody sees what another client said. '' without a name. */
function doctorKeyOf(camp) {
  const name = normalizeDoctorName(camp.doctorName);
  const client = oneLine(String(camp.clientId || camp.clientName || '')).toLowerCase();
  return name && client ? `${client}|${name}` : '';
}
const lower = (value) => oneLine(value).toLowerCase();
const doctorFields = (camp) => ({ doctorKey: doctorKeyOf(camp), doctorCode: lower(camp.doctorCode), doctorCity: lower(camp.city) });
/** Two doctors can share a name: their codes tell them apart, or the city when a code is missing. */
const isSameDoctor = (a, b) => (a.doctorCode && b.doctorCode ? a.doctorCode === b.doctorCode : a.doctorCity === b.doctorCity);

/**
 * For camps still to come: the doctor's latest feedback, when it has 1 or 2 stars. A better answer later clears it.
 * Everyone on Camp One sees this, so it has the stars but not the comment, which only Admins may read.
 * @returns {Promise<Map<string, { feedbackId: string, campId: string, campDate: string, what: string, submittedAt: string }>>} by camp id
 */
export async function lowRatingsForDoctors(camps) {
  const open = camps.filter((camp) => !['executed', 'cancelled', 'rejected'].includes(camp.status) && doctorKeyOf(camp));
  if (!open.length) return new Map();
  const { data } = await findMany(FEEDBACK, {
    status: FEEDBACK_STATUS.ANSWERED, doctorKey: { $in: [...new Set(open.map(doctorKeyOf))] },
  }, { sort: { submittedAt: -1 }, limit: MAX_ROWS, withTotal: false });
  const found = new Map();
  for (const camp of open) {
    const doctor = doctorFields(camp);
    const last = data.find((row) => row.doctorKey === doctor.doctorKey && row._id !== String(camp._id) && isSameDoctor(row, doctor));
    if (last && lowRatings(last.ratings).length) {
      found.set(String(camp._id), {
        feedbackId: last._id, campId: last.campId, campDate: last.campDate, what: lowStarsText(last.ratings), submittedAt: last.submittedAt,
      });
    }
  }
  return found;
}

/** The camp's record, made on first use, with the link to send. */
export async function openFeedbackRequest(camp, { version, now = new Date() }) {
  const token = mintExecutionToken(16);
  const { doc } = await insertIfAbsent(FEEDBACK, {
    ...recordOf(camp, now),
    status: FEEDBACK_STATUS.SENDING,
    version,
    tokenHash: hashExecutionToken(token),
    tokenSealed: sealExecutionToken(token),
    expiresAt: new Date(now.getTime() + LINK_DAYS * DAY_MS).toISOString(),
    ratings: null, comment: '', responderName: '', submittedAt: null, lowAlertAt: null,
  });
  const live = unsealExecutionToken(doc.tokenSealed);
  if (!live) throw new Error('feedback link could not be read');
  return { row: doc, url: `${primaryClientOrigin()}/f/${live}` };
}

/** Only from `sending`, so an answer that came in meanwhile is kept. */
export const settleFeedbackRequest = (id, sent) => updateById(
  FEEDBACK, id, { set: { status: sent ? FEEDBACK_STATUS.OPEN : FEEDBACK_STATUS.NOT_SENT } }, { status: FEEDBACK_STATUS.SENDING },
);

export const lowRatings = (ratings) => KEYS.filter((key) => ratings?.[key] >= 1 && ratings[key] <= LOW_STARS);
const lowStarsText = (ratings) => lowRatings(ratings).map((key) => `${RATINGS[key]} ${ratings[key]} ${ratings[key] === 1 ? 'star' : 'stars'}`).join(', ');
export const lowRatingText = (ratings) => `Client gave a low rating: ${lowStarsText(ratings)}`;

// ── The public form ─────────────────────────────────────────────────────────

async function loadByToken(token) {
  const tokenHash = hashExecutionToken(token);
  const row = tokenHash ? await findOneWhere(FEEDBACK, { tokenHash }) : null;
  const camp = row ? await CampOpsCamp.findOne({ _id: row._id, isDeleted: false }) : null;
  if (!camp || ['cancelled', 'rejected'].includes(camp.status)) throw new AppError('This feedback link is not valid.', 404, 'LINK_INVALID');
  return { row, camp: camp.toObject ? camp.toObject() : camp };
}

/** Only what the message already told them, and whether it is answered; never the answers. */
const publicView = (row, camp) => ({
  status: row.status === FEEDBACK_STATUS.ANSWERED ? 'answered' : 'open',
  camp: { doctorName: doctorOf(camp), date: longDate(campDay(camp)), bookingId: oneLine(camp.campId) },
});

const assertNotExpired = (row, now) => {
  if (row.status !== FEEDBACK_STATUS.ANSWERED && !(row.expiresAt > now.toISOString())) {
    throw new AppError('This feedback link has expired. It worked for 7 days.', 410, 'LINK_EXPIRED');
  }
};

export async function openFeedbackForm(token, now = new Date()) {
  const { row, camp } = await loadByToken(token);
  assertNotExpired(row, now);
  return publicView(row, camp);
}

function readAnswer(body) {
  const ratings = {};
  for (const key of KEYS) {
    const stars = body?.ratings?.[key];
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw new AppError(`Please rate ${RATINGS[key]}.`, 400, 'VALIDATION_ERROR');
    ratings[key] = stars;
  }
  const text = (value) => (typeof value === 'string' ? value.replace(/[^\P{C}\n]/gu, '').trim() : '');
  const comment = text(body.comment);
  if (comment.length > COMMENT_MAX) throw new AppError(`Please keep the comment under ${COMMENT_MAX} characters.`, 400, 'VALIDATION_ERROR');
  return { ratings, comment, responderName: oneLine(text(body.name)).slice(0, NAME_MAX) };
}

/** Saves the one answer. Two sent at the same moment: the first counts. */
export async function submitFeedback(token, body, now = new Date()) {
  const { row, camp } = await loadByToken(token);
  assertNotExpired(row, now);
  const answered = () => new AppError('Feedback for this camp has already been given. Thank you.', 409, 'ALREADY_ANSWERED');
  if (row.status === FEEDBACK_STATUS.ANSWERED) throw answered();
  const answer = readAnswer(body);
  const saved = await transition(FEEDBACK, { _id: row._id, status: { $in: ANSWERABLE } }, {
    set: { ...answer, ...doctorFields(camp), status: FEEDBACK_STATUS.ANSWERED, submittedAt: now.toISOString() },
  });
  if (!saved) throw answered();
  return { row: saved, camp, view: publicView(saved, camp) };
}

/** Low answers the coordinator has not been alerted about yet. */
export async function unalertedLowAnswers(now = new Date()) {
  const { data } = await findMany(FEEDBACK, {
    status: FEEDBACK_STATUS.ANSWERED, lowAlertAt: null, submittedAt: { $gte: new Date(now.getTime() - 3 * DAY_MS).toISOString() },
  }, { limit: 500, withTotal: false });
  return data.filter((row) => lowRatings(row.ratings).length);
}

export const noteLowAlert = (id, now = new Date()) => updateById(FEEDBACK, id, { set: { lowAlertAt: now.toISOString() } });

// ── For staff ───────────────────────────────────────────────────────────────

const staffView = (row) => ({
  id: row._id,
  campId: row.campId,
  campDate: row.campDate,
  clientName: row.clientName,
  division: row.division,
  method: row.method,
  hcwName: row.hcwName,
  contactName: row.contactName,
  contactPhone: row.contactPhone,
  status: row.status,
  requestedAt: row.requestedAt,
  expiresAt: row.expiresAt || null,
  submittedAt: row.submittedAt || null,
  ratings: row.ratings || null,
  comment: row.comment || '',
  responderName: row.responderName || '',
  evaluations: row.evaluations || {},
});

export async function feedbackForCamp(campRefId) {
  const row = await findById(FEEDBACK, campRefId);
  return row ? staffView(row) : null;
}

/**
 * An Admin's view on one rating below 4: valid, not valid, or '' to remove it. The client's stars never change,
 * and neither do the averages.
 */
export async function evaluateRating(campRefId, { rating, result, note }, by, now = new Date()) {
  const invalid = (message) => new AppError(message, 400, 'VALIDATION_ERROR');
  if (!KEYS.includes(rating)) throw invalid('Choose a rating to evaluate');
  if (result !== '' && !Object.hasOwn(EVALUATION_TEXT, String(result))) throw invalid('Choose Valid or Not valid');
  const reason = typeof note === 'string' ? note.replace(/[^\P{C}\n]/gu, '').trim() : '';
  if (reason.length > EVALUATION_NOTE_MAX) throw invalid(`Please keep the reason under ${EVALUATION_NOTE_MAX} characters.`);
  if (result === 'notValid' && !reason) throw invalid('Please say why this rating is not valid.');
  const row = await findById(FEEDBACK, campRefId);
  if (row?.status !== FEEDBACK_STATUS.ANSWERED) throw new AppError('There is no answer for this camp yet.', 404, 'NOT_FOUND');
  if (!(row.ratings[rating] < EVALUATE_BELOW)) throw invalid('Only ratings below 4 can be evaluated');
  const saved = await updateById(FEEDBACK, campRefId, {
    set: { [`evaluations.${rating}`]: result ? { result, note: reason, byId: by.id, byName: by.name, at: now.toISOString() } : null },
  });
  return { before: row.evaluations?.[rating] || null, feedback: staffView(saved) };
}

const evaluationText = (row) => KEYS.filter((key) => row.evaluations?.[key]).map((key) => {
  const { result, note } = row.evaluations[key];
  return `${RATINGS[key]}: ${EVALUATION_TEXT[result]}${note ? ` (${note})` : ''}`;
}).join('; ');

const arrivalOf = (camp) => ({ startTime: camp?.startTimeMissing ? '' : camp?.startTime || '', inTime: camp?.inTime || '', minutes: camp ? arrivalMinutes(camp) : null });

function averagesOf(rows) {
  return Object.fromEntries(KEYS.map((key) => [key, rows.length
    ? Math.round((rows.reduce((sum, row) => sum + row.ratings[key], 0) / rows.length) * 10) / 10 : null]));
}

/** Lowest overall first, because those need attention. */
function groupAverages(rows, keyOf, nameOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (key) groups.set(key, [...(groups.get(key) || []), row]);
  }
  return [...groups].map(([key, list]) => ({ key, name: nameOf(list[0]), responses: list.length, averages: averagesOf(list) }))
    .sort((a, b) => a.averages.overall - b.averages.overall || b.responses - a.responses || a.name.localeCompare(b.name));
}

/**
 * The requests for camps in the date range, and the clients they are for. `search` looks in names and the Camp ID; `ids` keeps only those camps.
 * `visible` gets camp ids and returns those this person may see, as a Map of id to camp; `liveNames` updates client names in place.
 */
async function requestsFor({ dateFrom = '', dateTo = '', client = '', search = '', ids = null, visible, liveNames = async () => {} }) {
  const campDate = { ...(dateFrom ? { $gte: dateFrom } : {}), ...(dateTo ? { $lte: dateTo } : {}) };
  const { data } = await findMany(FEEDBACK, {
    status: { $in: [...ANSWERABLE, FEEDBACK_STATUS.ANSWERED] }, ...(Object.keys(campDate).length ? { campDate } : {}),
  }, { sort: { campDate: -1 }, limit: MAX_ROWS + 1, withTotal: false });
  // Never show averages that silently leave camps out.
  if (data.length > MAX_ROWS) throw new AppError(`More than ${MAX_ROWS.toLocaleString('en-IN')} camps. Choose a shorter date range.`, 400, 'TOO_MANY');
  const camps = data.length ? await visible(data.map((row) => row._id)) : new Map();
  const mine = data.filter((row) => camps.has(row._id));
  await liveNames(mine);
  const wanted = search.toLowerCase();
  return {
    camps,
    clients: [...new Set(mine.map((row) => row.clientName).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    rows: mine.filter((row) => (!client || row.clientName === client) && (!ids || ids.includes(String(row._id)))
      && (!wanted || [row.campId, row.clientName, row.division, row.method, row.hcwName, row.contactName, doctorOf(camps.get(row._id))]
        .some((text) => String(text || '').toLowerCase().includes(wanted)))),
  };
}

/** Averages by HCW, client and programme, and every answer. */
export async function feedbackResults(input) {
  const { rows, clients, camps } = await requestsFor(input);
  const answers = rows.filter((row) => row.status === FEEDBACK_STATUS.ANSWERED);
  const programme = (row) => [row.clientName, row.division, row.method].filter(Boolean).join(' · ');
  return {
    clients,
    asked: rows.length,
    answered: answers.length,
    averages: averagesOf(answers),
    byHcw: groupAverages(answers, (row) => String(row.hcwContactId || row.hcwName.toLowerCase()), (row) => row.hcwName || 'Name not recorded'),
    byClient: groupAverages(answers, (row) => String(row.clientId || row.clientName.toLowerCase()), (row) => row.clientName),
    byProgramme: groupAverages(answers, (row) => [row.clientId || row.clientName, row.division, row.method].join('|').toLowerCase(), programme),
    responses: answers.sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1)).map((row) => ({ ...staffView(row), arrival: arrivalOf(camps.get(row._id)) })),
  };
}

const EXPORT_HEADERS = [
  'Camp ID', 'Camp Date', 'Client', 'Division', 'Method', 'Doctor', 'HCW', 'Contact Person', 'Contact Number', 'Requested On', 'Status',
  ...Object.values(RATINGS), 'Low Rating', 'Comment', 'Answered By', 'Answered On', 'Evaluation',
];

/** One row for each request, answered or not. */
export async function feedbackExport(input, now = new Date()) {
  const { rows, camps } = await requestsFor(input);
  if (!rows.length) throw new AppError('No client feedback for these filters.', 404, 'NOT_FOUND');
  const statusOf = (row) => {
    if (row.status === FEEDBACK_STATUS.ANSWERED) return 'Answered';
    return row.expiresAt > now.toISOString() ? 'Waiting for answer' : 'No answer, link expired';
  };
  return {
    headers: EXPORT_HEADERS,
    rows: rows.map((row) => [
      row.campId, formatDate(row.campDate), row.clientName, row.division, row.method, doctorOf(camps.get(row._id)), row.hcwName, row.contactName, row.contactPhone,
      formatDateTime(row.requestedAt), statusOf(row), ...KEYS.map((key) => row.ratings?.[key] ?? ''),
      row.ratings ? (lowRatings(row.ratings).length ? 'Yes' : 'No') : '', row.comment || '', row.status === FEEDBACK_STATUS.ANSWERED ? row.responderName || row.contactName : '',
      row.submittedAt ? formatDateTime(row.submittedAt) : '', evaluationText(row),
    ]),
  };
}
