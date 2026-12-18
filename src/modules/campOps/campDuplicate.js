import { CampOpsCamp } from './campOps.model.js';
import {
  escapeRegex,
  formatMinutes,
  parseLocalDateInput,
  parseTimeToMinutes,
  trimStr,
} from './campOps.helpers.js';
import { normalizeCampName } from './campOps.constants.js';
import { idsEqual, normalizeEntityId } from '../../utils/entityIds.js';

export const DUPLICATE_CAMP_MESSAGE =
  'Duplicate Entry — A camp already exists with the same Client, Doctor, Division/Campaign Type, Method, Camp Date, and Start Time.';

/** @deprecated Status is not part of duplicate detection — all non-deleted camps block duplicates. */
export const DUPLICATE_BLOCKING_STATUSES = ['pending_review', 'approved', 'executed'];

export const DUPLICATE_KEY_LABEL = 'client, doctor, division, method, date, and start time';

/** Unit separator — Mongo-safe (NUL bytes can truncate index keys / stored values). */
export const DUPLICATE_KEY_SEPARATOR = '\u001f';

export const DUPLICATE_IDENTITY_FIELDS = [
  'clientId',
  'clientName',
  'doctorName',
  'campaignType',
  'campaignName',
  'campDate',
  'startTime',
];

/**
 * Request-stage fields that Assignment / Execution / Finance saves must not rewrite.
 * Full forms still POST these (often blank/defaulted) and would wipe address,
 * expected patients, and contact-person details after assignment.
 */
export const REQUEST_STAGE_PRESERVE_FIELDS = [
  'campAddress',
  'hospitalName',
  'clinicName',
  'googlePlaceId',
  'addressManualEntry',
  'city',
  'state',
  'district',
  'pincode',
  'latitude',
  'longitude',
  'stateId',
  'districtId',
  'cityId',
  'expectedPatients',
  'doctorCode',
  'speciality',
  'scCode',
  'mslNo',
  'campaignId',
  'endTime',
  'durationHours',
  'campSlot',
  'fieldPersonName',
  'fieldPersonPhone',
  'contactPersonLevel',
  'contactPersons',
  'hq',
  'zone',
  'source',
  'requestDate',
];

export class CampDuplicateError extends Error {
  constructor(existingCamp) {
    super(DUPLICATE_CAMP_MESSAGE);
    this.name = 'CampDuplicateError';
    this.code = 'DUPLICATE_CAMP';
    this.existingCamp = existingCamp;
  }
}

export function normalizeCampaignType(value = '') {
  return String(trimStr(value) || '').replace(/\s+/g, ' ').toLowerCase();
}

/** Method ("campaignName"), standardised the same way it is when a camp is saved. */
export function normalizeMethod(value = '') {
  return normalizeCampName(trimStr(value)).replace(/\s+/g, ' ').toLowerCase();
}

/** Canonical HH:mm — "9:00", "09:00:00", "9:00 AM", "9.00 AM" → comparable form. */
export function normalizeCampStartTime(value = '') {
  const raw = String(trimStr(value) || '');
  if (!raw) return '';
  const ampm = raw.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)$/i);
  if (ampm) {
    let hours = Number(ampm[1]);
    const minutes = Number(ampm[2] || 0);
    const period = ampm[3].toLowerCase();
    if (period === 'pm' && hours < 12) hours += 12;
    if (period === 'am' && hours === 12) hours = 0;
    return formatMinutes(hours * 60 + minutes);
  }
  const dotted = raw.match(/^(\d{1,2})\.(\d{2})(?::(\d{2}))?$/);
  if (dotted) {
    return formatMinutes(Number(dotted[1]) * 60 + Number(dotted[2]));
  }
  const mins = parseTimeToMinutes(raw);
  if (mins == null) return raw;
  return formatMinutes(mins);
}

/** Stable identity fingerprint for save-path skip / compare (same rules as duplicateKey). */
export function campIdentityFingerprint(camp = {}, client = null) {
  return buildCampDuplicateKey({
    clientId: camp.clientId || client?._id || client?.id,
    clientName: camp.clientName || client?.name,
    doctorName: camp.doctorName,
    campaignType: camp.campaignType,
    campaignName: camp.campaignName,
    campDate: camp.campDate,
    startTime: camp.startTime,
  });
}

export function normalizeClientName(value = '') {
  return String(trimStr(value) || '').replace(/\s+/g, ' ').toLowerCase();
}

export function normalizeDoctorName(value = '') {
  return String(trimStr(value) || '')
    .replace(/^\s*(dr\.?|doctor)\s+/i, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** Method may be blank (device bookings don't record one); the other five are needed for a key. */
export function buildCampDuplicateKey({
  clientId = '',
  clientName = '',
  doctorName = '',
  campaignType = '',
  campaignName = '',
  campDate = '',
  startTime = '',
} = {}) {
  const date = parseLocalDateInput(campDate) || '';
  const time = normalizeCampStartTime(startTime);
  const division = normalizeCampaignType(campaignType);
  const doctor = normalizeDoctorName(doctorName);
  const clientKey = normalizeEntityId(clientId) || normalizeClientName(clientName);
  if (!clientKey || !doctor || !division || !date || !time) return '';
  return [clientKey, doctor, division, normalizeMethod(campaignName), date, time].join(DUPLICATE_KEY_SEPARATOR);
}

export function campaignTypesMatch(row = {}, camp = {}) {
  const rowType = normalizeCampaignType(row.campaignType);
  const campType = normalizeCampaignType(camp.campaignType);
  if (!rowType || !campType) return false;
  return rowType === campType;
}

/** A camp saved without a method could be any method, so it still counts as a match. */
export function methodsMatch(row = {}, camp = {}) {
  const rowMethod = normalizeMethod(row.campaignName);
  const campMethod = normalizeMethod(camp.campaignName);
  return !rowMethod || !campMethod || rowMethod === campMethod;
}

export function startTimesMatch(row = {}, camp = {}) {
  const rowTime = normalizeCampStartTime(row.startTime);
  const campTime = normalizeCampStartTime(camp.startTime);
  if (!rowTime || !campTime) return false;
  return rowTime === campTime;
}

export function doctorsMatch(row = {}, camp = {}) {
  const rowDoctor = normalizeDoctorName(row.doctorName);
  const campDoctor = normalizeDoctorName(camp.doctorName);
  if (!rowDoctor || !campDoctor) return false;
  return rowDoctor === campDoctor;
}

export function clientsMatch(client = {}, camp = {}) {
  const clientId = normalizeEntityId(client?._id || client?.id || '');
  const campClientId = normalizeEntityId(camp?.clientId || '');
  if (clientId && campClientId && clientId === campClientId) {
    return true;
  }
  const clientName = normalizeClientName(client?.name || client?.clientName);
  const campName = normalizeClientName(camp?.clientName);
  return Boolean(clientName && campName && clientName === campName);
}

export function campDatesMatch(row = {}, camp = {}) {
  const rowDate = parseLocalDateInput(row?.campDate);
  const campDate = parseLocalDateInput(camp?.campDate);
  if (!rowDate || !campDate) return false;
  return rowDate === campDate;
}

export function duplicateRowFromCamp(camp = {}, client = null) {
  return {
    clientName: client?.name || camp.clientName,
    doctorName: camp.doctorName,
    campaignType: camp.campaignType,
    campaignName: camp.campaignName,
    campDate: camp.campDate,
    startTime: camp.startTime,
  };
}

export function attachDuplicateKey(doc = {}, { client = null } = {}) {
  const key = buildCampDuplicateKey({
    clientId: doc.clientId || client?._id || client?.id,
    clientName: doc.clientName || client?.name,
    doctorName: doc.doctorName,
    campaignType: doc.campaignType,
    campaignName: doc.campaignName,
    campDate: doc.campDate,
    startTime: doc.startTime,
  });
  if (key) doc.duplicateKey = key;
  else {
    if ('duplicateKey' in doc) delete doc.duplicateKey;
    doc.duplicateKey = undefined;
  }
  return doc;
}

function identityId(value) {
  if (value && typeof value === 'object') {
    return normalizeEntityId(value._id || value.$oid || value.id || '');
  }
  return normalizeEntityId(value);
}

function isExcludedCamp(camp, { excludeCampId = null, excludeId = null } = {}) {
  if (excludeId && idsEqual(identityId(camp._id), identityId(excludeId))) return true;
  if (excludeCampId && String(camp.campId || '') === String(excludeCampId)) return true;
  return false;
}

function campMatchesDuplicateRow(row, camp, client = null) {
  return (
    clientsMatch(client || { name: row?.clientName, clientName: row?.clientName }, camp)
    && campDatesMatch(row, camp)
    && campaignTypesMatch(row, camp)
    && methodsMatch(row, camp)
    && startTimesMatch(row, camp)
    && doctorsMatch(row, camp)
  );
}

/**
 * Duplicate = Client + Doctor Name + Division/Therapy + Method + Camp Date + Camp Start Time
 * against all non-deleted camps regardless of stage or status.
 */
export async function findExistingDuplicateCamp({
  client,
  row,
  excludeCampId = null,
  excludeId = null,
} = {}) {
  const campDate = parseLocalDateInput(row?.campDate);
  if (!campDate) return null;

  const startTime = normalizeCampStartTime(row?.startTime);
  if (!startTime) return null;

  const campaignType = trimStr(row?.campaignType);
  if (!campaignType) return null;

  const doctorName = trimStr(row?.doctorName);
  if (!doctorName) return null;

  const duplicateKey = buildCampDuplicateKey({
    clientId: client?._id || client?.id,
    clientName: client?.name || row?.clientName,
    doctorName,
    campaignType,
    campaignName: row?.campaignName,
    campDate,
    startTime,
  });

  if (duplicateKey) {
    const keyed = await CampOpsCamp.find({ isDeleted: false, duplicateKey });
    const keyedHit = keyed.find(
      (camp) => (
        !isExcludedCamp(camp, { excludeCampId, excludeId })
        && campMatchesDuplicateRow(row, camp, client)
      ),
    );
    if (keyedHit) return keyedHit;
  }

  const filter = {
    isDeleted: false,
    campDate,
  };

  if (client?._id) {
    filter.clientId = normalizeEntityId(client._id) || String(client._id);
  } else if (client?.name || row?.clientName) {
    const name = trimStr(client?.name || row?.clientName);
    filter.clientName = new RegExp(`^${escapeRegex(name)}$`, 'i');
  } else {
    return null;
  }

  const candidates = await CampOpsCamp.find(filter);
  return (
    candidates.find(
      (camp) => (
        !isExcludedCamp(camp, { excludeCampId, excludeId })
        && campMatchesDuplicateRow(row, camp, client)
      ),
    ) || null
  );
}

export async function assertNoDuplicateCamp({
  client,
  row,
  excludeCampId = null,
  excludeId = null,
} = {}) {
  const duplicate = await findExistingDuplicateCamp({
    client,
    row,
    excludeCampId,
    excludeId,
  });
  if (duplicate) throw new CampDuplicateError(duplicate);
}

const duplicateKeyLocks = new Map();

export async function withDuplicateKeyLock(key, fn) {
  if (!key) return fn();
  const prev = duplicateKeyLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  duplicateKeyLocks.set(key, prev.then(() => gate));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (duplicateKeyLocks.get(key) === gate) duplicateKeyLocks.delete(key);
  }
}

export function isMongoDuplicateKeyError(err) {
  return err?.code === 11000 && /duplicateKey|camp_duplicate_key_unique/i.test(String(err?.message || ''));
}

export async function createCampEnsuringNoDuplicate(CampModel, doc, { client = null, row = null } = {}) {
  const checkRow = {
    ...(row || duplicateRowFromCamp(doc, client)),
    // Compare the method that is actually being saved
    campaignName: doc.campaignName,
  };
  const key = buildCampDuplicateKey({
    clientId: client?._id || client?.id || doc.clientId,
    clientName: client?.name || checkRow?.clientName || doc.clientName,
    doctorName: checkRow?.doctorName,
    campaignType: checkRow?.campaignType,
    campaignName: checkRow?.campaignName,
    campDate: checkRow?.campDate,
    startTime: checkRow?.startTime,
  });
  if (key) doc.duplicateKey = key;
  else if ('duplicateKey' in doc) delete doc.duplicateKey;

  return withDuplicateKeyLock(key, async () => {
    await assertNoDuplicateCamp({ client, row: checkRow });

    const { campIdExists, isCampIdUniqueViolation, allocateCampId } = await import('./campIdSequence.js');

    const attemptCreate = async () => {
      const campId = String(doc.campId || '').trim();
      if (campId && (await campIdExists(campId))) {
        const conflict = new Error(`Camp ID already exists: ${campId}`);
        conflict.code = 'CAMP_ID_CONFLICT';
        throw conflict;
      }
      const created = await CampModel.create(doc);
      // Need-basis device snapshot — no-op when client mapping is not configured.
      try {
        const { syncCampDeviceRequirementSnapshot } = await import(
          '../deviceSchedule/clientMapping.js'
        );
        await syncCampDeviceRequirementSnapshot(created);
        if (
          Array.isArray(created.deviceRequirementsSnapshot)
          && (created.deviceRequirementsSnapshot.length
            || created.serviceModelMappingStatus
            || created.deviceAllocationStatus)
        ) {
          await created.save();
        }
      } catch (snapErr) {
        console.warn('[device-schedule] camp snapshot skipped:', snapErr?.message || snapErr);
      }
      return created;
    };

    try {
      return await attemptCreate();
    } catch (err) {
      if (isMongoDuplicateKeyError(err)) {
        const existing = await findExistingDuplicateCamp({ client, row: checkRow });
        throw new CampDuplicateError(existing || { campId: 'existing camp' });
      }
      // Unique campId collision: burn prior id, allocate once, single retry.
      if (isCampIdUniqueViolation(err)) {
        doc.campId = await allocateCampId(doc.campDate || checkRow?.campDate || new Date());
        try {
          return await attemptCreate();
        } catch (retryErr) {
          if (isMongoDuplicateKeyError(retryErr)) {
            const existing = await findExistingDuplicateCamp({ client, row: checkRow });
            throw new CampDuplicateError(existing || { campId: 'existing camp' });
          }
          throw retryErr;
        }
      }
      throw err;
    }
  });
}

export async function assertNoDuplicateOnCampSave(camp, { client = null } = {}) {
  const resolvedClient = client || { _id: camp.clientId, name: camp.clientName };
  const row = duplicateRowFromCamp(camp, resolvedClient);
  await assertNoDuplicateCamp({
    client: resolvedClient,
    row,
    excludeId: camp._id,
    excludeCampId: camp.campId,
  });
  attachDuplicateKey(camp, { client: resolvedClient });
}

export function buildDuplicatePreviewFlag(existingCamp) {
  if (!existingCamp) return null;
  return {
    campId: existingCamp.campId,
    id: existingCamp._id,
    status: existingCamp.status,
  };
}

export function formatDuplicateCampMessage(_existingCamp) {
  return DUPLICATE_CAMP_MESSAGE;
}

/** Partial unique index: active camps with a non-empty string duplicateKey. */
export const CAMP_DUPLICATE_INDEX_NAME = 'camp_duplicate_key_unique';

/**
 * MongoDB partial indexes do not support `$ne` / `$not`.
 * Empty keys must be absent/null in the document; the filter indexes only real strings.
 */
export const CAMP_DUPLICATE_INDEX_PARTIAL_FILTER = {
  isDeleted: false,
  duplicateKey: { $type: 'string' },
};

/**
 * Clear empty-string duplicateKey values so `$type: "string"` partial index is correct.
 */
export async function migrateEmptyCampDuplicateKeys(mongoDb) {
  if (!mongoDb) return { matched: 0, modified: 0 };
  const col = mongoDb.collection('tylo_camp_ops_camps');
  const result = await col.updateMany(
    { duplicateKey: { $in: ['', null] } },
    { $unset: { duplicateKey: '' } },
  );
  return {
    matched: result.matchedCount ?? result.n ?? 0,
    modified: result.modifiedCount ?? result.nModified ?? 0,
  };
}

function campCreatedMs(camp) {
  const t = Date.parse(camp?.createdAt || camp?.updatedAt || 0);
  return Number.isFinite(t) ? t : 0;
}

/**
 * Before creating the unique partial index: for each duplicateKey shared by 2+
 * active camps, keep the oldest row and $unset duplicateKey on the rest.
 * App-level duplicate checks still block new creates; index stays valid.
 */
export async function resolveCollidingCampDuplicateKeys(mongoDb) {
  if (!mongoDb) return { groups: 0, cleared: 0 };
  const col = mongoDb.collection('tylo_camp_ops_camps');
  const groups = await col
    .aggregate([
      {
        $match: {
          isDeleted: { $ne: true },
          duplicateKey: { $type: 'string', $gt: '' },
        },
      },
      {
        $group: {
          _id: '$duplicateKey',
          ids: { $push: '$_id' },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
    ])
    .toArray();

  let cleared = 0;
  for (const group of groups) {
    const docs = await col
      .find({ _id: { $in: group.ids }, isDeleted: { $ne: true } })
      .project({ _id: 1, createdAt: 1, updatedAt: 1, duplicateKey: 1 })
      .toArray();
    docs.sort(
      (a, b) =>
        campCreatedMs(a) - campCreatedMs(b)
        || String(a._id).localeCompare(String(b._id)),
    );
    const losers = docs.slice(1);
    for (const doc of losers) {
      const result = await col.updateOne(
        { _id: doc._id },
        { $unset: { duplicateKey: '' } },
      );
      if ((result.modifiedCount ?? result.nModified ?? 0) > 0) cleared += 1;
    }
  }

  return { groups: groups.length, cleared };
}

export async function ensureCampDuplicateIndex(mongoDb) {
  if (!mongoDb) {
    throw new Error('ensureCampDuplicateIndex requires an active MongoDB connection');
  }
  const col = mongoDb.collection('tylo_camp_ops_camps');
  const migration = await migrateEmptyCampDuplicateKeys(mongoDb);
  if (migration.modified) {
    console.log(
      `[db] Cleared ${migration.modified} empty camp duplicateKey value(s) before unique index`,
    );
  }

  const collisions = await resolveCollidingCampDuplicateKeys(mongoDb);
  if (collisions.cleared) {
    console.warn(
      `[db] Cleared ${collisions.cleared} colliding camp duplicateKey value(s) across ${collisions.groups} group(s) before unique index`,
    );
  }

  const spec = {
    unique: true,
    partialFilterExpression: CAMP_DUPLICATE_INDEX_PARTIAL_FILTER,
    name: CAMP_DUPLICATE_INDEX_NAME,
  };

  async function create() {
    await col.createIndex({ duplicateKey: 1 }, spec);
  }

  try {
    await create();
    console.log(`[db] Ensured Mongo index ${CAMP_DUPLICATE_INDEX_NAME}`);
    return { ok: true, name: CAMP_DUPLICATE_INDEX_NAME, migration, collisions };
  } catch (err) {
    const msg = String(err?.message || err);
    const isDupKey =
      err?.code === 11000
      || /E11000 duplicate key|dup key/i.test(msg);
    const conflict =
      err?.code === 85
      || err?.code === 86
      || /IndexOptionsConflict|IndexKeySpecsConflict|already exists|Expression not supported/i.test(msg);

    if (isDupKey) {
      // Race / missed group: resolve again, then recreate.
      const again = await resolveCollidingCampDuplicateKeys(mongoDb);
      if (again.cleared) {
        console.warn(
          `[db] Retry: cleared ${again.cleared} more colliding duplicateKey value(s)`,
        );
      }
      try {
        await col.dropIndex(CAMP_DUPLICATE_INDEX_NAME);
      } catch (dropErr) {
        if (!/index not found|ns not found/i.test(String(dropErr?.message || dropErr))) {
          /* index may never have finished building */
        }
      }
      await create();
      console.log(`[db] Ensured Mongo index ${CAMP_DUPLICATE_INDEX_NAME} after collision cleanup`);
      return {
        ok: true,
        name: CAMP_DUPLICATE_INDEX_NAME,
        migration,
        collisions: {
          groups: collisions.groups + again.groups,
          cleared: collisions.cleared + again.cleared,
        },
        retried: true,
      };
    }

    if (!conflict) {
      const wrapped = new Error(
        `Required Mongo index ${CAMP_DUPLICATE_INDEX_NAME} failed: ${msg}`,
      );
      wrapped.cause = err;
      throw wrapped;
    }
    try {
      await col.dropIndex(CAMP_DUPLICATE_INDEX_NAME);
    } catch (dropErr) {
      if (!/index not found|ns not found/i.test(String(dropErr?.message || dropErr))) {
        throw new Error(
          `Required Mongo index ${CAMP_DUPLICATE_INDEX_NAME} could not be replaced: ${dropErr?.message || dropErr}`,
        );
      }
    }
    await create();
    console.log(`[db] Recreated Mongo index ${CAMP_DUPLICATE_INDEX_NAME}`);
    return { ok: true, name: CAMP_DUPLICATE_INDEX_NAME, recreated: true, migration, collisions };
  }
}
