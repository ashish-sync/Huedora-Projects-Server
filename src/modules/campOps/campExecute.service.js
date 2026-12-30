import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { AppError } from '../../utils/helpers.js';
import { env } from '../../config/env.js';
import { formatWeekdayDate } from '../../utils/dateFormat.js';
import { istTodayIso } from './istTime.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { assignPreservingExisting } from '../../store/dataIntegrity.js';
import {
  CampOpsCamp,
  CampOpsExecutionInvite,
} from './campOps.model.js';
import {
  EXECUTION_DOC_TYPES,
  isAssignedForExecutionAdvance,
  normalizeExecutionDocType,
} from './campOps.lifecycle.js';
import {
  getCampStartDateTime,
  resolveCapturedInTime,
} from './campOps.helpers.js';
import { normalizeTimeOfDay } from '../../utils/dateFormat.js';
import {
  getConsumablesCompletionBlockers,
  normalizeConsumablesUsed,
} from './campConsumables.js';
import { resolveMappedConsumablesForCamp } from './clientMasterConsumables.js';

export const EXECUTOR_GPS_RADIUS_M = 250;
/** Activity Form links auto-disable this many hours after camp start time. */
export const EXECUTION_INVITE_HOURS_AFTER_START = 72;

/** Unambiguous URL-safe alphabet for short Activity Form links (~59 bits at length 10). */
const SHORT_TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export const EXECUTION_INVITE_TOKEN_LENGTH = 10;

export function hashExecutionToken(raw) {
  const token = String(raw || '');
  if (!token || token.length > 512) return null;
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Short public invite token for /e/:token share links.
 * Stored only as SHA-256 hash; old long base64url tokens remain valid.
 */
export function mintExecutionToken(length = EXECUTION_INVITE_TOKEN_LENGTH) {
  const size = Math.max(6, Math.min(32, Number(length) || EXECUTION_INVITE_TOKEN_LENGTH));
  const bytes = randomBytes(size);
  let token = '';
  for (let i = 0; i < size; i += 1) {
    token += SHORT_TOKEN_ALPHABET[bytes[i] % SHORT_TOKEN_ALPHABET.length];
  }
  return token;
}

export const LINK_EXPIRED_MESSAGE = 'This execution link expired 72 hours after the camp start time';
export const LINK_REPLACED_MESSAGE =
  'This Activity Form link was replaced by a newer link. Ask your camp coordinator for the latest link.';

function linkSealKey() {
  const secret = process.env.EXECUTION_LINK_SECRET || env.jwtAccessSecret || 'tylo-execution-link';
  return createHash('sha256').update(`execution-link:${secret}`).digest();
}

/** Encrypt a raw link token (AES-256-GCM) so the same link can be re-copied. */
export function sealExecutionToken(raw) {
  const token = String(raw || '');
  if (!token) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', linkSealKey(), iv);
  const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}

/** Returns the raw token, or '' when missing / unreadable (e.g. secret rotated). */
export function unsealExecutionToken(sealed) {
  try {
    const [iv, tag, body] = String(sealed || '').split('.').map((p) => Buffer.from(p, 'base64url'));
    if (!iv?.length || !tag?.length || !body?.length) return '';
    const decipher = createDecipheriv('aes-256-gcm', linkSealKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

/** Haversine distance in meters. */
export function distanceMeters(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (Number(d) * Math.PI) / 180;
  const r = 6371000;
  const φ1 = toRad(lat1);
  const φ2 = toRad(lat2);
  const Δφ = toRad(Number(lat2) - Number(lat1));
  const Δλ = toRad(Number(lng2) - Number(lng1));
  const a = Math.sin(Δφ / 2) ** 2
    + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function evaluateGpsAgainstCamp(camp, { latitude, longitude, accuracy } = {}) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new AppError('GPS coordinates are required for the selfie', 400, 'VALIDATION_ERROR');
  }
  const rawCampLat = camp?.latitude;
  const rawCampLng = camp?.longitude;
  const campLat = Number(rawCampLat);
  const campLng = Number(rawCampLng);
  const hasCampCoords = rawCampLat !== null && rawCampLat !== undefined && rawCampLat !== ''
    && rawCampLng !== null && rawCampLng !== undefined && rawCampLng !== ''
    && Number.isFinite(campLat) && Number.isFinite(campLng);
  let distance = null;
  let withinRadius = null;
  if (hasCampCoords) {
    distance = Math.round(distanceMeters(campLat, campLng, lat, lng));
    withinRadius = distance <= EXECUTOR_GPS_RADIUS_M;
  }
  return {
    latitude: lat,
    longitude: lng,
    accuracy: Number.isFinite(Number(accuracy)) ? Number(accuracy) : null,
    withinRadius,
    distanceMeters: distance,
    capturedAt: new Date().toISOString(),
    campHasCoordinates: hasCampCoords,
    radiusMeters: EXECUTOR_GPS_RADIUS_M,
  };
}

function clinicLabel(camp) {
  const name = String(camp.clinicName || camp.hospitalName || '').trim();
  const address = String(camp.campAddress || '').trim();
  if (name && address) return `${name}, ${address}`;
  return name || address || '';
}

function formatCampDateLabel(isoDate) {
  const raw = String(isoDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  return formatWeekdayDate(raw) || raw;
}

const listOf = (value) => (Array.isArray(value) ? value : []);
const lastReopen = (camp) => listOf(camp?.executorFormReopens).at(-1) || null;
const selfiesReceived = (camp, type) => listOf(camp?.selfieReceipts).filter((entry) => entry.type === type);

/** The camp's current HCW was assigned after this moment. */
export function assignedAfter(camp, at) {
  const open = listOf(camp?.hcwAssignmentHistory).find((entry) => !entry.endedAt);
  return Boolean(open?.assignedAt && at && String(open.assignedAt) > String(at));
}

/** A link shared before another HCW took over a camp whose form was reopened: only the current HCW may fill it in. */
const isEarlierWorkersLink = (invite, camp) => Boolean(lastReopen(camp)) && assignedAfter(camp, invite.createdAt);

/** Staff completed or cancelled the camp while its reopened form was still open: nothing may change it any more. */
const isClosedAfterReopen = (camp) => Boolean(lastReopen(camp))
  && (camp.lifecycleStage === 'financial' || ['executed', 'cancelled', 'rejected'].includes(String(camp.status || '')));

/**
 * On a reopened form, a selfie taken again keeps the time of the first one. Otherwise a photo retaken hours later
 * would make the HCW look late, or add overtime. A first photo sent before the camp date does not count.
 */
function keepsSelfieTime(camp, type) {
  const time = type === 'out' ? camp?.outTime : camp?.inTime;
  const reopen = lastReopen(camp);
  if (!reopen || !String(time || '').trim()) return false;
  return selfiesReceived(camp, type).some(({ receivedAt }) => receivedAt && String(receivedAt) <= String(reopen.at)
    && istTodayIso(new Date(receivedAt)) >= String(camp.campDate || '').slice(0, 10));
}

/** On a reopened form staff may add the photo for an HCW who has left the clinic; then no location is asked. */
const isStaffSelfie = (camp, type) => Boolean(lastReopen(camp)) && selfiesReceived(camp, type).at(-1)?.source === 'staff';

function docsByType(docs = []) {
  const list = Array.isArray(docs) ? docs : [];
  const has = (type) => list.some((d) => normalizeExecutionDocType(d?.docType) === type);
  return {
    doctor_form: has('doctor_form'),
    patient_form: has('patient_form'),
    gps_selfie: has('gps_selfie'),
    gps_selfie_out: has('gps_selfie_out'),
  };
}

export function publicExecutionContext(invite, camp, mappedConsumables = []) {
  const docs = Array.isArray(camp.executionDocuments) ? camp.executionDocuments : [];
  const required = docsByType(docs);
  const locked = invite.status === 'SUBMITTED'
    || String(camp.executorFormStatus || '') === 'submitted';
  const closed = !locked && isClosedAfterReopen(camp);
  return {
    invite: {
      status: invite.status,
      expiresAt: resolveExecutionInviteExpiresAt(camp)?.toISOString() || invite.expiresAt,
      submittedAt: invite.submittedAt || camp.executorSubmittedAt || null,
      locked: locked || closed,
      closed,
      /** Shown to the HCW, so they know what to correct. */
      reopenReason: locked || closed ? '' : lastReopen(camp)?.reason || '',
    },
    camp: {
      campId: camp.campId,
      campDate: camp.campDate,
      campDateLabel: formatCampDateLabel(camp.campDate),
      startTime: camp.startTime || '',
      doctorName: camp.doctorName || '',
      clinicName: camp.clinicName || camp.hospitalName || '',
      clinicAddress: camp.campAddress || '',
      clinicLabel: clinicLabel(camp),
      // Printed on the GPS selfie card (City | PIN); both are already part of clinicAddress.
      city: camp.city || '',
      pincode: camp.pincode || '',
      lifecycleStage: camp.lifecycleStage,
      latitude: camp.latitude ?? null,
      longitude: camp.longitude ?? null,
    },
    form: {
      inTime: camp.inTime || '',
      outTime: camp.outTime || '',
      patientsScreened: camp.actualPatients ?? camp.patientsCount ?? '',
      productCount: camp.rxCount ?? '',
      consumablesUsed: Array.isArray(camp.consumablesUsed) ? camp.consumablesUsed : [],
      executorFormStatus: camp.executorFormStatus || (locked ? 'submitted' : 'draft'),
      executorGps: camp.executorGps || null,
      executorGpsOut: camp.executorGpsOut || null,
    },
    documents: docs.map((doc) => ({
      fileId: doc.fileId || doc._id || doc.storedName || doc.url,
      docType: normalizeExecutionDocType(doc.docType),
      fileName: doc.fileName || doc.storedName || 'Document',
      url: doc.url || '',
      size: doc.size || null,
    })),
    documentStatus: {
      doctor_form: required.doctor_form ? 'uploaded' : 'required',
      patient_form: required.patient_form ? 'uploaded' : 'required',
      gps_selfie: required.gps_selfie ? 'uploaded' : 'required',
      gps_selfie_out: required.gps_selfie_out ? 'uploaded' : 'optional',
    },
    consumableOptions: (mappedConsumables || []).map((item) => ({
      productId: item.productId,
      itemName: item.itemName || '',
      unit: item.unit || '',
      uomId: item.uomId || '',
    })),
    gps: {
      radiusMeters: EXECUTOR_GPS_RADIUS_M,
      campHasCoordinates: camp.latitude !== null && camp.latitude !== undefined && camp.latitude !== ''
        && camp.longitude !== null && camp.longitude !== undefined && camp.longitude !== ''
        && Number.isFinite(Number(camp.latitude))
        && Number.isFinite(Number(camp.longitude)),
    },
  };
}

/**
 * Link expiry = camp start datetime + 72 hours.
 * @returns {Date|null}
 */
export function resolveExecutionInviteExpiresAt(camp, now = new Date()) {
  const start = getCampStartDateTime(camp);
  if (!start) return null;
  return new Date(start.getTime() + EXECUTION_INVITE_HOURS_AFTER_START * 60 * 60 * 1000);
}

export function isExecutionInviteExpiredForCamp(camp, now = new Date()) {
  const expiresAt = resolveExecutionInviteExpiresAt(camp, now);
  if (!expiresAt) return false;
  return expiresAt.getTime() <= now.getTime();
}

async function revokeInvite(invite, reason) {
  if (!invite || invite.status !== 'PENDING') return invite;
  invite.status = 'REVOKED';
  invite.revokedAt = new Date().toISOString();
  invite.revokedReason = reason;
  await invite.save();
  return invite;
}

/** Stop the live link of a camp whose worker was released, so the next worker gets a new one. */
export async function revokeExecutionInvites(campRefId) {
  const rows = await CampOpsExecutionInvite.find({ campRefId, status: 'PENDING' });
  for (const invite of rows) await revokeInvite(invite, 'worker_released');
}

export async function resolveExecutionInvite(rawToken) {
  const tokenHash = hashExecutionToken(rawToken);
  const invite = tokenHash
    ? await CampOpsExecutionInvite.findOne({ tokenHash })
    : null;
  if (!invite) throw new AppError('Invalid execution link', 404, 'LINK_INVALID');

  const camp = await CampOpsCamp.findOne({
    _id: invite.campRefId,
    isDeleted: false,
  });
  if (!camp) throw new AppError('Camp not found', 404, 'NOT_FOUND');

  // Expiry always follows the camp's CURRENT date + start time, so a reschedule
  // extends (or shortens) the link. The expiresAt saved at mint is display-only.
  if (invite.status === 'PENDING' && isExecutionInviteExpiredForCamp(camp)) {
    await revokeInvite(invite, 'expired');
    throw new AppError(LINK_EXPIRED_MESSAGE, 410, 'LINK_EXPIRED');
  }

  if (invite.status === 'REVOKED') {
    if (invite.revokedReason === 'replaced') {
      throw new AppError(LINK_REPLACED_MESSAGE, 410, 'LINK_REPLACED');
    }
    if (invite.revokedReason === 'expired') {
      throw new AppError(LINK_EXPIRED_MESSAGE, 410, 'LINK_EXPIRED');
    }
    throw new AppError('This execution link is no longer active', 410, 'LINK_REVOKED');
  }

  if (invite.status === 'PENDING' && isEarlierWorkersLink(invite, camp)) {
    await revokeInvite(invite, 'replaced');
    throw new AppError(LINK_REPLACED_MESSAGE, 410, 'LINK_REPLACED');
  }

  return { invite, camp };
}

/** `ownOnly` (six-step form): just the camp's own programme. The older form keeps its fallback list. */
export async function loadMappedConsumables(camp, { ownOnly = false } = {}) {
  if (!camp?.clientId) return [];
  const find = () => resolveMappedConsumablesForCamp(camp.clientId, {
    campaignType: camp.campaignType,
    campaignName: camp.campaignName,
    borrow: !ownOnly,
  });
  // In the six-step form a failed lookup must not look like "no consumables", which would drop saved entries.
  return ownOnly ? find() : find().catch(() => []);
}

/** Six-step form: only consumables mapped to the programme (Client Master → Commercial Configuration) count. */
export function onlyMappedConsumables(rows, mapped = []) {
  const ids = new Set(mapped.map((item) => String(item.productId)));
  return (Array.isArray(rows) ? rows : []).filter((row) => ids.has(String(row?.productId || '')));
}

export async function assertInviteEditable(invite, camp) {
  if (invite.status === 'SUBMITTED' || String(camp.executorFormStatus || '') === 'submitted') {
    throw new AppError('Execution form already submitted', 409, 'LINK_SUBMITTED');
  }
  if (isClosedAfterReopen(camp)) {
    throw new AppError('Your coordinator has already closed this camp, so the form cannot be changed.', 409, 'CAMP_CLOSED');
  }
  if (invite.status !== 'PENDING') {
    throw new AppError('This execution link is no longer active', 410, 'LINK_REVOKED');
  }
  if (isExecutionInviteExpiredForCamp(camp)) {
    throw new AppError(LINK_EXPIRED_MESSAGE, 410, 'LINK_EXPIRED');
  }
}

export { resolveCapturedInTime } from './campOps.helpers.js';

/** In Time on the Activity Form follows GPS selfie capture; floored at camp start. */
export function applyGpsCaptureInTime(camp, inTime) {
  const clock = resolveCapturedInTime(inTime, camp?.startTime, camp);
  if (!clock || !camp || keepsSelfieTime(camp, 'in')) return camp;
  camp.inTime = clock;
  return camp;
}

export function applyGpsCaptureOutTime(camp, outTime) {
  const clock = normalizeTimeOfDay(outTime);
  if (!clock || !camp || keepsSelfieTime(camp, 'out')) return camp;
  camp.outTime = clock;
  return camp;
}

export function applyExecutorDraft(camp, body = {}) {
  const patch = {};
  if (body.inTime !== undefined && !keepsSelfieTime(camp, 'in')) {
    const resolved = resolveCapturedInTime(body.inTime, camp?.startTime, camp);
    patch.inTime = resolved || String(body.inTime || '').trim();
  }
  if (body.outTime !== undefined && !keepsSelfieTime(camp, 'out')) patch.outTime = String(body.outTime || '').trim();
  if (body.patientsScreened !== undefined || body.actualPatients !== undefined || body.patientsCount !== undefined) {
    const raw = body.patientsScreened ?? body.actualPatients ?? body.patientsCount;
    const n = Number(raw);
    patch.actualPatients = Number.isFinite(n) ? Math.max(0, n) : 0;
    patch.patientsCount = patch.actualPatients;
  }
  if (body.productCount !== undefined || body.rxCount !== undefined) {
    const n = Number(body.productCount ?? body.rxCount);
    patch.rxCount = Number.isFinite(n) ? Math.max(0, n) : 0;
  }
  if (body.consumablesUsed !== undefined) {
    patch.consumablesUsed = normalizeConsumablesUsed(body.consumablesUsed);
  }
  if (body.executorGps && typeof body.executorGps === 'object') {
    patch.executorGps = evaluateGpsAgainstCamp(camp, body.executorGps);
  }
  if (!camp.executorFormStatus || camp.executorFormStatus === '') {
    patch.executorFormStatus = 'draft';
  }
  assignPreservingExisting(camp, patch);
  return camp;
}

function hasNonNegativeNumber(value) {
  if (value === null || value === undefined || value === '') return false;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0;
}

export function executorSubmitBlockers(camp, mappedConsumables = []) {
  void mappedConsumables;
  const blockers = [];
  if (!String(camp.inTime || '').trim()) blockers.push('Capture GPS Selfie to set In Time');
  if (!hasNonNegativeNumber(camp.actualPatients) && !hasNonNegativeNumber(camp.patientsCount)) {
    blockers.push('Enter Patients Screened');
  }
  if (!hasNonNegativeNumber(camp.rxCount)) {
    blockers.push('Enter Product Count');
  }
  const docs = Array.isArray(camp.executionDocuments) ? camp.executionDocuments : [];
  const types = docsByType(docs);
  if (!types.doctor_form) blockers.push('Upload Doctor Form (DF)');
  if (!types.patient_form) blockers.push('Upload Patient Form (PF)');
  if (!types.gps_selfie) blockers.push('Capture GPS Selfie (GS)');

  const campHasCoords = camp.latitude !== null && camp.latitude !== undefined && camp.latitude !== ''
    && camp.longitude !== null && camp.longitude !== undefined && camp.longitude !== ''
    && Number.isFinite(Number(camp.latitude))
    && Number.isFinite(Number(camp.longitude));
  function gpsLocationBlocker(gps, label) {
    if (!Number.isFinite(Number(gps?.latitude)) || !Number.isFinite(Number(gps?.longitude))) {
      return `Capture GPS location with the ${label}`;
    }
    if (campHasCoords && gps.withinRadius === false) {
      return `Move within ${EXECUTOR_GPS_RADIUS_M} m of the clinic to submit`;
    }
    return '';
  }
  const inGpsBlocker = isStaffSelfie(camp, 'in') ? '' : gpsLocationBlocker(camp.executorGps || {}, 'selfie');
  if (inGpsBlocker) blockers.push(inGpsBlocker);
  if (types.gps_selfie_out && !isStaffSelfie(camp, 'out')) {
    const outGpsBlocker = gpsLocationBlocker(camp.executorGpsOut || {}, 'out selfie');
    if (outGpsBlocker) blockers.push(outGpsBlocker);
  }

  blockers.push(...getConsumablesCompletionBlockers([], camp.consumablesUsed));
  // Deduplicate
  return [...new Set(blockers)];
}

/** Match client Copy-details visibility: Assigned status or assign + HCW. */
function isAssignedForActivityLink(camp = {}) {
  if (isAssignedForExecutionAdvance(camp)) return true;
  const status = String(camp?.assignmentStatus || '').trim();
  if (status === 'Assigned') return true;
  const stage = String(camp?.lifecycleStage || '').trim();
  const hasHcw = Boolean(
    String(camp?.hcwContactId || '').trim() || String(camp?.hcwName || '').trim(),
  );
  if (stage === 'execution' && hasHcw) return true;
  return String(camp?.assignmentDecision || '').trim() === 'assign' && hasHcw;
}

/** Activity Form / executor link may be minted once HCW is assigned (for Copy details). */
export function canMintExecutionActivityLink(camp = {}) {
  const status = String(camp?.status || '').trim();
  if (['cancelled', 'rejected'].includes(status)) return false;
  if (!['approved', 'executed'].includes(status)) return false;
  if (String(camp?.executorFormStatus || '').trim() === 'submitted') return false;
  if (!isAssignedForActivityLink(camp)) return false;
  if (isExecutionInviteExpiredForCamp(camp)) return false;
  return true;
}

export async function createOrRefreshExecutionInvite(camp, actor = {}) {
  const expiresAt = resolveExecutionInviteExpiresAt(camp);
  if (!expiresAt) {
    throw new AppError('Camp date and start time are required for an Activity Form link', 400, 'VALIDATION_ERROR');
  }
  if (expiresAt.getTime() <= Date.now()) {
    throw new AppError(
      'Activity Form link is disabled — more than 72 hours after camp start',
      410,
      'LINK_EXPIRED',
    );
  }

  const existing = await CampOpsExecutionInvite.findOne({
    campRefId: camp._id,
    status: 'PENDING',
  });
  if (existing && isEarlierWorkersLink(existing, camp)) {
    await revokeInvite(existing, 'replaced');
  } else if (existing) {
    // Re-copy hands back the SAME live link so links already shared keep working.
    const existingToken = unsealExecutionToken(existing.tokenSealed);
    if (existingToken && hashExecutionToken(existingToken) === existing.tokenHash) {
      existing.expiresAt = expiresAt.toISOString();
      await existing.save();
      return executionInviteLinkResult(existing, existingToken, { reused: true });
    }
    // Legacy link (raw token never stored) — mint a fresh one; the old link then
    // tells the health worker it was replaced.
    await revokeInvite(existing, 'replaced');
  }

  let token = '';
  let invite = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    token = mintExecutionToken();
    const tokenHash = hashExecutionToken(token);
    const existingHash = await CampOpsExecutionInvite.findOne({ tokenHash });
    if (existingHash) continue;
    invite = await CampOpsExecutionInvite.create({
      campRefId: camp._id,
      campId: camp.campId || '',
      tokenHash,
      tokenSealed: sealExecutionToken(token),
      status: 'PENDING',
      expiresAt: expiresAt.toISOString(),
      createdById: actor.id || actor._id || null,
      createdByEmail: actor.email || '',
    });
    break;
  }
  if (!invite || !token) {
    throw new AppError('Could not create Activity Form link', 500, 'LINK_MINT_FAILED');
  }

  return executionInviteLinkResult(invite, token, { reused: false });
}

function executionInviteLinkResult(invite, token, { reused = false } = {}) {
  // Prefer short /e/:token for WhatsApp/share copy; /camp-execute/:token still works.
  // CLIENT_ORIGIN may be a comma-separated CORS allowlist — never interpolate the raw list.
  const path = `/e/${token}`;
  const origin = primaryClientOrigin();
  const url = origin ? `${origin}${path}` : path;
  return { invite, token, url, path, expiresAt: invite.expiresAt, reused };
}

export { EXECUTION_DOC_TYPES };
