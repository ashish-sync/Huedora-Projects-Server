import { AppError } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { normalizeTimeOfDay } from '../../utils/dateFormat.js';
import { isValidEmail } from '../../utils/identityNormalize.js';
import { TYLO_SYSTEM_FROM_EMAIL, getSystemEmailIdentity } from '../../config/systemEmail.js';
import { CampOpsClient, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { parseAssignedUserEmails } from '../campOps/campOps.clientAccess.js';
import {
  masterDivisionLabel,
  masterMethodLabel,
  normalizeProgramDivisionKey,
  normalizeProgramMethodKey,
} from '../campOps/clientMaster.programScope.js';
import { istTodayIso } from '../campOps/istTime.js';
import { commitUserSoftDeletion } from '../deletion/deletionRemark.js';
import { getEmailCenterSettings, isEmailTransportConfigured, sendNow } from '../emailCenter/emailCenter.service.js';
import { CLIENT_MIS_COLLECTION, ClientMisSchedule } from './clientMis.model.js';
import {
  FREQUENCIES,
  MAX_DAY_OF_MONTH,
  WEEKDAYS,
  misRange,
  nextSlot,
  timingLabel,
} from './clientMis.schedule.js';
import {
  DEFAULT_COLUMNS,
  DEFAULT_MESSAGE,
  DEFAULT_SUBJECT,
  MIS_COLUMNS,
  PLACEHOLDERS,
  buildMis,
  campsOfProgrammes,
  loadMisCamps,
  programmeName,
  programmesLabel,
} from './clientMis.report.js';
import { cancelWaiting, countWaiting, isLiveSite, runsOf } from './clientMis.runs.js';

const MAX_RECIPIENTS = 20;
/** Gets a blind copy of every MIS a client receives, so there is a record of what went out. Never of a test. */
export const BCC = TYLO_SYSTEM_FROM_EMAIL;
/** Told when an MIS could not be sent, even after trying again. */
export const ALERT_TO = 'ashish.singh@tylocare.com';
/** A test sends every part of a split MIS to one inbox, up to this many. */
const MAX_TEST_EMAILS = 5;
const WHEN_EMPTY = ['send', 'skip'];

const text = (value) => String(value ?? '').trim();
const oneLine = (value) => text(value).replace(/\s+/g, ' ');
const list = (value) => (Array.isArray(value) ? value : []);
const invalid = (message) => new AppError(message, 400, 'VALIDATION_ERROR');
export const plain = (doc) => (doc?.toObject ? doc.toObject() : { ...doc });

function oneOf(value, options, label) {
  const id = text(value);
  if (!options.includes(id)) throw invalid(`Choose ${label}`);
  return id;
}

function emailList(value, label) {
  const emails = parseAssignedUserEmails(value);
  const bad = emails.find((email) => !isValidEmail(email));
  if (bad) throw invalid(`${label}: "${bad}" is not a valid email address`);
  if (emails.length > MAX_RECIPIENTS) throw invalid(`${label}: add up to ${MAX_RECIPIENTS} addresses`);
  return emails;
}

function limited(value, max, label) {
  if (value.length > max) throw invalid(`${label} can have up to ${max} characters`);
  return value;
}

async function loadProgrammes(filter = {}) {
  const rows = await CampOpsClientMaster.find({ ...filter, isDeleted: false });
  return rows.map((row) => ({
    _id: String(row._id),
    clientId: String(row.clientId || ''),
    programName: masterDivisionLabel(row),
    campName: masterMethodLabel(row),
    spocEmails: parseAssignedUserEmails(row.spocEmail).filter(isValidEmail),
    isActive: row.isActive !== false,
  }));
}

function checkTiming(input) {
  const frequency = oneOf(input.frequency, FREQUENCIES.map((f) => f.id), 'how often to send');
  const days = [...new Set(list(input.weekdays).map(Number))]
    .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
    .sort();
  if (frequency === 'weekdays' && !days.length) throw invalid('Choose at least one day');
  if (frequency === 'weekly' && days.length !== 1) throw invalid('Choose the day of the week');
  const dayOfMonth = Number(input.dayOfMonth ?? 1);
  if (frequency === 'monthly' && !(Number.isInteger(dayOfMonth) && dayOfMonth >= 1 && dayOfMonth <= MAX_DAY_OF_MONTH)) {
    throw invalid(`Choose a day from 1 to ${MAX_DAY_OF_MONTH}, so no month is missed`);
  }
  const sendTime = normalizeTimeOfDay(input.sendTime);
  if (!sendTime) throw invalid('Choose a time');
  return {
    frequency,
    weekdays: frequency === 'weekdays' || frequency === 'weekly' ? days : [],
    dayOfMonth: frequency === 'monthly' ? dayOfMonth : 1,
    sendTime,
  };
}

function checkContent(input) {
  const subject = limited(oneLine(input.subject), 200, 'Subject');
  if (!subject) throw invalid('Enter a subject');
  const includeSummary = input.includeSummary === true;
  const attachExcel = input.attachExcel !== false;
  if (!includeSummary && !attachExcel) throw invalid('Include the summary, the Excel file or both');
  const columns = [...new Set(list(input.columns).map(String))];
  const blocked = columns.find((key) => !MIS_COLUMNS.some((column) => column.key === key));
  if (blocked) throw invalid(`"${blocked}" cannot be shared with a client`);
  if (attachExcel && !columns.length) throw invalid('Choose at least one Excel column');
  return {
    subject,
    message: limited(text(input.message), 2000, 'Message'),
    includeSummary,
    attachExcel,
    columns,
    whenEmpty: oneOf(input.whenEmpty, WHEN_EMPTY, 'what to do when there are no camps'),
  };
}

function checkPeople(input) {
  const replyTo = text(input.replyTo).toLowerCase();
  if (replyTo && !isValidEmail(replyTo)) throw invalid('Reply-to must be one valid email address');
  const extraTo = emailList(input.extraTo, 'To');
  return {
    fromName: limited(oneLine(input.fromName).replace(/[<>"]/g, ''), 60, 'Sender name'),
    replyTo,
    useSpocEmails: input.useSpocEmails !== false,
    extraTo,
    cc: emailList(input.cc, 'CC').filter((email) => !extraTo.includes(email)),
  };
}

/** Checks everything typed on the form and returns only the settings that may be saved. */
export async function checkSettings(input = {}) {
  const clientId = text(input.clientId);
  if (!clientId) throw invalid('Choose a client');
  const client = await CampOpsClient.findOne({ _id: clientId, isDeleted: false });
  if (!client) throw invalid('This client no longer exists');
  const programmes = await loadProgrammes({ clientId });
  const programIds = [...new Set(list(input.programIds).map(String))];
  if (programIds.some((id) => !programmes.some((p) => p._id === id))) {
    throw invalid('A selected programme was deleted or does not belong to this client. Choose the programmes again.');
  }
  return {
    client: { _id: String(client._id), name: text(client.name) },
    programmes,
    settings: {
      clientId: String(client._id),
      clientName: text(client.name),
      programIds,
      ...checkTiming(input),
      ...checkPeople(input),
      ...checkContent(input),
    },
  };
}

/**
 * The emails one MIS becomes: one per programme (client + division + method) to its SPOCs, never combined, even
 * when a SPOC handles several. The To and CC added here get every camp, in an email of their own.
 * SPOC emails are read live, so a change in Client Master applies at once.
 */
function planEmails(schedule, programmes) {
  const covered = schedule.programIds.length
    ? programmes.filter((p) => schedule.programIds.includes(p._id))
    : programmes.filter((p) => p.isActive);
  const everything = schedule.programIds.length ? covered : null;
  const full = schedule.extraTo.length
    ? { to: schedule.extraTo, cc: schedule.cc }
    : { to: schedule.cc, cc: [] };
  const getsEverything = new Set([...full.to, ...full.cc]);

  const byProgramme = new Map();
  for (const p of covered) {
    const key = `${normalizeProgramDivisionKey(p.programName)}|${normalizeProgramMethodKey(p.campName)}`;
    if (!byProgramme.has(key)) byProgramme.set(key, { key, to: new Set(), cc: [], programmes: [p] });
    if (schedule.useSpocEmails) {
      p.spocEmails.filter((email) => !getsEverything.has(email)).forEach((email) => byProgramme.get(key).to.add(email));
    }
  }
  const spocEmails = [...byProgramme.values()].filter(({ to }) => to.size).map((email) => ({ ...email, to: [...email.to] }));
  const forEverything = { key: 'all', ...full, programmes: everything, isFull: true, severalProgrammes: byProgramme.size > 1 };
  return {
    covered,
    everything,
    forEverything,
    emails: [...spocEmails, ...(full.to.length ? [forEverything] : [])],
    withoutSpoc: schedule.useSpocEmails ? covered.filter((p) => !p.spocEmails.length).map(programmeName) : [],
  };
}

/** Who each email of the MIS goes to now, by its key. */
export function recipientsNow({ settings, programmes }) {
  return planEmails(settings, programmes).emails.map(({ key, to, cc }) => ({ key, to, cc }));
}

function describe(row, programmes, client) {
  const schedule = plain(row);
  const { emails, covered, withoutSpoc } = planEmails(schedule, programmes);
  const removed = schedule.programIds.length ? schedule.programIds.length - covered.length : 0;
  const warnings = [];
  if (!client) warnings.push('This client no longer exists.');
  else if (!emails.length) warnings.push('Nobody would receive this. Add a SPOC email in Client Master, or a To address here.');
  if (client && removed) warnings.push(`${removed} selected ${removed === 1 ? 'programme was' : 'programmes were'} deleted.`);
  if (emails.length && withoutSpoc.length) warnings.push(`No SPOC email: ${withoutSpoc.join(', ')}.`);
  return {
    ...schedule,
    clientName: client ? text(client.name) : schedule.clientName,
    programmeLabel: programmesLabel(schedule.programIds.length ? covered : null),
    timing: timingLabel(schedule),
    nextAt: schedule.status === 'active' ? nextSlot(schedule)?.at.toISOString() || null : null,
    emails: emails.map(({ to, cc, programmes: own, isFull = false }) => ({ to, cc, isFull, programmes: programmesLabel(own) })),
    warnings,
  };
}

export async function describeAll(rows) {
  const clientIds = [...new Set(rows.map((row) => String(row.clientId)))];
  if (!clientIds.length) return [];
  const [clients, programmes] = await Promise.all([
    CampOpsClient.find({ _id: { $in: clientIds }, isDeleted: false }),
    loadProgrammes({ clientId: { $in: clientIds } }),
  ]);
  return rows.map((row) => describe(
    row,
    programmes.filter((p) => p.clientId === String(row.clientId)),
    clients.find((client) => String(client._id) === String(row.clientId)),
  ));
}

export async function listSchedules() {
  const rows = await describeAll(await ClientMisSchedule.find({ isDeleted: false }));
  for (const row of rows) [row.lastRun = null] = await runsOf(row._id, 1);
  return rows.sort((a, b) => a.clientName.localeCompare(b.clientName));
}

/** Everything the form needs: clients with their programmes, choices and starting values. */
export async function getOptions() {
  const [clients, programmes] = await Promise.all([CampOpsClient.find({ isDeleted: false }), loadProgrammes()]);
  const identity = getSystemEmailIdentity();
  const { enabled, dailyQuota, hold } = await getEmailCenterSettings();
  return {
    /** Elsewhere than on the live site, every MIS goes to the admin and never to a client. */
    live: isLiveSite(),
    alertTo: ALERT_TO,
    sending: { enabled, dailyQuota, hold },
    clients: clients
      .map((client) => ({
        _id: String(client._id),
        name: text(client.name),
        programmes: programmes
          .filter((p) => p.clientId === String(client._id))
          .map((p) => ({ _id: p._id, name: programmeName(p), spocEmails: p.spocEmails, isActive: p.isActive }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      }))
      .filter((client) => client.programmes.length)
      .sort((a, b) => a.name.localeCompare(b.name)),
    frequencies: FREQUENCIES,
    weekdays: WEEKDAYS.map((label, i) => ({ id: i + 1, label })),
    maxDayOfMonth: MAX_DAY_OF_MONTH,
    columns: MIS_COLUMNS,
    placeholders: PLACEHOLDERS,
    sender: { email: identity.fromEmail, replyTo: identity.replyTo, bcc: BCC },
    defaults: {
      clientId: '',
      programIds: [],
      frequency: 'weekdays',
      weekdays: [1, 2, 3, 4, 5, 6],
      dayOfMonth: MAX_DAY_OF_MONTH,
      sendTime: '09:00',
      fromName: identity.fromName,
      replyTo: '',
      useSpocEmails: true,
      extraTo: [],
      cc: [],
      subject: DEFAULT_SUBJECT,
      message: DEFAULT_MESSAGE,
      includeSummary: false,
      attachExcel: true,
      columns: DEFAULT_COLUMNS,
      whenEmpty: 'send',
    },
  };
}

export async function findSchedule(id) {
  const row = await ClientMisSchedule.findOne({ _id: text(id), isDeleted: false });
  if (!row) throw new AppError('This MIS no longer exists', 404, 'NOT_FOUND');
  return row;
}

export async function audit(req, action, row, { before = null, after = null } = {}) {
  await writeAudit({
    actorId: req.user?._id || null,
    actorEmail: req.user?.email || null,
    action: `CLIENT_MIS.${action}`,
    entityType: 'client_mis_schedule',
    entityId: String(row._id),
    before,
    after,
    ip: req.ip || null,
    userAgent: req.headers?.['user-agent'] || null,
    source: 'UI',
  });
}

export async function createSchedule(req) {
  const { settings } = await checkSettings(req.body);
  const userId = req.user?._id || null;
  const row = await ClientMisSchedule.create({ ...settings, status: 'paused', createdBy: userId, updatedBy: userId });
  await audit(req, 'CREATE', row, { after: plain(row) });
  return (await describeAll([row]))[0];
}

export async function updateSchedule(req) {
  const row = await findSchedule(req.params.id);
  const before = plain(row);
  const { settings } = await checkSettings(req.body);
  Object.assign(row, settings, { updatedBy: req.user?._id || null });
  // A test proves only what was tested, so a changed MIS needs a new one.
  if (Object.keys(settings).some((key) => JSON.stringify(settings[key]) !== JSON.stringify(before[key]))) {
    Object.assign(row, { lastTestAt: null, lastTestTo: '' });
  }
  // A new time that has already passed today must not send at once.
  if (timingLabel(before) !== timingLabel(row)) row.startsAfter = new Date().toISOString();
  // Saving keeps the old value of an emptied field unless it is named here.
  const emptied = [...Object.keys(settings), 'lastTestAt', 'lastTestTo']
    .filter((key) => row[key] == null || row[key].length === 0);
  await row.save({ clearKeys: emptied });
  await audit(req, 'UPDATE', row, { before, after: plain(row) });
  return { ...(await describeAll([row]))[0], stillWaiting: await countWaiting(row._id) };
}

export async function deleteSchedule(req) {
  const row = await findSchedule(req.params.id);
  await commitUserSoftDeletion({
    req,
    collection: CLIENT_MIS_COLLECTION,
    doc: row,
    before: plain(row),
    module: 'Email Centre',
    entityType: 'client_mis_schedule',
    action: 'CLIENT_MIS.DELETE',
  });
  await cancelWaiting(row._id, { actor: req.user, reason: 'Client MIS deleted' });
  return { ok: true };
}

/** Builds every email of the MIS from one read of the client's camps. `noteFor` adds a note to a test. */
export async function buildAll({ client, settings, programmes }, { now = new Date(), noteFor = () => '' } = {}) {
  const plan = planEmails(settings, programmes);
  const today = istTodayIso(now);
  const range = misRange(today);
  const clientCamps = await loadMisCamps(client._id, range);
  const inScope = campsOfProgrammes(clientCamps, plan.everything, client._id);
  const reached = new Set(plan.emails.flatMap((email) => campsOfProgrammes(clientCamps, email.programmes, client._id)));
  // With nobody to send to, the preview still shows what the MIS looks like.
  const planned = plan.emails.length ? plan.emails : [plan.forEverything];
  const emails = [];
  for (const email of planned) {
    const mis = await buildMis({
      schedule: settings,
      client,
      programmes: email.programmes,
      severalProgrammes: email.severalProgrammes,
      range,
      today,
      clientCamps,
      testNote: noteFor(email),
    });
    emails.push({ ...email, mis });
  }
  return {
    emails,
    periodLabel: emails[0].mis.periodLabel,
    campCount: inScope.length,
    unsentCamps: inScope.filter((camp) => !reached.has(camp)).length,
    withoutSpoc: plan.withoutSpoc,
    bcc: BCC,
  };
}

/** Shows the emails as they would look if they went out today. Works on unsaved settings; sends nothing. */
export async function previewMis(input, { now } = {}) {
  const checked = await checkSettings(input);
  const { emails, ...rest } = await buildAll(checked, { now });
  return {
    ...rest,
    emails: emails.map(({ to, cc, programmes, isFull = false, mis }) => {
      const [file] = mis.attachments;
      return {
        to,
        cc,
        isFull,
        programmes: programmesLabel(programmes),
        subject: mis.subject,
        html: mis.html,
        campCount: mis.campCount,
        skipped: !mis.campCount && checked.settings.whenEmpty === 'skip',
        file: file ? { name: file.filename, headers: mis.headers, sampleRows: mis.sampleRows } : null,
      };
    }),
  };
}

/** Sends the emails to the signed-in person only. The client, To and CC addresses never get a test. */
export async function sendTest(req, { now } = {}) {
  const row = await findSchedule(req.params.id);
  const to = text(req.user?.email).toLowerCase();
  if (!isValidEmail(to)) throw invalid('Your login has no valid email address to send the test to');
  if (!isEmailTransportConfigured()) {
    throw new AppError('Email is not set up on this server yet. See Email Centre > Settings.', 400, 'EMAIL_NOT_CONFIGURED');
  }
  const checked = await checkSettings(plain(row));
  const noteFor = ({ to: people, cc }) => [
    'Test copy, sent only to you.',
    `Once live, it would go to: ${people.join(', ') || 'nobody yet'}.`,
    cc.length ? `CC: ${cc.join(', ')}.` : '',
  ].filter(Boolean).join(' ');
  const { emails, campCount, periodLabel } = await buildAll(checked, { now, noteFor });
  // Emails with camps come first, in case there are more than one test may send.
  const copies = [...emails].sort((a, b) => Boolean(b.mis.campCount) - Boolean(a.mis.campCount)).slice(0, MAX_TEST_EMAILS);
  for (const [index, { mis }] of copies.entries()) {
    try {
      await sendNow({
        to,
        subject: `[Test] ${mis.subject}`,
        html: mis.html,
        text: mis.text,
        fromName: checked.settings.fromName,
        replyTo: checked.settings.replyTo,
        attachments: mis.attachments,
      });
    } catch (error) {
      const why = String(error?.message || error).slice(0, 200);
      const done = index ? `Only ${index} of ${copies.length} test emails were sent` : 'The test email was not sent';
      throw new AppError(`${done}: ${why}`, 502, 'EMAIL_SEND_FAILED');
    }
  }
  row.lastTestAt = new Date().toISOString();
  row.lastTestTo = to;
  await row.save();
  await audit(req, 'TEST', row, { after: { to, emails: copies.length, campCount, period: periodLabel } });
  return { to, campCount, periodLabel, sent: copies.length, total: emails.length };
}

/** The MIS schedules that cover one Client Master programme, for the line on its page. No email addresses. */
export async function schedulesForProgramme(programme) {
  const rows = await ClientMisSchedule.find({ clientId: String(programme.clientId || ''), isDeleted: false });
  return rows
    .filter((row) => !row.programIds?.length || row.programIds.includes(String(programme._id)))
    .map((row) => ({ _id: String(row._id), timing: timingLabel(row), status: row.status }));
}
