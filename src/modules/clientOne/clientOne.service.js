import { createHash, randomBytes, randomInt } from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { AppError } from '../../utils/helpers.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { normalizeCampName } from '../campOps/campOps.constants.js';
import { resolvePortalBrandImage } from '../campOps/clientMaster.businessKey.js';
import {
  CAMP_CLOSURE_TAXONOMY,
  CANCELLED_BY_TYLO_REASON_LABELS,
  findClosureSubReason,
  normalizeClosureSubReason,
} from '../campOps/campOps.closure.js';
import {
  computeLifecycleDerived,
  campSnapshotPricing,
  isCampExecutedForPayout,
  normalizePunctuality,
  PUNCTUALITY_RATINGS,
  resolveCancelledClosureExecutionStatus,
} from '../campOps/campOps.lifecycle.js';
import {
  classifyChargeabilityBucket,
  classifyPunctualityBucket,
} from '../dashboards/campQuality.metrics.js';
import { ClientOneAccess, ClientOneMember } from './clientOne.model.js';
import {
  canBookCamps,
  normalizeCampBookers,
  normalizeClientOneFeatures,
  normalizeModuleVisibility,
  resolveEffectiveFeatures,
} from './clientOne.features.js';
import { toSignedUploadUrl } from '../files/file.routes.js';

const PIN_LENGTH = 6;
const SESSION_TTL = '12h';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_FAILED = 8;
const LOCK_MS = 15 * 60 * 1000;
const ACCESS_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PIN_PATTERN = /^\d{6}$/;

export function normalizeClientOnePin(raw) {
  const pin = String(raw || '').replace(/\D+/g, '');
  return PIN_PATTERN.test(pin) ? pin : '';
}

export function hashClientOnePin(raw) {
  const pin = normalizeClientOnePin(raw) || String(raw || '').trim();
  // Login still hashes only valid 6-digit pins; reject empty / non-PIN shapes.
  if (!PIN_PATTERN.test(String(pin || '').trim())) return null;
  return createHash('sha256').update(`client-one:${pin}`).digest('hex');
}

export function mintClientOnePin(length = PIN_LENGTH) {
  const size = PIN_LENGTH;
  void length;
  let pin = '';
  for (let i = 0; i < size; i += 1) {
    pin += String(randomInt(0, 10));
  }
  return pin;
}

/** Client One member password — lighter than staff (12) but still usable. */
export const CLIENT_ONE_PASSWORD_MIN_LENGTH = 8;

/**
 * Every client user once started with this same password. It is retired and kept only to
 * refuse it. New users start with their own random PIN and then choose a password.
 */
export const CLIENT_ONE_RETIRED_PASSWORD = '87654321';

export function isRetiredClientOnePassword(raw) {
  return normalizeClientOnePassword(raw) === CLIENT_ONE_RETIRED_PASSWORD;
}

export function normalizeClientOnePassword(raw) {
  return String(raw || '');
}

export function assertClientOnePasswordShape(raw) {
  const password = normalizeClientOnePassword(raw);
  if (password.length < CLIENT_ONE_PASSWORD_MIN_LENGTH) {
    throw new AppError(
      `Password must be at least ${CLIENT_ONE_PASSWORD_MIN_LENGTH} characters`,
      400,
      'VALIDATION_ERROR',
    );
  }
  if (password.length > 128) {
    throw new AppError('Password is too long', 400, 'VALIDATION_ERROR');
  }
  return password;
}

export async function hashClientOnePassword(raw) {
  const password = assertClientOnePasswordShape(raw);
  return bcrypt.hash(password, 12);
}

export async function verifyClientOnePassword(raw, passwordHash) {
  if (!passwordHash) return false;
  const password = normalizeClientOnePassword(raw);
  if (!password) return false;
  try {
    return await bcrypt.compare(password, String(passwordHash));
  } catch {
    return false;
  }
}

export function resolveClientOnePinInput(requestedPin) {
  const custom = normalizeClientOnePin(requestedPin);
  if (requestedPin != null && String(requestedPin).trim() !== '') {
    if (!custom) {
      throw new AppError('PIN must be exactly 6 digits', 400, 'VALIDATION_ERROR');
    }
    return custom;
  }
  return mintClientOnePin();
}

export function mintClientOneAccessId(length = 10) {
  const size = Math.max(8, Math.min(16, Number(length) || 10));
  const bytes = randomBytes(size);
  let id = '';
  for (let i = 0; i < size; i += 1) {
    id += ACCESS_ID_ALPHABET[bytes[i] % ACCESS_ID_ALPHABET.length];
  }
  return id;
}

function trimStr(value) {
  return String(value || '').trim();
}

export function programmeKeysFromMaster(master = {}, client = null) {
  const liveClientName = trimStr(client?.name) || trimStr(master.clientName);
  return {
    clientId: master.clientId || null,
    clientName: liveClientName,
    displayName: trimStr(master.displayName) || liveClientName,
    portalBrandImage: resolvePortalBrandImage(client, master),
    programName: trimStr(master.programName || master.drugTherapyName),
    campName: normalizeCampName(master.campName || 'BMD'),
  };
}

export function buildCampScopeFilter(access) {
  return {
    isDeleted: false,
    clientId: access.clientId,
    campaignType: trimStr(access.programName),
    campaignName: normalizeCampName(access.campName || 'BMD'),
  };
}

function clientOnePublicUrls(accessId) {
  const path = `/o/${accessId}`;
  const sharedPath = '/client-one';
  const origin = primaryClientOrigin();
  return {
    path,
    sharedPath,
    url: origin ? `${origin}${sharedPath}` : sharedPath,
    deepUrl: origin ? `${origin}${path}` : path,
  };
}

export function publicAccessSummary(row) {
  if (!row) return null;
  return {
    accessId: row.accessId,
    clientMasterId: row.clientMasterId,
    clientId: row.clientId,
    clientName: row.clientName,
    programName: row.programName,
    campName: row.campName,
    isActive: row.isActive !== false,
    expiresAt: row.expiresAt || null,
    rotatedAt: row.rotatedAt || null,
    lastLoginAt: row.lastLoginAt || null,
    features: normalizeClientOneFeatures(row.features),
    campBookers: normalizeCampBookers(row.campBookers),
    moduleVisibility: normalizeModuleVisibility(row.moduleVisibility),
    deviceGeoGrants: Array.isArray(row.deviceGeoGrants) ? row.deviceGeoGrants : [],
    ...clientOnePublicUrls(row.accessId),
  };
}

export async function updateClientOneAccessFeatures(
  masterId,
  featuresPatch = {},
  { deviceGeoGrants, campBookers, moduleVisibility } = {},
) {
  const row = await findActiveAccessForMaster(masterId);
  if (!row) throw new AppError('Client One access is not active for this programme', 404, 'NOT_FOUND');
  row.features = normalizeClientOneFeatures({
    ...normalizeClientOneFeatures(row.features),
    ...featuresPatch,
  });
  if (campBookers !== undefined) {
    row.campBookers = normalizeCampBookers(campBookers);
  }
  if (moduleVisibility !== undefined) {
    row.moduleVisibility = normalizeModuleVisibility(moduleVisibility);
  }
  if (deviceGeoGrants !== undefined) {
    const next = Array.isArray(deviceGeoGrants) ? deviceGeoGrants : [];
    const { assertClientAllowsHqCity, listClientDeviceGeoGrants } = await import(
      '../deviceSchedule/clientMapping.js'
    );
    const clientGrants = await listClientDeviceGeoGrants(row.clientId);
    // When client has authorised locations, programme restrictions may only narrow.
    if (clientGrants?.length) {
      for (const grant of next) {
        const allowed = await assertClientAllowsHqCity(row.clientId, grant?.hqId, grant?.cityId);
        if (!allowed.allowed) {
          throw new AppError(
            'Client One location restrictions can only narrow the client authorised HQ/City set',
            409,
            'CLIENT_ONE_GEO_NARROW_ONLY',
          );
        }
      }
    }
    row.deviceGeoGrants = next.map((g) => ({
      hqId: g.hqId,
      cityId: g.cityId,
      hqName: g.hqName || '',
      cityName: g.cityName || '',
    }));
  }
  await row.save();
  return row;
}

/**
 * Client One location check: inherit client grants by default; optional access
 * deviceGeoGrants may only further narrow.
 */
export async function assertClientOneDeviceGeoAllowed(access, hqId, cityId) {
  if (!access?.clientId || !hqId || !cityId) {
    return { allowed: true, reason: 'NOT_APPLICABLE' };
  }
  const { assertClientAllowsHqCity } = await import('../deviceSchedule/clientMapping.js');
  const clientGate = await assertClientAllowsHqCity(access.clientId, hqId, cityId);
  if (!clientGate.allowed) return clientGate;
  const narrow = Array.isArray(access.deviceGeoGrants) ? access.deviceGeoGrants : [];
  if (!narrow.length) return { allowed: true, reason: 'INHERIT_CLIENT_GEO' };
  const ok = narrow.some(
    (row) => String(row.hqId) === String(hqId) && String(row.cityId) === String(cityId),
  );
  return {
    allowed: ok,
    reason: ok ? 'ACCESS_GEO_ALLOWED' : 'ACCESS_GEO_RESTRICTED',
  };
}

export async function findActiveAccessForMaster(clientMasterId) {
  return ClientOneAccess.findOne({
    clientMasterId,
    isActive: true,
    revokedAt: null,
  });
}

export async function getAccessByAccessId(accessId) {
  const id = trimStr(accessId);
  if (!id) return null;
  return ClientOneAccess.findOne({ accessId: id, isActive: true, revokedAt: null });
}

export async function mintOrRotateClientOneAccess(master, actor = {}, { rotate = false, pin: requestedPin } = {}) {
  if (!master?._id) throw new AppError('Client master is required', 400, 'VALIDATION_ERROR');
  const keys = programmeKeysFromMaster(master);
  if (!keys.clientId || !keys.programName || !keys.campName) {
    throw new AppError(
      'Client Master needs Client, Division / Therapy, and Method before Client One access can be issued',
      400,
      'VALIDATION_ERROR',
    );
  }

  let existing = await findActiveAccessForMaster(master._id);
  if (existing && !rotate) {
    let dirty = false;
    if (String(existing.clientId || '') !== String(keys.clientId || '')) {
      existing.clientId = keys.clientId;
      dirty = true;
    }
    if (trimStr(existing.clientName) !== keys.clientName) {
      existing.clientName = keys.clientName;
      dirty = true;
    }
    if (trimStr(existing.programName) !== keys.programName) {
      existing.programName = keys.programName;
      dirty = true;
    }
    if (normalizeCampName(existing.campName) !== keys.campName) {
      existing.campName = keys.campName;
      dirty = true;
    }
    if (dirty) await existing.save();
    // Keep SPOC login identity in sync even when access already exists.
    try {
      const { ensureSpocMemberForAccess } = await import('./clientOne.members.js');
      await ensureSpocMemberForAccess(existing, master, {
        pinHash: existing.pinHash || '',
      });
    } catch {
      /* SPOC incomplete — access still usable once User Base is set up */
    }
    return {
      access: existing,
      pin: null,
      created: false,
      rotated: false,
      summary: publicAccessSummary(existing),
    };
  }

  const customRequested = requestedPin != null && String(requestedPin).trim() !== '';
  let pin = resolveClientOnePinInput(requestedPin);
  let pinHash = hashClientOnePin(pin);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const clash = await ClientOneAccess.findOne({ pinHash, isActive: true, revokedAt: null });
    if (!clash || (existing && String(clash._id) === String(existing._id))) break;
    if (customRequested) {
      throw new AppError('That PIN is already in use. Choose a different 6-digit PIN.', 409, 'PIN_IN_USE');
    }
    pin = mintClientOnePin();
    pinHash = hashClientOnePin(pin);
  }

  let accessId = mintClientOneAccessId();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const clash = await ClientOneAccess.findOne({ accessId });
    if (!clash || (existing && String(clash._id) === String(existing._id))) break;
    accessId = mintClientOneAccessId();
  }

  const nowIso = new Date().toISOString();
  if (existing && rotate) {
    existing.pinHash = pinHash;
    existing.accessId = accessId;
    existing.clientId = keys.clientId;
    existing.clientName = keys.clientName;
    existing.programName = keys.programName;
    existing.campName = keys.campName;
    existing.rotatedAt = nowIso;
    existing.failedAttempts = 0;
    existing.lockedUntil = null;
    existing.isActive = true;
    existing.revokedAt = null;
    await existing.save();
    try {
      const { ensureSpocMemberForAccess } = await import('./clientOne.members.js');
      await ensureSpocMemberForAccess(existing, master, { pinHash });
    } catch {
      /* SPOC incomplete */
    }
    return {
      access: existing,
      pin,
      created: false,
      rotated: true,
      summary: publicAccessSummary(existing),
    };
  }

  const created = await ClientOneAccess.create({
    clientMasterId: master._id,
    clientId: keys.clientId,
    clientName: keys.clientName,
    programName: keys.programName,
    campName: keys.campName,
    accessId,
    pinHash,
    isActive: true,
    createdById: actor.id || actor._id || null,
    createdByEmail: actor.email || '',
    failedAttempts: 0,
    features: normalizeClientOneFeatures(null),
  });

  try {
    const { ensureSpocMemberForAccess } = await import('./clientOne.members.js');
    await ensureSpocMemberForAccess(created, master, { pinHash });
  } catch {
    /* SPOC incomplete */
  }

  return {
    access: created,
    pin,
    created: true,
    rotated: false,
    summary: publicAccessSummary(created),
  };
}

export async function revokeClientOneAccess(masterId) {
  const row = await findActiveAccessForMaster(masterId);
  if (!row) return null;
  row.isActive = false;
  row.revokedAt = new Date().toISOString();
  await row.save();
  return row;
}

/** External client session: change own PIN (not available for staff preview). */
export async function changeClientOnePin(access, { currentPin, newPin, member = null } = {}) {
  if (!access?._id || access.isPreview) {
    throw new AppError('PIN can only be changed from an active client session', 403, 'FORBIDDEN');
  }
  if (member?._id) {
    const { changeMemberPin } = await import('./clientOne.members.js');
    const result = await changeMemberPin(member, { currentPin, newPin });
    return { accessId: access.accessId, memberId: result.memberId, pin: result.pin };
  }
  const currentHash = hashClientOnePin(currentPin);
  if (!currentHash || access.pinHash !== currentHash) {
    throw new AppError('Current PIN is incorrect', 401, 'INVALID_PIN');
  }
  const pin = resolveClientOnePinInput(newPin);
  if (pin === normalizeClientOnePin(currentPin)) {
    throw new AppError('New PIN must be different from the current PIN', 400, 'VALIDATION_ERROR');
  }
  const pinHash = hashClientOnePin(pin);
  const clash = await ClientOneAccess.findOne({ pinHash, isActive: true, revokedAt: null });
  if (clash && String(clash._id) !== String(access._id)) {
    throw new AppError('That PIN is already in use. Choose a different 6-digit PIN.', 409, 'PIN_IN_USE');
  }
  const memberClash = await ClientOneMember.findOne({ pinHash, status: 'active' });
  if (memberClash) {
    throw new AppError('That PIN is already in use. Choose a different 6-digit PIN.', 409, 'PIN_IN_USE');
  }
  const row = await ClientOneAccess.findOne({ _id: access._id, isActive: true, revokedAt: null });
  if (!row) throw new AppError('Session no longer valid', 401, 'UNAUTHORIZED');
  row.pinHash = pinHash;
  row.rotatedAt = new Date().toISOString();
  row.failedAttempts = 0;
  row.lockedUntil = null;
  await row.save();
  return { accessId: row.accessId, pin };
}

/** A member with no password of their own, or still on the retired one, must choose one after signing in. */
async function requireOwnPassword(member) {
  if (trimStr(member.passwordHash)
    && !(await verifyClientOnePassword(CLIENT_ONE_RETIRED_PASSWORD, member.passwordHash))) return;
  member.passwordHash = '';
  // Without this a blank is ignored on save and the old password would stay.
  member.__clearKeys = ['passwordHash'];
  member.mustChangePassword = true;
}

/**
 * Authenticated member self-service password change (clears mustChangePassword).
 * A member without a password sets the first one here, but only in a session opened with their PIN.
 */
export async function changeClientOnePassword(member, { currentPassword, newPassword, signedInWithPin = false } = {}) {
  if (!member?._id) {
    throw new AppError('Sign in required', 401, 'UNAUTHORIZED');
  }
  const current = normalizeClientOnePassword(currentPassword);
  const next = assertClientOnePasswordShape(newPassword);
  const firstPassword = !trimStr(member.passwordHash);
  if (firstPassword ? !signedInWithPin : isRetiredClientOnePassword(current)) {
    throw new AppError('Sign out, then sign in with your 6-digit PIN to set your password', 403, 'PIN_REQUIRED');
  }
  if (!firstPassword && !(await verifyClientOnePassword(current, member.passwordHash))) {
    throw new AppError('Current password is incorrect', 401, 'INVALID_PASSWORD');
  }
  if (isRetiredClientOnePassword(next)) {
    throw new AppError('That is the old starting password. Please choose a different one.', 400, 'VALIDATION_ERROR');
  }
  if (await verifyClientOnePassword(next, member.passwordHash)) {
    throw new AppError('New password must be different from the current password', 400, 'VALIDATION_ERROR');
  }
  const row = await ClientOneMember.findOne({ _id: member._id });
  if (!row) throw new AppError('Member not found', 404, 'NOT_FOUND');
  row.passwordHash = await hashClientOnePassword(next);
  row.mustChangePassword = false;
  await row.save();
  return row;
}

function isMemberLocked(member) {
  if (!member?.lockedUntil) return false;
  const until = new Date(member.lockedUntil).getTime();
  return Number.isFinite(until) && until > Date.now();
}

async function registerFailedMemberPin(member) {
  const next = Number(member.failedAttempts || 0) + 1;
  member.failedAttempts = next;
  if (next >= MAX_FAILED) {
    member.lockedUntil = new Date(Date.now() + LOCK_MS).toISOString();
    member.failedAttempts = 0;
  }
  await member.save();
}

/**
 * Verify Client One external login: mobile/email + 6-digit PIN or password.
 * Optional accessId scopes the lookup to one programme grant.
 * @returns {{ access: object, member: object }}
 */
export async function verifyClientOnePin({
  pin,
  password = '',
  accessId = '',
  identifier = '',
  mobile = '',
  email = '',
} = {}) {
  const {
    findActiveMemberByLoginIdentifier,
    normalizeClientOneLoginIdentifier,
  } = await import('./clientOne.members.js');

  const rawIdentifier = trimStr(identifier) || trimStr(mobile) || trimStr(email);
  if (!normalizeClientOneLoginIdentifier(rawIdentifier)) {
    throw new AppError('Enter your mobile number or email address', 400, 'VALIDATION_ERROR');
  }

  const pinHash = hashClientOnePin(pin);
  const rawPassword = normalizeClientOnePassword(password);
  const usingPassword = Boolean(rawPassword) && !pinHash;
  const usingPin = Boolean(pinHash);
  if (!usingPin && !usingPassword) {
    throw new AppError('Enter your 6-digit PIN or password', 400, 'VALIDATION_ERROR');
  }
  // Same answer for everyone, so it does not reveal who has an account.
  if (usingPassword && isRetiredClientOnePassword(rawPassword)) {
    throw new AppError(
      'The old starting password no longer works. Sign in with your 6-digit PIN, then set your own password. If you do not have a PIN, ask your administrator for a new one.',
      403,
      'STARTING_PASSWORD_BLOCKED',
    );
  }

  let member = await findActiveMemberByLoginIdentifier(rawIdentifier, { accessId });

  // Fallback: Client Master SPOC + programme PIN (same values ops set under SPOC & Communication).
  if (!member && usingPin) {
    const { findAccessBySpocIdentifierAndPinHash, ensureSpocMemberForAccess } = await import(
      './clientOne.members.js'
    );
    const matched = await findAccessBySpocIdentifierAndPinHash(rawIdentifier, pinHash);
    if (matched?.access) {
      if (trimStr(accessId) && trimStr(matched.access.accessId) !== trimStr(accessId)) {
        throw new AppError('Invalid mobile/email or credentials', 401, 'INVALID_CREDENTIALS');
      }
      member = await ensureSpocMemberForAccess(matched.access, matched.master, {
        pinHash: matched.access.pinHash,
      });
    }
  }

  if (!member) {
    throw new AppError('Invalid mobile/email or credentials', 401, 'INVALID_CREDENTIALS');
  }
  if (isMemberLocked(member)) {
    throw new AppError('Too many attempts. Try again later.', 429, 'PIN_LOCKED');
  }

  const ownActive = await findActiveAccessForMaster(member.clientMasterId);
  const ownStored = member.accessId ? await getAccessByAccessId(member.accessId) : null;
  let access = ownActive
    || (ownStored && String(ownStored.clientMasterId) === String(member.clientMasterId) ? ownStored : null);
  if (trimStr(accessId)) {
    const requested = await getAccessByAccessId(accessId);
    if (!requested || String(requested.clientMasterId) !== String(member.clientMasterId)) {
      throw new AppError('Invalid mobile/email or credentials', 401, 'INVALID_CREDENTIALS');
    }
    access = ownActive || requested;
  }

  let ok = false;
  if (usingPin) {
    ok = member.pinHash === pinHash;
    // Programme PIN is the Client Master SPOC credential. It must not sign in
    // another User Base member or replace that member's personal PIN.
    const isSpoc = member.source === 'client_master_spoc';
    if (!ok && isSpoc && access?.pinHash && access.pinHash === pinHash) {
      ok = true;
    }
  } else {
    ok = await verifyClientOnePassword(rawPassword, member.passwordHash);
  }
  if (!ok) {
    await registerFailedMemberPin(member);
    throw new AppError('Invalid mobile/email or credentials', 401, 'INVALID_CREDENTIALS');
  }
  await requireOwnPassword(member);
  if (!access || access.isActive === false || access.revokedAt) {
    throw new AppError('Programme access is not active', 403, 'ACCESS_INACTIVE');
  }
  if (access.expiresAt && new Date(access.expiresAt).getTime() < Date.now()) {
    throw new AppError('This Client One access has expired', 403, 'ACCESS_EXPIRED');
  }

  member.failedAttempts = 0;
  member.lockedUntil = null;
  member.lastLoginAt = new Date().toISOString();
  await member.save();
  return { access, member, signedInWithPin: usingPin };
}

export function signClientOneSession(access, {
  preview = false, actor = null, master = null, member = null, signedInWithPin = false,
} = {}) {
  const programmeFeatures = normalizeClientOneFeatures(access.features);
  const features = preview
    ? programmeFeatures
    : resolveEffectiveFeatures(access, member);
  const campBookers = normalizeCampBookers(access.campBookers);
  const moduleVisibility = normalizeModuleVisibility(access.moduleVisibility);
  const bookCampsAllowed = canBookCamps(access, member);
  const isPreview = preview === true;
  const keys = master ? programmeKeysFromMaster(master) : null;
  const displayName = trimStr(keys?.displayName)
    || trimStr(access.displayName)
    || trimStr(access.clientName);
  const brand = keys?.portalBrandImage || access.portalBrandImage || null;
  const portalBrandImageUrl = toSignedUploadUrl(trimStr(brand?.url || ''))
    || trimStr(brand?.url || '');
  // Method / Division always prefer live Client Master Program Configuration when loaded.
  const programName = trimStr(keys?.programName) || trimStr(access.programName);
  const campName = normalizeCampName(keys?.campName || access.campName || 'BMD');
  const clientName = trimStr(keys?.clientName) || trimStr(access.clientName);
  const payload = {
    typ: isPreview ? 'client_one_preview' : 'client_one',
    accessId: access.accessId,
    clientMasterId: String(access.clientMasterId),
    clientId: String(keys?.clientId || access.clientId),
    programName,
    campName,
    clientName,
    mode: isPreview ? 'preview' : 'external',
  };
  if (member?._id) {
    payload.memberId = String(member._id);
    payload.memberLevel = member.level;
    payload.memberName = trimStr(member.fullName);
    if (signedInWithPin) payload.signedInWithPin = true;
  }
  if (isPreview && (actor?.email || actor?.id)) {
    payload.previewBy = actor.email || String(actor.id);
  }
  const token = jwt.sign(payload, env.jwtAccessSecret, { expiresIn: SESSION_TTL });
  const memberDto = member?._id
    ? {
      id: String(member._id),
      fullName: trimStr(member.fullName),
      mobile: trimStr(member.mobile),
      designation: trimStr(member.designation),
      level: member.level,
      parentId: member.parentId ? String(member.parentId) : null,
      regions: Array.isArray(member.regions) ? member.regions : [],
      locations: Array.isArray(member.locations) ? member.locations : [],
      clientHqIds: Array.isArray(member.clientHqIds) ? member.clientHqIds.map(String) : [],
      status: member.status === 'inactive' ? 'inactive' : 'active',
      mustChangePassword: member.mustChangePassword === true,
      hasPassword: Boolean(trimStr(member.passwordHash)),
    }
    : null;
  return {
    token,
    expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    mode: isPreview ? 'preview' : 'external',
    client: {
      name: clientName,
      displayName,
      portalBrandImageUrl,
      programName,
      campName,
      method: campName,
      accessId: access.accessId,
      clientMasterId: String(access.clientMasterId),
      features,
      programmeFeatures,
      campBookers,
      moduleVisibility,
      canBookCamps: bookCampsAllowed,
      member: memberDto,
    },
    member: memberDto,
    features,
    programmeFeatures,
    campBookers,
    moduleVisibility,
    canBookCamps: bookCampsAllowed,
  };
}

/** Staff preview: programme-scoped session without PIN (RBAC enforced by caller). */
export async function mintClientOnePreviewSession(master, actor = {}) {
  if (!master?._id) throw new AppError('Client master is required', 400, 'VALIDATION_ERROR');
  const keys = programmeKeysFromMaster(master);
  if (!keys.clientId || !keys.programName || !keys.campName) {
    throw new AppError(
      'Client Master needs Client, Division / Therapy, and Method before Client One preview',
      400,
      'VALIDATION_ERROR',
    );
  }
  const existing = await findActiveAccessForMaster(master._id);
  const accessLike = {
    accessId: existing?.accessId || `preview:${master._id}`,
    clientMasterId: master._id,
    clientId: keys.clientId,
    clientName: keys.clientName,
    displayName: keys.displayName,
    portalBrandImage: keys.portalBrandImage,
    programName: keys.programName,
    campName: keys.campName,
    features: normalizeClientOneFeatures(existing?.features),
    isActive: true,
    revokedAt: null,
  };
  return signClientOneSession(accessLike, { preview: true, actor, master });
}

export function verifyClientOneSessionToken(raw) {
  const token = String(raw || '').trim();
  if (!token) throw new AppError('Sign in required', 401, 'UNAUTHORIZED');
  let decoded;
  try {
    decoded = jwt.verify(token, env.jwtAccessSecret);
  } catch {
    throw new AppError('Session expired. Enter your PIN again.', 401, 'UNAUTHORIZED');
  }
  if (
    (decoded?.typ !== 'client_one' && decoded?.typ !== 'client_one_preview')
    || !decoded.accessId
  ) {
    throw new AppError('Invalid Client One session', 401, 'UNAUTHORIZED');
  }
  return decoded;
}

export function isClientOnePreviewToken(decoded) {
  return decoded?.typ === 'client_one_preview' || decoded?.mode === 'preview';
}

/** Resolve programme access for either external PIN session or staff preview. */
export async function resolveClientOneSessionAccess(decoded) {
  if (isClientOnePreviewToken(decoded)) {
    const masterId = decoded.clientMasterId;
    if (!masterId) throw new AppError('Invalid Client One preview session', 401, 'UNAUTHORIZED');
    const master = await loadClientMasterOrThrow(masterId);
    if (master.isActive === false) {
      throw new AppError('This programme is inactive', 403, 'ACCESS_INACTIVE');
    }
    const keys = programmeKeysFromMaster(master);
    const existing = await findActiveAccessForMaster(master._id);
    return {
      accessId: existing?.accessId || decoded.accessId || `preview:${master._id}`,
      clientMasterId: master._id,
      clientId: keys.clientId,
      clientName: keys.clientName,
      programName: keys.programName,
      campName: keys.campName,
      features: normalizeClientOneFeatures(existing?.features),
      isActive: true,
      revokedAt: null,
      isPreview: true,
    };
  }

  const access = await getAccessByAccessId(decoded.accessId);
  if (!access || access.isActive === false || access.revokedAt) {
    throw new AppError('Session no longer valid', 401, 'UNAUTHORIZED');
  }
  access.isPreview = false;
  if (decoded.memberId) {
    const member = await ClientOneMember.findOne({
      _id: String(decoded.memberId),
      clientMasterId: access.clientMasterId,
    });
    if (!member || member.status === 'inactive') {
      throw new AppError('Session no longer valid', 401, 'UNAUTHORIZED');
    }
    access.sessionMember = member;
  } else {
    access.sessionMember = null;
  }
  return access;
}

export function toClientOneCampDto(camp) {
  if (!camp) return null;
  const row = typeof camp.toObject === 'function' ? camp.toObject() : { ...camp };
  return {
    _id: row._id,
    campId: row.campId || '',
    campDate: row.campDate || '',
    startTime: row.startTime || '',
    endTime: row.endTime || '',
    campSlot: row.campSlot || '',
    status: row.status || '',
    lifecycleStage: row.lifecycleStage || '',
    requestReviewStatus: row.requestReviewStatus || '',
    assignmentStatus: row.assignmentStatus || '',
    executionStatus: row.executionStatus || row.effectiveExecutionStatus || '',
    effectiveExecutionStatus: row.effectiveExecutionStatus || row.executionStatus || '',
    clientName: row.clientName || '',
    campaignType: row.campaignType || '',
    campaignName: row.campaignName || '',
    campAddress: row.campAddress || '',
    city: row.city || '',
    cityId: row.cityId || '',
    state: row.state || '',
    stateId: row.stateId || '',
    district: row.district || '',
    districtId: row.districtId || '',
    zone: row.zone || '',
    pincode: row.pincode || '',
    doctorName: row.doctorName || '',
    doctorCode: row.doctorCode || '',
    speciality: row.speciality || '',
    hq: row.hq || '',
    expectedPatients: row.expectedPatients ?? null,
    remarks: row.remarks || '',
    contactPersonLevel: row.contactPersonLevel || '',
    hcwName: row.hcwName || '',
    hcwContact: row.hcwContact || '',
    hcwCategory: row.hcwCategory || '',
    contactPersons: Array.isArray(row.contactPersons) ? row.contactPersons : [],
    fieldPersonName: row.fieldPersonName || '',
    fieldPersonPhone: row.fieldPersonPhone || '',
    inTime: row.inTime || '',
    outTime: row.outTime || '',
    chargeableStatus: row.chargeableStatus || '',
    punctuality: normalizePunctuality(row.punctuality),
    attire: row.attire || '',
    actualPatients: row.actualPatients ?? null,
    cancellationBy: row.cancellationBy || row.cancelledBy || '',
    cancelledBy: row.cancelledBy || row.cancellationBy || '',
    requestDate: row.requestDate || '',
    submittedAt: row.submittedAt || '',
    closureReasonCategory: row.closureReasonCategory || '',
    closureSubReason: row.closureSubReason || row.closureReasonCode || '',
    isOverdue: Boolean(row.isOverdue),
    analytics: clientOneCampAnalytics(row),
  };
}

/** Same buckets the dashboard charts count, so drill-down rows match the cards. */
function clientOneCampAnalytics(camp = {}) {
  const clinicRaw = classifyExecutedClinicBucket(camp);
  const status = String(camp.status || '').toLowerCase();
  let hero = 'Planned';
  if (clinicRaw === 'Executed' || status === 'executed') hero = 'Executed';
  else if (
    clinicRaw === 'Cancelled by Client'
    || clinicRaw === 'Cancelled by Tylo'
    || status === 'cancelled'
    || status === 'rejected'
  ) hero = 'Cancelled';
  return {
    hero,
    clinic: clinicRaw || 'Planned',
    billing: classifyFinalBillingBucket(camp),
    requestTimeline: classifyRequestTimelineBucket(camp) || '',
    extraHours: classifyExtraHoursBucket(camp) || '',
    punctuality: classifyPunctualityBucket(camp) || '',
    tyloReason: clinicRaw === 'Cancelled by Tylo' ? resolveTyloCancellationReasonLabel(camp) : '',
  };
}

function indiaYmd(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function addCalendarDays(isoDay, days) {
  const [y, m, d] = String(isoDay).split('-').map(Number);
  const next = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + days));
  const yy = next.getUTCFullYear();
  const mm = String(next.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(next.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function defaultDashboardWindow(now = new Date()) {
  const today = indiaYmd(now);
  return { from: `${today.slice(0, 8)}01`, to: today };
}

export async function loadScopedCamps(access, { from, to, member = null } = {}) {
  let filter = buildCampScopeFilter(access);
  const sessionMember = member || access?.sessionMember || null;
  if (sessionMember) {
    const { applyMemberCampVisibility } = await import('./clientOne.members.js');
    filter = applyMemberCampVisibility(filter, sessionMember);
  }
  if (from || to) {
    filter.campDate = {};
    if (from) filter.campDate.$gte = String(from).slice(0, 10);
    if (to) filter.campDate.$lte = String(to).slice(0, 10);
  }
  const rows = await CampOpsCamp.find(filter);
  return Array.isArray(rows) ? rows : [];
}

function campPlain(raw) {
  return typeof raw?.toObject === 'function' ? raw.toObject() : raw;
}

function parseIsoDay(value) {
  const raw = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const ms = Date.parse(`${raw}T12:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

function daysBetweenIso(fromValue, toValue) {
  const fromMs = parseIsoDay(fromValue);
  const toMs = parseIsoDay(toValue);
  if (fromMs == null || toMs == null) return null;
  return Math.round((toMs - fromMs) / 86400000);
}

function bumpCount(map, key, by = 1) {
  const label = String(key || '').trim() || 'Unspecified';
  map.set(label, (map.get(label) || 0) + by);
}

function slicesFromCountMap(map, order = []) {
  const total = [...map.values()].reduce((sum, n) => sum + n, 0);
  const keys = order.length
    ? order.filter((k) => map.has(k) || order.includes(k))
    : [...map.keys()].sort((a, b) => (map.get(b) || 0) - (map.get(a) || 0));
  const seen = new Set();
  const rows = [];
  for (const label of keys) {
    if (seen.has(label)) continue;
    seen.add(label);
    const value = map.get(label) || 0;
    if (!order.length && value <= 0) continue;
    rows.push({
      label,
      value,
      pct: total > 0 ? Math.round((value / total) * 1000) / 10 : 0,
    });
  }
  if (order.length) {
    for (const [label, value] of map.entries()) {
      if (seen.has(label) || value <= 0) continue;
      rows.push({
        label,
        value,
        pct: total > 0 ? Math.round((value / total) * 1000) / 10 : 0,
      });
    }
  }
  return { total, slices: rows };
}

/** Final Billing: Camp One chargeability buckets with Pending shown as Planned. */
function classifyFinalBillingBucket(camp = {}) {
  const bucket = classifyChargeabilityBucket(camp.chargeableStatus);
  return bucket === 'Pending' ? 'Planned' : bucket;
}

/** Request lead days: requestDate (fallback submittedAt) → campDate. */
function classifyRequestTimelineBucket(camp = {}) {
  const requestAnchor = camp.requestDate
    || String(camp.submittedAt || '').slice(0, 10)
    || '';
  const leadDays = daysBetweenIso(requestAnchor, camp.campDate);
  if (leadDays == null) return null;
  return leadDays < 5 ? 'Less than 5 Days' : '5 or more Days';
}

/** Extra Hours: Camp One overtime hours — within 4 vs more than 4. */
function classifyExtraHoursBucket(camp = {}) {
  if (!isCampExecutedForPayout(camp)) return null;
  const derived = computeLifecycleDerived(camp, { pricing: campSnapshotPricing(camp) });
  const extraHours = Number.isFinite(Number(derived.extraHours))
    ? Number(derived.extraHours)
    : Number(camp.extraHours);
  if (!Number.isFinite(extraHours)) return null;
  return extraHours <= 4 ? 'Within 4 hours' : 'More than 4 hours';
}

function classifyExecutedClinicBucket(camp = {}) {
  const closure = resolveCancelledClosureExecutionStatus(camp);
  if (closure === 'Cancelled by Client') return 'Cancelled by Client';
  if (closure === 'Cancelled by Tylo') return 'Cancelled by Tylo';
  if (isCampExecutedForPayout(camp) || String(camp.status || '').toLowerCase() === 'executed') {
    return 'Executed';
  }
  return null;
}

/** Map Cancelled by Tylo camps to Cancel camp Reason dropdown values. */
function resolveTyloCancellationReasonLabel(camp = {}) {
  const category = String(camp.closureReasonCategory || '').trim();
  if (category && CANCELLED_BY_TYLO_REASON_LABELS.includes(category)) {
    return category;
  }

  const code = normalizeClosureSubReason(
    camp.closureSubReason || camp.closureReasonCode || camp.cancellationReason || '',
  );
  if (code) {
    const tree = CAMP_CLOSURE_TAXONOMY['Cancelled by Tylo'] || {};
    for (const [reasonLabel, reasons] of Object.entries(tree)) {
      const match = (reasons || []).find((item) => item.value === code);
      if (match) return reasonLabel;
    }
  }

  if (category && findClosureSubReason('Cancelled by Tylo', category, code)) {
    return category;
  }

  return 'Other';
}

function resolveMrName(camp = {}) {
  const contacts = Array.isArray(camp.contactPersons) ? camp.contactPersons : [];
  const tm = contacts.find((person) => {
    const level = String(person?.level || person?.role || person?.code || '').toLowerCase();
    return level.includes('territory')
      || level.includes('manager')
      || level === 'tm'
      || level === 'mr'
      || level.includes('tbm');
  });
  return String(tm?.name || camp.fieldPersonName || '').trim();
}

function leaderboardFromMap(map, limit = 3) {
  return [...map.values()]
    .map((row) => ({
      name: row.name,
      state: row.state || '—',
      camps: row.camps,
      patients: row.patients,
      avgPatients: row.camps > 0
        ? Math.round((row.patients / row.camps) * 10) / 10
        : 0,
    }))
    .sort((a, b) => b.patients - a.patients || b.camps - a.camps || a.name.localeCompare(b.name))
    .slice(0, limit);
}

export function computeClientOneKpis(camps = [], { from, to, now = new Date() } = {}) {
  const today = indiaYmd(now);
  const until = addCalendarDays(today, 7);

  let total = 0;
  let approved = 0;
  let executed = 0;
  let cancelled = 0;
  let cancelledByClient = 0;
  let cancelledByTylo = 0;
  let pending = 0;
  let upcoming = 0;
  let chargeable = 0;
  let nonChargeable = 0;
  let eligibleExecuted = 0;
  let patientsScreened = 0;
  const doctorNames = new Set();

  for (const raw of camps) {
    const camp = campPlain(raw);
    total += 1;
    const status = String(camp.status || '').toLowerCase();
    const date = String(camp.campDate || '').slice(0, 10);
    const patients = Number(camp.actualPatients ?? camp.patientsCount);
    if (Number.isFinite(patients) && patients > 0) patientsScreened += patients;
    const doctor = String(camp.doctorName || '').trim();
    if (doctor) doctorNames.add(doctor.toLowerCase());

    const clinicBucket = classifyExecutedClinicBucket(camp);
    if (clinicBucket === 'Executed' || status === 'executed') {
      executed += 1;
      eligibleExecuted += 1;
    } else if (clinicBucket === 'Cancelled by Client') {
      cancelled += 1;
      cancelledByClient += 1;
    } else if (clinicBucket === 'Cancelled by Tylo') {
      cancelled += 1;
      cancelledByTylo += 1;
    } else if (status === 'cancelled' || status === 'rejected') {
      cancelled += 1;
    } else if (status === 'approved') {
      approved += 1;
      if (date && date >= today) eligibleExecuted += 1;
    } else if (status === 'pending_review' || !status) {
      pending += 1;
    } else {
      pending += 1;
    }

    if (date && date >= today && date <= until && status !== 'cancelled' && status !== 'rejected') {
      upcoming += 1;
    }

    const billing = classifyFinalBillingBucket(camp);
    if (billing === 'Chargeable') chargeable += 1;
    else if (billing === 'Non-Chargeable') nonChargeable += 1;
  }

  const completionRate = eligibleExecuted > 0
    ? Math.round((executed / eligibleExecuted) * 1000) / 10
    : null;

  return {
    from: from || null,
    to: to || null,
    total,
    campCount: total,
    patientsScreened,
    uniqueDoctors: doctorNames.size,
    approved,
    executed,
    cancelled,
    cancelledByClient,
    cancelledByTylo,
    pending,
    upcoming7Days: upcoming,
    executionCompletionPct: completionRate,
    chargeable,
    nonChargeable,
  };
}

/**
 * Client One dashboard charts + leaderboards.
 * Buckets reuse Camp One classifiers / closure taxonomy — no parallel status model.
 */
export function computeClientOneDashboardAnalytics(camps = []) {
  const requestMap = new Map();
  const billingMap = new Map();
  const punctualityMap = new Map();
  const extraHoursMap = new Map();
  const executedMap = new Map();
  const tyloCancelReasonMap = new Map();
  const doctorMap = new Map();
  const mrMap = new Map();

  for (const raw of camps) {
    const camp = campPlain(raw) || {};
    const patients = Number(camp.actualPatients ?? camp.patientsCount);
    const patientCount = Number.isFinite(patients) && patients > 0 ? patients : 0;
    const state = String(camp.state || '').trim();

    const requestBucket = classifyRequestTimelineBucket(camp);
    if (requestBucket) bumpCount(requestMap, requestBucket);

    bumpCount(billingMap, classifyFinalBillingBucket(camp));
    bumpCount(punctualityMap, classifyPunctualityBucket(camp));

    const extraBucket = classifyExtraHoursBucket(camp);
    if (extraBucket) bumpCount(extraHoursMap, extraBucket);

    const clinicBucket = classifyExecutedClinicBucket(camp);
    if (clinicBucket) {
      bumpCount(executedMap, clinicBucket);
      if (clinicBucket === 'Cancelled by Tylo') {
        bumpCount(tyloCancelReasonMap, resolveTyloCancellationReasonLabel(camp));
      }
    }

    const doctor = String(camp.doctorName || '').trim();
    if (doctor) {
      const key = doctor.toLowerCase();
      const row = doctorMap.get(key) || { name: doctor, state: '', camps: 0, patients: 0 };
      row.camps += 1;
      row.patients += patientCount;
      if (!row.state && state) row.state = state;
      doctorMap.set(key, row);
    }

    const mr = resolveMrName(camp);
    if (mr) {
      const key = mr.toLowerCase();
      const row = mrMap.get(key) || { name: mr, state: '', camps: 0, patients: 0 };
      row.camps += 1;
      row.patients += patientCount;
      if (!row.state && state) row.state = state;
      mrMap.set(key, row);
    }
  }

  return {
    charts: {
      requestTimeline: slicesFromCountMap(requestMap, ['Less than 5 Days', '5 or more Days']),
      finalBilling: slicesFromCountMap(billingMap, ['Chargeable', 'Non-Chargeable', 'Planned']),
      punctuality: slicesFromCountMap(punctualityMap, [
        'Pending',
        'Cancelled',
        ...PUNCTUALITY_RATINGS,
      ]),
      extraHours: slicesFromCountMap(extraHoursMap, ['Within 4 hours', 'More than 4 hours']),
      executedClinics: slicesFromCountMap(executedMap, [
        'Executed',
        'Cancelled by Client',
        'Cancelled by Tylo',
      ]),
      tyloCancellation: slicesFromCountMap(
        tyloCancelReasonMap,
        CANCELLED_BY_TYLO_REASON_LABELS,
      ),
    },
    leaderboards: {
      doctors: leaderboardFromMap(doctorMap, 3),
      mrs: leaderboardFromMap(mrMap, 3),
    },
  };
}

export async function loadClientMasterOrThrow(id) {
  const row = await CampOpsClientMaster.findOne({ _id: id, isDeleted: false });
  if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
  // Brand is Client-canonical — hydrate onto the program row for existing session builders.
  if (row.clientId) {
    const client = await CampOpsClient.findOne({ _id: row.clientId, isDeleted: false });
    const brand = resolvePortalBrandImage(client, row);
    if (brand) row.portalBrandImage = brand;
  }
  return row;
}
