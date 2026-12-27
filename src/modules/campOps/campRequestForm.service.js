import { createHmac } from 'crypto';
import { AppError } from '../../utils/helpers.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { env } from '../../config/env.js';
import { getDoctorNameFormatError } from '../../utils/textFormat.js';
import { GeoCity, GeoDistrict, GeoPinCode, GeoState } from '../geo/geo.model.js';
import { enrichPinRecords } from '../geo/pinCode.service.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from './campOps.model.js';
import { CAMP_OPS_SOURCES, normalizeCampName } from './campOps.constants.js';
import {
  trimStr,
  formatCampTextPayload,
  resolveCampSchedule,
  parseLocalDateInput,
  generateCampId,
  captureSubmissionTracking,
} from './campOps.helpers.js';
import { CONTACT_LEVEL_IMPORT_FIELDS, resolveContactPersonFields } from './campContactPersons.js';
import { parsePasteImportFile } from './pasteImport.service.js';
import { mapRows } from './communications/utils/importMapper.js';
import { normalizePasteStartTime } from './pasteTimeNormalize.js';
import { enrichPasteLocationFromPin } from './manualPaste.enrich.js';
import { importAppError } from '../../utils/importErrors.js';
import { MAX_IMPORT_ROWS } from '../../utils/spreadsheetLimits.js';
import { lifecyclePayloadFromBody } from './campOps.lifecycle.js';
import {
  parseCampDurationToHours,
  resolveClientMasterPricingForCamp,
} from './campOps.clientMasterPricing.js';
import { assertRequestStageComplete } from './campOps.requestValidation.js';
import { assertHistoricalCampDatesAllowed, assertRequestDateNotFuture, localTodayIso } from './campDatePolicy.js';
import {
  createCampEnsuringNoDuplicate,
  CampDuplicateError,
} from './campDuplicate.js';
import { notifyCampCreates } from './campOps.notifications.js';
import {
  EXECUTION_INVITE_TOKEN_LENGTH,
  hashExecutionToken,
} from './campExecute.service.js';
import { FormMaster } from '../forms/form.model.js';
import {
  applyFormatsToValues,
  buildFormResponses,
  extraFormFields,
  getFormMasterCampDateErrors,
  normalizeFormSettings,
  UPLOAD_FIELD_TYPES,
  validateFormMasterValues,
} from '../forms/formFieldRuntime.js';
import { assertAdvanceBookingAllowed, resolveBookingNoticeHours } from './campAdvanceBooking.js';

/** Same alphabet as execution invite tokens — URL-safe, unambiguous. */
const PROGRAM_LINK_TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/**
 * Stable public form token for a program + link version.
 * Copy always derives the same value for the same version (no random remint).
 */
export function stableProgramRequestToken(masterId, version = 1) {
  const id = trimStr(masterId);
  const ver = Math.max(1, Number(version) || 1);
  const secret = String(env.jwtAccessSecret || env.jwtRefreshSecret || 'tylo-program-link');
  const digest = createHmac('sha256', secret)
    .update(`camp-request-form:${id}:v${ver}`)
    .digest();
  const size = EXECUTION_INVITE_TOKEN_LENGTH;
  let token = '';
  for (let i = 0; i < size; i += 1) {
    token += PROGRAM_LINK_TOKEN_ALPHABET[digest[i] % PROGRAM_LINK_TOKEN_ALPHABET.length];
  }
  return token;
}

export const PROGRAM_REQUEST_FORM_SOURCE = 'program_form';
export const PROGRAM_REQUEST_NOT_FOUND_MESSAGE = 'This camp request form is not available';

/** Public form columns — Client / Division / Method stay locked from the program token. */
export const PROGRAM_FORM_SAMPLE_FIELDS = [
  { key: 'doctorName', label: 'Doctor Name', required: true },
  { key: 'doctorCode', label: 'Legacy Code', required: true },
  { key: 'speciality', label: 'Specialty', required: true },
  { key: 'campDate', label: 'Camp Date', required: true },
  { key: 'startTime', label: 'Camp Start Time', required: true },
  { key: 'endTime', label: 'Camp End Time', required: true },
  { key: 'campAddress', label: 'Camp / Clinic Address', required: true },
  { key: 'pincode', label: 'PIN Code', required: true },
  { key: 'contactPersonLevel', label: 'Contact Person Level', required: true },
  { key: 'fieldPersonName', label: 'Contact Person Name', required: true },
  { key: 'fieldPersonPhone', label: 'Contact Person Number', required: true },
  { key: 'hq', label: 'HQ (Headquarter)', required: true },
  { key: 'expectedPatients', label: 'Expected Patients', required: true },
  { key: 'remarks', label: 'Remarks', required: true },
];

export const PROGRAM_FORM_SAMPLE_ROWS = [
  [
    'Anita Sharma',
    'D001',
    'General Practitioner',
    '15-11-2026',
    '09:00',
    '13:00',
    '12 Main Street',
    '400001',
    'Territory Manager',
    'Rep One',
    '9999999999',
    'Mumbai',
    '40',
    'Morning screening camp',
  ],
  [
    'Rajesh Patel',
    'D002',
    'Orthopedics',
    '16-11-2026',
    '10:00',
    '14:00',
    '45 Park Avenue',
    '411001',
    'Area Manager',
    'Lead Two',
    '9888888888',
    'Pune',
    '30',
    '',
  ],
  [
    'Suresh Kumar',
    'D003',
    'Cardiology',
    '17-11-2026',
    '09:30',
    '13:30',
    '88 MG Road',
    '560001',
    'Regional Manager',
    'Manager Three',
    '9777777777',
    'Bengaluru',
    '50',
    'BMD camp',
  ],
  [
    'Pooja Verma',
    'D004',
    'Diabetology',
    '18-11-2026',
    '10:00',
    '14:00',
    '23 Connaught Place',
    '110001',
    'Territory Manager',
    'Rep Four',
    '9666666666',
    'New Delhi',
    '35',
    '',
  ],
  [
    'Venkatesh Iyer',
    'D005',
    'Endocrinology',
    '19-11-2026',
    '09:00',
    '13:00',
    '56 Anna Salai',
    '600001',
    'Zonal Manager',
    'Lead Five',
    '9555555555',
    'Chennai',
    '45',
    '',
  ],
];

export const PROGRAM_FORM_SAMPLE_ROW = PROGRAM_FORM_SAMPLE_ROWS[0];

export const PROGRAM_FORM_IMPORT_KEYS = [
  ...new Set([
    ...PROGRAM_FORM_SAMPLE_FIELDS.map((field) => field.key),
    'city',
    'state',
    'district',
    ...CONTACT_LEVEL_IMPORT_FIELDS.flatMap((field) => [field.nameKey, field.phoneKey]),
  ]),
];

function publicGeoRow(row) {
  if (!row) return null;
  const o = row.toObject ? row.toObject() : { ...row };
  return {
    _id: o._id,
    name: o.name || '',
    stateId: o.stateId || '',
    districtId: o.districtId || '',
  };
}

export function sanitizeProgramRequestBody(body, { client, master } = {}) {
  const src = body && typeof body === 'object' ? body : {};
  return {
    requestDate: src.requestDate,
    campDate: src.campDate,
    startTime: src.startTime,
    endTime: src.endTime,
    durationHours: src.durationHours,
    doctorName: src.doctorName,
    doctorCode: src.doctorCode,
    speciality: src.speciality,
    campAddress: src.campAddress,
    googlePlaceId: src.googlePlaceId,
    addressManualEntry: src.addressManualEntry !== false,
    city: src.city,
    cityId: src.cityId,
    state: src.state,
    stateId: src.stateId,
    district: src.district,
    districtId: src.districtId,
    pincode: src.pincode,
    zone: src.zone,
    hq: src.hq,
    latitude: src.latitude,
    longitude: src.longitude,
    expectedPatients: src.expectedPatients,
    contactPersons: src.contactPersons,
    contactPersonLevel: src.contactPersonLevel,
    fieldPersonName: src.fieldPersonName,
    fieldPersonPhone: src.fieldPersonPhone,
    remarks: src.remarks,
    clientId: client?._id ?? null,
    clientName: client?.name || '',
    campaignType: trimStr(master?.programName),
    campaignName: normalizeCampName(master?.campName || 'BMD'),
    source: PROGRAM_REQUEST_FORM_SOURCE,
    lifecycleStage: 'request',
  };
}

/** Fields the public request form always has; any other Form Master field is an extra field. */
export const PROGRAM_FORM_STANDARD_KEYS = Object.freeze([
  ...Object.keys(sanitizeProgramRequestBody({})),
  'contactPersonName',
  'contactPersonPhone',
  'campSlot',
]);

/** Extra fields the public form can show: upload types need a file and are left out. */
export function programFormExtraFields(form) {
  return extraFormFields(form?.fields, PROGRAM_FORM_STANDARD_KEYS)
    .filter((field) => !UPLOAD_FIELD_TYPES.has(field.type));
}

/** Form fields checked on a public request (upload-type extra fields cannot be filled there). */
function programFormRuleFields(form, { relaxExtraRequired = false } = {}) {
  const standard = new Set(PROGRAM_FORM_STANDARD_KEYS);
  return (Array.isArray(form?.fields) ? form.fields : [])
    .filter((field) => standard.has(field.key) || !UPLOAD_FIELD_TYPES.has(field.type))
    .map((field) => (relaxExtraRequired && !standard.has(field.key) ? { ...field, required: false } : field));
}

export function publicProgramRequestContext(master, client, form = null) {
  const formMasterId = trimStr(master?.formMasterId);
  const settings = form
    ? normalizeFormSettings(form.settings, form.category)
    : normalizeFormSettings({}, 'PUBLIC_CAMP_REQUEST');
  return {
    clientId: client?._id || master?.clientId || '',
    clientName: client?.name || master?.clientName || '',
    clientCode: client?.code || '',
    programName: trimStr(master?.programName),
    campName: normalizeCampName(master?.campName || 'BMD'),
    campDuration: trimStr(master?.campDuration),
    campType: trimStr(master?.campType),
    ...programBookingNotice(master),
    formMasterId: formMasterId || '',
    form: form
      ? {
          _id: form._id,
          name: form.name,
          code: form.code,
          category: form.category,
          description: form.description,
          fields: Array.isArray(form.fields) ? form.fields : [],
          extraFieldKeys: programFormExtraFields(form).map((field) => field.key),
          settings,
        }
      : null,
    formSettings: settings,
  };
}

async function loadLinkedFormMaster(master) {
  const formMasterId = trimStr(master?.formMasterId);
  if (!formMasterId) return null;
  return FormMaster.findOne({
    _id: formMasterId,
    isDeleted: false,
    isActive: true,
  });
}

function enforceFormMasterOnBody(form, body = {}, { relaxExtraRequired = false } = {}) {
  if (!form) return body;
  const settings = normalizeFormSettings(form.settings, form.category);
  const fields = programFormRuleFields(form, { relaxExtraRequired });
  let next = { ...body };
  if (settings.enforceFieldRules) {
    next = applyFormatsToValues(fields, next);
    const fieldErrors = validateFormMasterValues(fields, next);
    if (fieldErrors.length) {
      throw new AppError(fieldErrors[0], 400, 'VALIDATION_ERROR');
    }
  }
  const dateErrors = getFormMasterCampDateErrors(next);
  if (dateErrors.length) {
    throw new AppError(dateErrors[0], 400, 'VALIDATION_ERROR');
  }
  return next;
}

/** Programme Booking Notice (Client configuration > SPOC & Communication). */
export function programBookingNotice(master) {
  const text = trimStr(master?.requestTimeline);
  return { bookingNotice: text, bookingNoticeHours: resolveBookingNoticeHours(text) };
}

function assertPublicAdvanceBooking(body = {}, master = null) {
  assertAdvanceBookingAllowed({
    campDate: body.campDate,
    startTime: body.startTime,
    requestDate: body.requestDate,
    requestTime: body.requestTime,
  }, new Date(), { requiredHours: programBookingNotice(master).bookingNoticeHours });
}

export function programRequestFormUrl(token) {
  const path = `/c/${token}`;
  // CLIENT_ORIGIN may be a comma-separated CORS allowlist — never interpolate the raw list.
  const origin = primaryClientOrigin();
  return {
    path,
    url: origin ? `${origin}${path}` : path,
  };
}

export async function resolveProgramByRequestToken(rawToken) {
  const hash = hashExecutionToken(rawToken);
  if (!hash) {
    throw new AppError(PROGRAM_REQUEST_NOT_FOUND_MESSAGE, 404, 'NOT_FOUND');
  }
  const master = await CampOpsClientMaster.findOne({
    requestFormTokenHash: hash,
    isDeleted: false,
  });
  if (!master || master.isActive === false) {
    throw new AppError(PROGRAM_REQUEST_NOT_FOUND_MESSAGE, 404, 'NOT_FOUND');
  }
  const client = master.clientId
    ? await CampOpsClient.findOne({ _id: master.clientId, isDeleted: false })
    : null;
  if (!client) {
    throw new AppError(PROGRAM_REQUEST_NOT_FOUND_MESSAGE, 404, 'NOT_FOUND');
  }
  return { master, client };
}

export async function createOrRefreshProgramRequestLink(master, actor = {}, options = {}) {
  const programName = trimStr(master?.programName);
  const campName = trimStr(master?.campName);
  const replace = options.replace === true;
  if (!programName || !campName) {
    throw new AppError(
      'Save Division / Therapy and Method before copying the request form link',
      400,
      'VALIDATION_ERROR',
    );
  }
  if (master.isActive === false) {
    throw new AppError(
      'Activate this program before copying the request form link',
      400,
      'VALIDATION_ERROR',
    );
  }

  const masterId = trimStr(master?._id || master?.id);
  if (!masterId) {
    throw new AppError('Could not create camp request form link', 500, 'LINK_MINT_FAILED');
  }

  // Always reload so Copy never remints from a stale in-memory row.
  const row = (await CampOpsClientMaster.findOne({ _id: masterId, isDeleted: false })) || master;
  const existingToken = trimStr(row.requestFormToken);
  const existingHash = trimStr(row.requestFormTokenHash);
  const currentVersion = Math.max(1, Number(row.requestFormLinkVersion) || 1);

  // Copy: keep the already-issued token forever (do not mint a new random URL).
  if (!replace && existingToken) {
    const hash = hashExecutionToken(existingToken) || existingHash;
    if (hash && hash !== existingHash) {
      row.requestFormTokenHash = hash;
      if (actor?.id || actor?._id) row.updatedById = actor.id || actor._id;
      await row.save();
    }
    const links = programRequestFormUrl(existingToken);
    return {
      token: existingToken,
      ...links,
      createdAt: row.requestFormTokenCreatedAt || '',
      reused: true,
      replaced: false,
    };
  }

  const nextVersion = replace ? currentVersion + 1 : currentVersion;
  // Stable versioned token — same program + version always yields the same public URL.
  const token = stableProgramRequestToken(masterId, nextVersion);
  const hash = hashExecutionToken(token);
  if (!token || !hash) {
    throw new AppError('Could not create camp request form link', 500, 'LINK_MINT_FAILED');
  }

  const hadExistingLink = Boolean(existingToken || existingHash);

  row.requestFormToken = token;
  row.requestFormTokenHash = hash;
  row.requestFormLinkVersion = nextVersion;
  if (!row.requestFormTokenCreatedAt || replace) {
    row.requestFormTokenCreatedAt = new Date().toISOString();
  }
  if (actor?.id || actor?._id) {
    row.updatedById = actor.id || actor._id;
  }
  await row.save();

  const links = programRequestFormUrl(token);
  return {
    token,
    ...links,
    createdAt: row.requestFormTokenCreatedAt,
    // First bind of a stable version is not a "reuse"; later Copy hits the early return.
    reused: false,
    replaced: Boolean(replace && hadExistingLink),
  };
}

function assertRawDoctorName(body = {}) {
  if (body.doctorName === undefined || body.doctorName === null) return;
  const error = getDoctorNameFormatError(trimStr(body.doctorName));
  if (error) throw new AppError(error, 400, 'VALIDATION_ERROR');
}

function buildCampFromProgramForm(safeBody, client, pricing) {
  const clientMasterDurationHours = parseCampDurationToHours(pricing?.campDuration);
  const schedule = resolveCampSchedule({
    startTime: safeBody.startTime,
    endTime: safeBody.endTime || '',
    durationHours: safeBody.durationHours ?? (clientMasterDurationHours || 4),
    defaultStartTime: '',
  });
  const campDate = parseLocalDateInput(safeBody.campDate) || trimStr(safeBody.campDate);
  if (!campDate) throw new AppError('Camp date is required', 400, 'VALIDATION_ERROR');
  const campAddress = trimStr(safeBody.campAddress);
  const latRaw = safeBody.latitude;
  const lngRaw = safeBody.longitude;

  const payload = formatCampTextPayload({
    clientId: client._id,
    clientName: client.name,
    campaignId: null,
    campaignName: normalizeCampName(safeBody.campaignName || 'BMD'),
    campaignType: trimStr(safeBody.campaignType),
    doctorName: trimStr(safeBody.doctorName),
    doctorCode: trimStr(safeBody.doctorCode),
    scCode: '',
    mslNo: '',
    speciality: trimStr(safeBody.speciality),
    hospitalName: '',
    clinicName: '',
    campAddress,
    googlePlaceId: trimStr(safeBody.googlePlaceId),
    addressManualEntry: safeBody.addressManualEntry !== false,
    city: trimStr(safeBody.city),
    state: trimStr(safeBody.state),
    district: trimStr(safeBody.district),
    pincode: trimStr(safeBody.pincode),
    latitude: latRaw !== undefined && latRaw !== '' ? Number(latRaw) : null,
    longitude: lngRaw !== undefined && lngRaw !== '' ? Number(lngRaw) : null,
    campDate,
    ...schedule,
    expectedPatients: Math.max(0, Number(safeBody.expectedPatients ?? 0) || 0),
    actualPatients: 0,
    ...resolveContactPersonFields(safeBody, null),
    source: CAMP_OPS_SOURCES.includes(PROGRAM_REQUEST_FORM_SOURCE)
      ? PROGRAM_REQUEST_FORM_SOURCE
      : 'dashboard',
    remarks: trimStr(safeBody.remarks),
    ...lifecyclePayloadFromBody(safeBody, null, { pricing, allowExplicitExecutionStatus: false }),
  });

  payload.source = PROGRAM_REQUEST_FORM_SOURCE;
  payload.lifecycleStage = 'request';
  payload.clientId = client._id;
  payload.clientName = client.name;
  payload.campaignType = trimStr(safeBody.campaignType);
  payload.campaignName = normalizeCampName(safeBody.campaignName || 'BMD');
  return payload;
}

export function isBlankProgramFormRow(row = {}) {
  return PROGRAM_FORM_IMPORT_KEYS.every((key) => !trimStr(row[key]));
}

export function missingProgramFormImportColumns(mapping = {}) {
  const missing = [];
  const contactKeys = new Set(['contactPersonLevel', 'fieldPersonName', 'fieldPersonPhone']);
  for (const field of PROGRAM_FORM_SAMPLE_FIELDS) {
    if (!field.required || contactKeys.has(field.key)) continue;
    if (!mapping[field.key]) missing.push(field.label);
  }
  const hasFormContact = mapping.fieldPersonName && mapping.fieldPersonPhone;
  const hasLevelContact = CONTACT_LEVEL_IMPORT_FIELDS.some(
    (field) => mapping[field.nameKey] && mapping[field.phoneKey],
  );
  if (!hasFormContact && !hasLevelContact) {
    missing.push('Contact Person Name', 'Contact Person Number');
  }
  return missing;
}

export function normalizeProgramFormImportRow(row = {}) {
  const rawPin = String(row.pincode ?? '').trim();
  const cleanPin = rawPin.replace(/\D/g, '').slice(0, 6);
  return {
    ...row,
    pincode: cleanPin || rawPin,
    campDate: parseLocalDateInput(row.campDate) || trimStr(row.campDate),
    startTime: normalizePasteStartTime(row.startTime) || trimStr(row.startTime),
    endTime: normalizePasteStartTime(row.endTime) || trimStr(row.endTime),
    expectedPatients: trimStr(row.expectedPatients),
  };
}

async function createProgramCampFromBody(master, client, body = {}, form = null, { fromFile = false } = {}) {
  const linkedForm = form || (await loadLinkedFormMaster(master));
  // Excel rows have only the standard columns, so extra fields are optional there.
  const enforcedBody = enforceFormMasterOnBody(linkedForm, body, { relaxExtraRequired: fromFile });
  const formResponses = linkedForm ? buildFormResponses(programFormExtraFields(linkedForm), enforcedBody) : [];
  const safeBody = sanitizeProgramRequestBody(enforcedBody, { client, master });
  assertRawDoctorName(safeBody);

  const cleanPin = String(safeBody.pincode || '').replace(/\D/g, '').slice(0, 6);
  if (!/^\d{6}$/.test(cleanPin)) {
    throw new AppError('Valid 6-digit PIN code is required', 400, 'VALIDATION_ERROR');
  }
  safeBody.pincode = cleanPin;

  if (!safeBody.city || !safeBody.state || !safeBody.district) {
    try {
      const enriched = await enrichPasteLocationFromPin(safeBody);
      if (enriched?.row) {
        if (!safeBody.city && enriched.row.city && enriched.row.city !== 'Not Provided') {
          safeBody.city = enriched.row.city;
        }
        if (!safeBody.state && enriched.row.state && enriched.row.state !== 'Not Provided') {
          safeBody.state = enriched.row.state;
        }
        if (!safeBody.district && enriched.row.district && enriched.row.district !== 'Not Provided') {
          safeBody.district = enriched.row.district;
        }
        if (!safeBody.zone && enriched.row.zone && enriched.row.zone !== 'Not Provided') {
          safeBody.zone = enriched.row.zone;
        }
      }
    } catch {
      /* ignore location enrichment errors */
    }
  }

  let pricing = null;
  try {
    pricing = await resolveClientMasterPricingForCamp(client._id, {
      campaignType: safeBody.campaignType,
      campaignName: safeBody.campaignName,
      clientName: client.name,
    });
  } catch {
    pricing = null;
  }

  const payload = buildCampFromProgramForm(safeBody, client, pricing);
  if (formResponses.length) payload.formResponses = formResponses;
  // The public endpoint owns the request date. Client-provided values cannot
  // backdate or forward-date manual or bulk submissions.
  const requestDate = localTodayIso();
  payload.requestDate = requestDate;
  try {
    assertRequestStageComplete({
      ...payload,
      clientId: client._id,
      clientName: client.name,
    }, { skipLocation: true, requireAllFields: true });
  } catch (err) {
    throw new AppError(err.message || 'Complete all request stage fields', 400, 'VALIDATION_ERROR');
  }

  assertHistoricalCampDatesAllowed(null, [], {
    campDate: payload.campDate,
    requestDate,
  });
  assertRequestDateNotFuture(requestDate);
  assertPublicAdvanceBooking({
    campDate: payload.campDate,
    startTime: payload.startTime,
    requestDate,
  }, master);

  const tracking = captureSubmissionTracking();
  let camp;
  try {
    camp = await createCampEnsuringNoDuplicate(CampOpsCamp, {
      ...payload,
      campId: await generateCampId(payload.campDate),
      status: 'pending_review',
      lifecycleStage: 'request',
      requestDate,
      createdById: null,
      createdByEmail: 'program-form',
      requestReviewStatus: 'review_pending',
      bulkBooking: fromFile,
      ...tracking,
    }, {
      client,
      row: {
        clientName: client.name,
        doctorName: payload.doctorName,
        campaignType: payload.campaignType,
        campDate: payload.campDate,
        startTime: payload.startTime,
      },
    });
  } catch (err) {
    if (err instanceof CampDuplicateError) {
      throw new AppError(err.message, 409, 'DUPLICATE_CAMP');
    }
    throw err;
  }

  await notifyCampCreates([camp], null, {
    fallbackSubjectId: master.updatedById || master.createdById || null,
  });

  return camp;
}

export async function submitProgramCampRequest(rawToken, body = {}) {
  const { master, client } = await resolveProgramByRequestToken(rawToken);
  const form = await loadLinkedFormMaster(master);
  return createProgramCampFromBody(master, client, body, form);
}

export async function importProgramFormFile(rawToken, file) {
  const { master, client } = await resolveProgramByRequestToken(rawToken);
  const form = await loadLinkedFormMaster(master);
  const settings = normalizeFormSettings(form?.settings, form?.category || 'PUBLIC_CAMP_REQUEST');
  if (settings.allowExcelUpload === false) {
    throw new AppError('Excel / bulk upload is disabled for this form', 403, 'FORBIDDEN');
  }
  const parsed = await parsePasteImportFile(file, { fieldKeys: PROGRAM_FORM_IMPORT_KEYS });
  if (!parsed.rows?.length) {
    throw importAppError('NO_DATA_ROWS');
  }
  if (parsed.rows.length > MAX_IMPORT_ROWS) {
    throw importAppError('TOO_MANY_ROWS');
  }

  const missing = missingProgramFormImportColumns(parsed.mapping || {});
  if (missing.length) {
    throw new AppError(
      `The file is missing required columns: ${missing.join(', ')}. Download the sample template and try again.`,
      400,
      'VALIDATION_ERROR',
    );
  }

  const mappedRows = mapRows(parsed.rows, parsed.mapping);
  const created = [];
  const skipped = [];
  const failed = [];

  for (const mapped of mappedRows) {
    const rowNumber = mapped.rowNumber || created.length + skipped.length + failed.length + 2;
    if (isBlankProgramFormRow(mapped)) continue;
    const row = normalizeProgramFormImportRow(mapped);
    try {
      const camp = await createProgramCampFromBody(master, client, row, form, { fromFile: true });
      created.push({
        rowNumber,
        campId: camp.campId,
        id: camp._id,
      });
    } catch (err) {
      if (err instanceof CampDuplicateError || err.code === 'DUPLICATE_CAMP') {
        skipped.push({
          rowNumber,
          campId: err.existingCamp?.campId || '',
          reason: err.message,
          skipReason: 'duplicate',
        });
        continue;
      }
      failed.push({
        rowNumber,
        reason: err.message || 'Could not import this row',
      });
    }
  }

  if (!created.length && !skipped.length && !failed.length) {
    throw importAppError('NO_DATA_ROWS');
  }

  return {
    summary: {
      created: created.length,
      skipped: skipped.length,
      skippedDuplicates: skipped.filter((row) => row.skipReason === 'duplicate').length,
      failed: failed.length,
    },
    created,
    skipped,
    failed,
  };
}

export async function lookupProgramFormPin(pinCode) {
  const pin = String(pinCode || '').replace(/\D+/g, '');
  if (pin.length !== 6) {
    throw new AppError('PIN code must be 6 digits', 400, 'VALIDATION_ERROR');
  }
  const rows = await GeoPinCode.find({ pinCode: pin, isDeleted: false, isActive: true }).limit(20);
  const data = (await enrichPinRecords(rows)).filter(Boolean);
  return { data, resolved: data[0] || null };
}

export async function listProgramFormStates() {
  const rows = await GeoState.find({ isDeleted: false, isActive: true }).sort('name').limit(100);
  return rows.map(publicGeoRow).filter(Boolean);
}

export async function listProgramFormDistricts(stateId) {
  const id = String(stateId || '').trim();
  if (!id) throw new AppError('stateId is required', 400, 'VALIDATION_ERROR');
  const rows = await GeoDistrict.find({ isDeleted: false, isActive: true, stateId: id })
    .sort('name')
    .limit(500);
  return rows.map(publicGeoRow).filter(Boolean);
}

export async function listProgramFormCities(stateId) {
  const id = String(stateId || '').trim();
  if (!id) throw new AppError('stateId is required', 400, 'VALIDATION_ERROR');
  const rows = await GeoCity.find({ isDeleted: false, isActive: true, stateId: id })
    .sort('name')
    .limit(5000);
  return rows.map(publicGeoRow).filter(Boolean);
}
