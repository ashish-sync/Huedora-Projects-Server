/**
 * Digital consent and patient entry on the HCW Activity Link.
 * On only for programmes with `digitalConsent` in Client Master; every other camp is unchanged.
 *
 * The code is shown on the consent page only after the person taps "I agree". It is never put in
 * a WhatsApp message, stored, logged, or returned to the healthcare worker's page.
 */
import { createHmac, timingSafeEqual } from 'crypto';
import { AppError } from '../../utils/helpers.js';
import { env } from '../../config/env.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { formatDate, formatWeekdayDate } from '../../utils/dateFormat.js';
import { canonicalStateName } from '../geo/geo.zones.js';
import { deleteLocalUpload } from '../../storage/persistUpload.js';
import { toSignedUploadUrl } from '../files/file.routes.js';
import {
  applyFormatsToValues,
  buildFormResponses,
  validateFormMasterValues,
} from '../forms/formFieldRuntime.js';
import { whatsapp } from '../whatsapp/index.js';
import { maskPhone, normalizePhone } from '../whatsapp/phone.js';
import { consentConfigForCamp, keepPatientForm } from './campPatientForm.js';
import {
  CampOpsCamp, CampOpsCampPatient, CampOpsConsent,
} from './campOps.model.js';
import {
  hashExecutionToken,
  isExecutionInviteExpiredForCamp,
  mintExecutionToken,
  sealExecutionToken,
  unsealExecutionToken,
} from './campExecute.service.js';
import {
  CAMP_CONSENT_NOTICE_TEMPLATE,
  CAMP_CONSENT_TEMPLATE,
  CAMP_LEVEL_ROLES,
  CONSENT_DONE,
  CONSENT_STATUS,
  CONSENT_TEXT,
  CONSENT_TEXT_VERSION,
  GENDERS,
  MAX_CODE_ATTEMPTS,
  MAX_PATIENTS_PER_CAMP,
  MAX_SENDS,
  PAPER_REASONS,
  RESEND_WAIT_MS,
} from './campConsent.constants.js';

const bad = (message) => new AppError(message, 400, 'VALIDATION_ERROR');
const text = (value) => String(value ?? '').trim();
const isDone = (consent) => CONSENT_DONE.has(consent?.status);
const nowIso = () => new Date().toISOString();

async function requireConfig(camp) {
  const config = await consentConfigForCamp(camp);
  if (!config.enabled) throw new AppError('Digital consent is not switched on for this programme', 409, 'CONSENT_OFF');
  return config;
}

/** Save these exact values. The store keeps old values over blanks unless each key is named. */
async function saveFields(row, patch) {
  Object.assign(row, patch);
  await row.save({ clearKeys: Object.keys(patch) });
  return row;
}

const linkSecret = () => process.env.EXECUTION_LINK_SECRET || env.jwtAccessSecret || 'tylo-execution-link';

/** Finds the same number again without storing it readable. */
const personKeyFor = (phone) => createHmac('sha256', `camp-consent-person:${linkSecret()}`).update(phone).digest('hex');

/** "Dr. A. Rao" and "A Rao" are the same doctor; two doctors sharing a clinic phone are not. */
const nameKey = (name) => text(name).toLowerCase().replace(/^dr\b\.?/, '').replace(/[^\p{L}\p{N}]/gu, '');

function yearAfter(iso) {
  const date = new Date(iso);
  date.setUTCFullYear(date.getUTCFullYear() + 1);
  return date.toISOString();
}

/** The wording for this person, naming the client whose later camps a doctor's consent covers. */
function consentWording(consent, camp) {
  const company = text(camp.clientName) || 'this company';
  const lines = (list) => list.map((line) => line.replace('{company}', company));
  const wording = CONSENT_TEXT[consent.role];
  return { en: lines(wording.en), hi: lines(wording.hi) };
}

function codeFor(consent) {
  const digest = createHmac('sha256', `camp-consent:${linkSecret()}`).update(`${consent._id}:${consent.round}`).digest();
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

function campLabel(camp) {
  const place = text(camp.clinicName || camp.hospitalName || camp.city) || 'health camp';
  const date = formatWeekdayDate(camp.campDate) || text(camp.campDate);
  return `${place}, ${date}`.replace(/\s+/g, ' ').slice(0, 200);
}

function readMobile(raw, camp) {
  const phone = normalizePhone(raw);
  if (!phone) throw bad('Enter a valid 10-digit mobile number');
  if (phone === normalizePhone(camp.hcwContact)) {
    throw bad('This is your own number. Enter the number of the person giving consent.');
  }
  return phone;
}

function readPaperReason(raw) {
  const reason = text(raw);
  if (!PAPER_REASONS.includes(reason)) throw bad('Choose why a signed paper form is being used');
  return reason;
}

/**
 * Send (or send again) the consent link, or the notice that a yearly consent is being used.
 * A failed send is recorded, not thrown: paper is the fallback, and the office sees a missed notice.
 */
async function sendLink(consent, camp, { status = CONSENT_STATUS.SENT, template = CAMP_CONSENT_TEMPLATE } = {}) {
  const token = mintExecutionToken(16);
  await saveFields(consent, {
    tokenHash: hashExecutionToken(token),
    round: (Number(consent.round) || 0) + 1,
    attempts: 0,
    status,
    ...(status === CONSENT_STATUS.SENT ? { agreedAt: null, validUntil: null } : {}),
    lastSentAt: nowIso(),
    sendError: '',
    messageId: '',
  });
  try {
    const { message, blocked } = await whatsapp.sendMessage({
      actor: { type: 'system' },
      idempotencyKey: `camp-consent:${consent._id}:${consent.round}`,
      to: { phone: unsealExecutionToken(consent.mobileSealed) },
      type: 'template',
      purpose: 'transactional',
      template: { ...template, params: [campLabel(camp), `${primaryClientOrigin()}/consent/${token}`] },
      attestation: { basis: 'requested_by_recipient', evidence: 'Number given to the healthcare worker at the camp' },
      allowExternal: true,
      sourceModule: 'camp-consent',
      sourceRef: String(consent._id),
    });
    consent.messageId = String(message?._id || '');
    if (blocked) consent.sendError = message?.blockedCode || 'BLOCKED';
  } catch (err) {
    console.error('[camp-consent] send failed', err?.code || err?.message);
    consent.sendError = err?.code || 'SEND_FAILED';
  }
  await consent.save();
  return consent;
}

async function createConsent(camp, { role, name = '', mobile = '', patientId = null, familyPhone = false, paperReason = '' }) {
  await keepPatientForm(camp);
  const base = {
    campRefId: String(camp._id), campId: camp.campId || '', role, name, patientId, familyPhone,
    mobileMasked: mobile ? maskPhone(mobile) : '',
    mobileSealed: mobile ? sealExecutionToken(mobile) : '',
    textVersion: CONSENT_TEXT_VERSION,
    ...(role === 'doctor' ? { state: canonicalStateName(camp.state) } : {}),
    ...(role === 'doctor' && mobile ? { clientId: text(camp.clientId), personKey: personKeyFor(mobile) } : {}),
  };
  if (paperReason) {
    return CampOpsConsent.create({ ...base, status: CONSENT_STATUS.PAPER, paperReason, completedAt: nowIso() });
  }
  return sendLink(await CampOpsConsent.create({ ...base, status: CONSENT_STATUS.SENT }), camp);
}

/** This doctor's own consents for one client, given by code (not the camps that reused them). */
async function yearlyConsents({ clientId, personKey, name }) {
  if (!clientId || !personKey || !nameKey(name)) return [];
  const rows = await CampOpsConsent.find({ personKey, clientId, role: 'doctor' });
  return rows.filter((row) => row.status === CONSENT_STATUS.VERIFIED && row.validUntil && !row.withdrawnAt && !row.reusedFromId && nameKey(row.name) === nameKey(name));
}

async function yearlyConsentFor(camp, { name, mobile }) {
  const rows = await yearlyConsents({ clientId: text(camp.clientId), personKey: personKeyFor(mobile), name });
  const now = nowIso();
  return rows
    .filter((row) => row.validUntil > now && row.validUntil.slice(0, 10) >= text(camp.campDate).slice(0, 10))
    .sort((a, b) => b.validUntil.localeCompare(a.validUntil))[0] || null;
}

/** From now on this doctor is asked again at every camp of this client. */
async function stopYearlyConsent(consent) {
  const rows = await yearlyConsents(consent);
  const withdrawnAt = nowIso();
  for (const row of rows) await saveFields(row, { withdrawnAt });
  return rows.length;
}

/** No link or code: the earlier consent counts for this camp too, and the doctor is told. */
async function reuseYearlyConsent(camp, earlier, { name, mobile }) {
  await keepPatientForm(camp);
  const consent = await CampOpsConsent.create({
    campRefId: String(camp._id), campId: camp.campId || '', role: 'doctor', name, state: canonicalStateName(camp.state),
    mobileMasked: maskPhone(mobile), mobileSealed: sealExecutionToken(mobile),
    clientId: earlier.clientId, personKey: earlier.personKey,
    textVersion: earlier.textVersion, textShown: earlier.textShown,
    agreedAt: earlier.agreedAt, validUntil: earlier.validUntil, completedAt: nowIso(),
    reusedFromId: String(earlier._id), reusedFromCampId: earlier.campId || '',
    status: CONSENT_STATUS.ON_RECORD,
  });
  return sendLink(consent, camp, { status: CONSENT_STATUS.ON_RECORD, template: CAMP_CONSENT_NOTICE_TEMPLATE });
}

async function currentCampConsent(camp) {
  const rows = await CampOpsConsent.find({ campRefId: String(camp._id) });
  return rows.find((row) => CAMP_LEVEL_ROLES.includes(row.role) && row.status !== CONSENT_STATUS.REPLACED) || null;
}

async function livePatients(camp) {
  const rows = await CampOpsCampPatient.find({ campRefId: String(camp._id), isDeleted: false });
  return rows.sort((a, b) => a.serial - b.serial);
}

async function ownConsent(camp, consentId) {
  const consent = await CampOpsConsent.findOne({ _id: String(consentId), campRefId: String(camp._id) });
  if (!consent || consent.status === CONSENT_STATUS.REPLACED) throw new AppError('Consent not found', 404, 'NOT_FOUND');
  return consent;
}

async function ownPatient(camp, patientId) {
  const patient = await CampOpsCampPatient.findOne({ _id: String(patientId), campRefId: String(camp._id), isDeleted: false });
  if (!patient) throw new AppError('Patient not found', 404, 'NOT_FOUND');
  return patient;
}

// ── Healthcare worker actions ────────────────────────────────────────────────

export async function requestCampConsent(camp, body = {}) {
  await requireConfig(camp);
  const role = text(body.role);
  if (!CAMP_LEVEL_ROLES.includes(role)) throw bad('Choose Doctor or Others');
  // The doctor is the one on the camp; a typed name is used only if the camp has none.
  const name = ((role === 'doctor' && text(camp.doctorName)) || text(body.name)).slice(0, 120);
  if (!name) throw bad('Enter the name of the person giving consent');
  const paperReason = body.paperReason ? readPaperReason(body.paperReason) : '';
  const mobile = paperReason ? '' : readMobile(body.mobile, camp);

  const existing = await currentCampConsent(camp);
  if (isDone(existing)) throw new AppError('Consent is already recorded for this camp', 409, 'CONSENT_DONE');
  if (existing) {
    existing.status = CONSENT_STATUS.REPLACED;
    await existing.save();
  }
  if (role === 'doctor' && mobile) {
    const earlier = await yearlyConsentFor(camp, { name, mobile });
    if (earlier) return reuseYearlyConsent(camp, earlier, { name, mobile });
  }
  return createConsent(camp, { role, name, mobile, paperReason });
}

export async function resendConsent(camp, consentId) {
  await requireConfig(camp);
  const consent = await ownConsent(camp, consentId);
  if (isDone(consent)) throw new AppError('Consent is already recorded', 409, 'CONSENT_DONE');
  if (consent.status === CONSENT_STATUS.DECLINED) throw new AppError('This person did not agree', 409, 'CONSENT_DECLINED');
  if (consent.round >= MAX_SENDS) throw new AppError('Link already sent 5 times. Use a signed paper form.', 429, 'SEND_LIMIT');
  if (Date.now() - Date.parse(consent.lastSentAt) < RESEND_WAIT_MS) {
    throw new AppError('Wait 30 seconds, then send again', 429, 'SEND_WAIT');
  }
  return sendLink(consent, camp);
}

export async function verifyConsent(camp, consentId, rawCode) {
  await requireConfig(camp);
  const consent = await ownConsent(camp, consentId);
  if (isDone(consent)) return consent;
  if (consent.status === CONSENT_STATUS.DECLINED) throw new AppError('This person did not agree', 409, 'CONSENT_DECLINED');
  const code = text(rawCode);
  if (!/^\d{6}$/.test(code)) throw bad('Enter the 6-digit code');
  if (consent.attempts >= MAX_CODE_ATTEMPTS) {
    throw new AppError('Too many wrong codes. Send a new link.', 429, 'CODE_LOCKED');
  }
  // Count the try before checking it, so parallel guesses cannot share one attempt.
  consent.attempts += 1;
  await consent.save();
  // The code only exists for the person after "I agree", so a match before that is a lucky guess.
  const matches = consent.status === CONSENT_STATUS.AGREED && timingSafeEqual(Buffer.from(code), Buffer.from(codeFor(consent)));
  if (!matches) throw bad('Wrong code. Ask them to tap “I agree” first, then check the code.');
  consent.status = CONSENT_STATUS.VERIFIED;
  consent.completedAt = nowIso();
  await consent.save();
  return consent;
}

export async function markPaperConsent(camp, consentId, reason) {
  await requireConfig(camp);
  const consent = await ownConsent(camp, consentId);
  if (isDone(consent)) throw new AppError('Consent is already recorded', 409, 'CONSENT_DONE');
  if (consent.status === CONSENT_STATUS.DECLINED) throw new AppError('This person did not agree', 409, 'CONSENT_DECLINED');
  return saveFields(consent, {
    paperReason: readPaperReason(reason), status: CONSENT_STATUS.PAPER, completedAt: nowIso(), tokenHash: '',
  });
}

export async function addPatient(camp, body = {}) {
  await requireConfig(camp);
  if (!isDone(await currentCampConsent(camp))) throw new AppError('Record the camp consent first (doctor or others)', 409, 'CAMP_CONSENT_NEEDED');
  const age = Number(body.age);
  if (text(body.age) === '' || !Number.isInteger(age) || age < 0 || age > 120) throw bad('Enter an age from 0 to 120');
  const gender = text(body.gender);
  if (!GENDERS.includes(gender)) throw bad('Choose the patient’s gender');
  const paperReason = body.paperReason ? readPaperReason(body.paperReason) : '';
  const mobile = paperReason ? '' : readMobile(body.mobile, camp);

  const all = await CampOpsCampPatient.find({ campRefId: String(camp._id) });
  if (all.length >= MAX_PATIENTS_PER_CAMP) throw new AppError('This camp has reached its patient limit', 409, 'PATIENT_LIMIT');
  const patient = await CampOpsCampPatient.create({
    campRefId: String(camp._id),
    campId: camp.campId || '',
    serial: all.reduce((max, row) => Math.max(max, Number(row.serial) || 0), 0) + 1,
    age,
    gender,
  });
  // Under 18, a parent or guardian agrees on their own phone.
  const consent = await createConsent(camp, {
    role: 'patient', patientId: String(patient._id), mobile, paperReason, familyPhone: age < 18 || body.familyPhone === true,
  });
  patient.consentId = String(consent._id);
  await patient.save();
  return patient;
}

export async function savePatientTests(camp, patientId, values = {}) {
  const { testFields } = await requireConfig(camp);
  const patient = await ownPatient(camp, patientId);
  if (!isDone(await ownConsent(camp, patient.consentId))) {
    throw new AppError('Record the patient’s consent before test values', 409, 'PATIENT_CONSENT_NEEDED');
  }
  const input = values && typeof values === 'object' && !Array.isArray(values) ? values : {};
  const clean = applyFormatsToValues(testFields, input);
  const errors = validateFormMasterValues(testFields, clean);
  if (errors.length) throw bad(errors[0]);
  return saveFields(patient, { tests: buildFormResponses(testFields, clean), testedAt: nowIso() });
}

async function deleteReportFile(report) {
  const key = text(report?.url).replace(/^\/uploads\//, '');
  if (key) await deleteLocalUpload(key).catch((err) => console.warn(`[camp] test report not deleted: ${err?.message || err}`));
}

/** Stops an upload before any file is written: the patient must be on this camp and have agreed. */
export async function assertReportAllowed(camp, patientId) {
  const { testReport } = await requireConfig(camp);
  if (testReport === 'off') throw new AppError('This programme does not collect test reports', 409, 'TEST_REPORT_OFF');
  const patient = await ownPatient(camp, patientId);
  if (!isDone(await ownConsent(camp, patient.consentId))) {
    throw new AppError('Record the patient’s consent before adding the test report', 409, 'PATIENT_CONSENT_NEEDED');
  }
  return patient;
}

/** One report per patient; a new one replaces the old. */
export async function savePatientReport(camp, patientId, file) {
  const patient = await assertReportAllowed(camp, patientId);
  const old = patient.report;
  await saveFields(patient, { report: { url: `/uploads/${file.objectKey}`, mimeType: file.mimetype, uploadedAt: nowIso() } });
  await deleteReportFile(old);
  return patient;
}

export async function removePatientReport(camp, patientId) {
  await requireConfig(camp);
  const patient = await ownPatient(camp, patientId);
  const old = patient.report;
  await saveFields(patient, { report: null });
  await deleteReportFile(old);
  return patient;
}

/** Remove a patient entry; the health data, report and phone number go with it, only the serial stays. */
export async function removePatient(camp, patientId) {
  await requireConfig(camp);
  const patient = await ownPatient(camp, patientId);
  const { report } = patient;
  await saveFields(patient, { isDeleted: true, deletedAt: nowIso(), age: null, gender: '', tests: [], report: null });
  await deleteReportFile(report);
  const consent = await CampOpsConsent.findOne({ _id: String(patient.consentId || '') });
  if (consent) {
    await saveFields(consent, { status: CONSENT_STATUS.REPLACED, mobileSealed: '', mobileMasked: '', tokenHash: '' });
  }
  return patient;
}

// ── What each side may see ───────────────────────────────────────────────────

async function deliveryState(consent) {
  if (![CONSENT_STATUS.SENT, CONSENT_STATUS.ON_RECORD].includes(consent.status)) return '';
  if (consent.sendError) return 'failed';
  const message = consent.messageId ? await whatsapp.getMessage(consent.messageId) : null;
  return ['failed', 'blocked', 'cancelled'].includes(message?.status) ? 'failed' : 'sent';
}

async function consentView(consent) {
  if (!consent) return null;
  return {
    id: String(consent._id),
    role: consent.role,
    name: consent.name || '',
    mobileMasked: consent.mobileMasked || '',
    familyPhone: consent.familyPhone === true,
    // "agreed" is not passed on: the worker must hear the code from the person.
    status: consent.status === CONSENT_STATUS.AGREED ? CONSENT_STATUS.SENT : consent.status,
    delivery: await deliveryState(consent),
    codeLocked: consent.attempts >= MAX_CODE_ATTEMPTS,
    paperReason: consent.paperReason || '',
    completedAt: consent.completedAt || null,
    // Yearly consent, once it counts: dates as people read them.
    ...(isDone(consent) && consent.validUntil ? { agreedOn: formatDate(consent.agreedAt), validTill: formatDate(consent.validUntil) } : {}),
  };
}

async function patientViews(camp, config = null) {
  const { testReport } = config || await consentConfigForCamp(camp);
  const [patients, consents] = await Promise.all([
    livePatients(camp),
    CampOpsConsent.find({ campRefId: String(camp._id), role: 'patient' }),
  ]);
  const byId = new Map(consents.map((row) => [String(row._id), row]));
  return Promise.all(patients.map(async (patient) => {
    const consent = byId.get(String(patient.consentId));
    return {
      id: String(patient._id),
      serial: patient.serial,
      age: patient.age,
      gender: patient.gender,
      tests: patient.tests || [],
      // Short-lived link; only the worker's own page and the Admin patient list get it.
      report: patient.report?.url ? { url: toSignedUploadUrl(patient.report.url), uploadedAt: patient.report.uploadedAt } : null,
      tested: Boolean(patient.testedAt),
      complete: isDone(consent) && Boolean(patient.testedAt) && (testReport !== 'required' || Boolean(patient.report?.url)),
      consent: await consentView(consent),
    };
  }));
}

/** Block for the HCW page. `{ enabled: false }` keeps the page exactly as it was. */
export async function fieldConsentContext(camp) {
  const config = await consentConfigForCamp(camp);
  if (!config.enabled) return { enabled: false };
  return {
    enabled: true,
    testFields: config.testFields,
    testReport: config.testReport,
    paperReasons: PAPER_REASONS,
    genders: GENDERS,
    campConsent: await consentView(await currentCampConsent(camp)),
    patients: await patientViews(camp, config),
  };
}

/** Patients Screened comes from the entries, not from a typed number. */
export async function syncPatientCount(camp) {
  const count = (await livePatients(camp)).filter((patient) => patient.testedAt).length;
  camp.actualPatients = count;
  camp.patientsCount = count;
  return count;
}

export function consentSubmitBlockers(context) {
  if (!context?.enabled) return [];
  const blockers = [];
  if (!CONSENT_DONE.has(context.campConsent?.status)) blockers.push('Record the camp consent (doctor or others)');
  const open = context.patients.filter((patient) => !patient.complete);
  if (open.length) blockers.push(`Finish or remove ${open.length === 1 ? 'patient' : 'patients'} ${open.map((p) => p.serial).join(', ')}`);
  return blockers;
}

/** Staff summary: counts and how consent was taken, no patient details. */
export async function staffConsentSummary(camp) {
  const context = await fieldConsentContext(camp);
  const row = await currentCampConsent(camp);
  const [campConsent, patients] = context.enabled
    ? [context.campConsent, context.patients]
    : [await consentView(row), await patientViews(camp)];
  // Many patients on one phone can mean the codes were not the patients' own.
  const phones = new Map();
  for (const row of await CampOpsConsent.find({ campRefId: String(camp._id), role: 'patient' })) {
    const phone = unsealExecutionToken(row.mobileSealed);
    if (phone) phones.set(phone, (phones.get(phone) || 0) + 1);
  }
  return {
    enabled: context.enabled,
    campId: camp.campId || '',
    campConsent: campConsent && {
      ...campConsent,
      ...(row?.reusedFromCampId ? { fromCampId: row.reusedFromCampId } : {}),
      yearly: Boolean(row && (await yearlyConsents(row)).length),
    },
    patients: {
      total: patients.length,
      complete: patients.filter((p) => p.complete).length,
      byCode: patients.filter((p) => p.consent?.status === CONSENT_STATUS.VERIFIED).length,
      byPaper: patients.filter((p) => p.consent?.status === CONSENT_STATUS.PAPER).length,
      declined: patients.filter((p) => p.consent?.status === CONSENT_STATUS.DECLINED).length,
      mostOnOnePhone: Math.max(0, ...phones.values()),
    },
  };
}

/** The doctor told the camp team to stop: later camps ask again. Camps already recorded stay as they are. */
export async function staffStopYearlyConsent(camp) {
  const consent = await currentCampConsent(camp);
  if (!consent || !await stopYearlyConsent(consent)) throw new AppError('There is no yearly consent to stop', 409, 'NO_YEARLY_CONSENT');
}

export const staffPatientList = (camp) => patientViews(camp);

// ── The person giving consent ────────────────────────────────────────────────

async function consentByToken(rawToken) {
  const tokenHash = hashExecutionToken(rawToken);
  const consent = tokenHash ? await CampOpsConsent.findOne({ tokenHash }) : null;
  const camp = consent && consent.status !== CONSENT_STATUS.REPLACED
    ? await CampOpsCamp.findOne({ _id: consent.campRefId, isDeleted: false })
    : null;
  if (!camp) throw new AppError('This consent link is not active. Ask the camp team to send it again.', 404, 'LINK_INVALID');
  return { consent, camp };
}

const hasEnded = (camp) => isExecutionInviteExpiredForCamp(camp) || camp.executorFormStatus === 'submitted' || ['cancelled', 'rejected'].includes(camp.status);

function assertOpen(consent, camp) {
  if (hasEnded(camp)) {
    throw new AppError('This camp has ended, so consent can no longer be given', 410, 'LINK_EXPIRED');
  }
  if (isDone(consent)) throw new AppError('Your consent is already recorded', 409, 'CONSENT_DONE');
}

async function publicConsentView(consent, camp) {
  const yearly = isDone(consent) && (await yearlyConsents(consent)).length > 0;
  return {
    role: consent.role,
    name: consent.name || '',
    familyPhone: consent.familyPhone === true,
    status: consent.status,
    text: consentWording(consent, camp),
    // Set while a yearly consent is active, so the page can offer to stop it.
    ...(yearly ? { yearly: { company: text(camp.clientName), agreedOn: formatDate(consent.agreedAt), validTill: formatDate(consent.validUntil) } } : {}),
    camp: {
      clinic: text(camp.clinicName || camp.hospitalName),
      doctorName: text(camp.doctorName),
      city: text(camp.city),
      date: formatWeekdayDate(camp.campDate) || text(camp.campDate),
    },
    ended: hasEnded(camp),
    code: consent.status === CONSENT_STATUS.AGREED ? codeFor(consent) : '',
  };
}

export async function openConsent(rawToken) {
  const { consent, camp } = await consentByToken(rawToken);
  if (!isDone(consent)) assertOpen(consent, camp);
  return publicConsentView(consent, camp);
}

export async function answerConsent(rawToken, agree, { ip = '', userAgent = '' } = {}) {
  const { consent, camp } = await consentByToken(rawToken);
  assertOpen(consent, camp);
  const answeredAt = nowIso();
  await saveFields(consent, {
    status: agree ? CONSENT_STATUS.AGREED : CONSENT_STATUS.DECLINED,
    answeredAt,
    agreedAt: agree ? answeredAt : null,
    // Exactly what this person was shown, in case the wording changes later.
    textVersion: CONSENT_TEXT_VERSION,
    textShown: consentWording(consent, camp),
    // Counts for later camps only once the code is confirmed at this one.
    validUntil: agree && consent.role === 'doctor' ? yearAfter(answeredAt) : null,
    answeredFrom: { ip: text(ip).slice(0, 64), userAgent: text(userAgent).slice(0, 300) },
  });
  // A doctor who now says no is not covered by an earlier yes either.
  if (!agree && consent.role === 'doctor') await stopYearlyConsent(consent);
  return { consent, camp, view: await publicConsentView(consent, camp) };
}

/**
 * The doctor stops the yearly consent from any of their links, even after the camp.
 * If this camp was relying on it and is still running, the worker has to ask someone again.
 */
export async function withdrawConsent(rawToken) {
  const { consent, camp } = await consentByToken(rawToken);
  if (!isDone(consent) || !await stopYearlyConsent(consent)) throw new AppError('There is no yearly consent to stop', 409, 'NO_YEARLY_CONSENT');
  if (consent.status === CONSENT_STATUS.ON_RECORD && !hasEnded(camp)) {
    await saveFields(consent, { status: CONSENT_STATUS.DECLINED, answeredAt: nowIso(), completedAt: null });
  }
  return { consent, camp, view: { ...await publicConsentView(consent, camp), stopped: true } };
}
