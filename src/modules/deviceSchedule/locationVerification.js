import { AppError } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { idsEqual } from '../../utils/entityIds.js';
import { Asset } from '../assets/asset.model.js';
import { HqMaster } from './hq.model.js';
import { AssetLocationVerification, AssetOperationalTransfer } from './deviceSchedule.model.js';
import { locationVerificationExpiryIso, DEVICE_SCHEDULE_DEFAULTS } from './deviceSchedule.config.js';

function trimStr(v) {
  return v == null ? '' : String(v).trim();
}

async function revokeCurrentVerification(assetId, actor, reason) {
  const current = await AssetLocationVerification.findOne({
    assetId,
    isCurrent: true,
    isDeleted: false,
  });
  if (!current) return null;
  current.isCurrent = false;
  current.revokedAt = new Date().toISOString();
  current.revokedBy = actor?._id || null;
  current.revokeReason = trimStr(reason) || 'revoked';
  current.updatedBy = actor?._id;
  await current.save();
  return current;
}

/**
 * Create/refresh Asset One physical-location verification (V1).
 */
export async function verifyAssetPhysicalLocation({
  assetId,
  hqId,
  cityId,
  cityName = '',
  actor,
  requestId,
  validityDays = DEVICE_SCHEDULE_DEFAULTS.locationVerificationValidityDays,
}) {
  const asset = await Asset.findOne({ _id: assetId, isDeleted: false });
  if (!asset) throw new AppError('Asset not found', 404, 'NOT_FOUND');

  const hq = await HqMaster.findOne({ _id: hqId, isDeleted: false, isActive: true });
  if (!hq) throw new AppError('HQ not found or inactive', 400, 'VALIDATION_ERROR');

  const cityIdStr = trimStr(cityId);
  if (!cityIdStr) throw new AppError('cityId is required', 400, 'VALIDATION_ERROR');

  const allowed = Array.isArray(hq.cityIds) ? hq.cityIds.map(String) : [];
  if (allowed.length && !allowed.some((id) => idsEqual(id, cityIdStr))) {
    throw new AppError('City is not served by this HQ', 400, 'HQ_CITY_NOT_ALLOWED');
  }

  const operationalHqId = asset.operationalHqId;
  const assignedCityId = asset.assignedCityId;
  if (!operationalHqId || !assignedCityId) {
    throw new AppError(
      'Asset must have operational HQ and assigned city before location verification',
      400,
      'ASSET_GEO_INCOMPLETE',
    );
  }
  if (!idsEqual(operationalHqId, hqId) || !idsEqual(assignedCityId, cityIdStr)) {
    throw new AppError(
      'Verified location must match asset operational HQ and assigned city',
      400,
      'LOCATION_ASSET_GEO_MISMATCH',
    );
  }

  await revokeCurrentVerification(assetId, actor, 'superseded_by_new_verification');

  const verifiedAt = new Date();
  const row = await AssetLocationVerification.create({
    assetId: asset._id,
    hqId: hq._id,
    cityId: cityIdStr,
    hqName: trimStr(hq.name) || trimStr(hq.code),
    cityName: trimStr(cityName),
    verifiedAt: verifiedAt.toISOString(),
    verifiedBy: actor?._id || null,
    verifiedByName: actor?.fullName || actor?.email || '',
    expiresAt: locationVerificationExpiryIso(verifiedAt, validityDays),
    isCurrent: true,
    source: 'asset_one_manual',
    createdBy: actor?._id,
    updatedBy: actor?._id,
  });

  asset.currentLocationVerificationId = row._id;
  asset.updatedBy = actor?._id;
  await asset.save();

  await writeAudit({
    actorId: actor?._id,
    actorEmail: actor?.email,
    action: 'DEVICE_SCHEDULE.VERIFY_LOCATION',
    entityType: 'Asset',
    entityId: asset._id,
    after: {
      verificationId: row._id,
      hqId: row.hqId,
      cityId: row.cityId,
      expiresAt: row.expiresAt,
    },
    requestId,
  });

  return row;
}

/**
 * Operational HQ/City transfer (V1 Asset One workflow) — always revokes verification.
 */
export async function transferAssetOperationalGeo({
  assetId,
  toHqId,
  toCityId,
  toCityName = '',
  reason,
  actor,
  requestId,
}) {
  const asset = await Asset.findOne({ _id: assetId, isDeleted: false });
  if (!asset) throw new AppError('Asset not found', 404, 'NOT_FOUND');

  const hq = await HqMaster.findOne({ _id: toHqId, isDeleted: false, isActive: true });
  if (!hq) throw new AppError('Destination HQ not found or inactive', 400, 'VALIDATION_ERROR');

  // HQ-pool model: city is optional inventory metadata (not required for allocate).
  const cityIdStr = trimStr(toCityId);
  const allowed = Array.isArray(hq.cityIds) ? hq.cityIds.map(String) : [];
  if (cityIdStr && allowed.length && !allowed.some((id) => idsEqual(id, cityIdStr))) {
    throw new AppError('Destination city is not served by this HQ', 400, 'HQ_CITY_NOT_ALLOWED');
  }

  const fromHqId = asset.operationalHqId || null;
  const fromCityId = asset.assignedCityId || null;

  const revoked = await revokeCurrentVerification(
    assetId,
    actor,
    trimStr(reason) || 'operational_hq_city_transfer',
  );

  asset.operationalHqId = hq._id;
  asset.assignedCityId = cityIdStr || '';
  asset.currentLocationVerificationId = null;
  const prevLoc = asset.location && typeof asset.location === 'object' ? { ...asset.location } : {};
  delete prevLoc.toObject;
  asset.location = {
    ...prevLoc,
    city: trimStr(toCityName) || (cityIdStr ? prevLoc.city : '') || '',
    hqId: String(hq._id),
    cityId: cityIdStr || '',
  };
  asset.updatedBy = actor?._id;
  await asset.save();

  const transfer = await AssetOperationalTransfer.create({
    assetId: asset._id,
    fromHqId,
    fromCityId,
    toHqId: hq._id,
    toCityId: cityIdStr,
    reason: trimStr(reason),
    transferredAt: new Date().toISOString(),
    transferredBy: actor?._id || null,
    verificationRevoked: Boolean(revoked),
    createdBy: actor?._id,
    updatedBy: actor?._id,
  });

  await writeAudit({
    actorId: actor?._id,
    actorEmail: actor?.email,
    action: 'DEVICE_SCHEDULE.OPERATIONAL_TRANSFER',
    entityType: 'Asset',
    entityId: asset._id,
    before: { operationalHqId: fromHqId, assignedCityId: fromCityId },
    after: {
      operationalHqId: asset.operationalHqId,
      assignedCityId: asset.assignedCityId,
      transferId: transfer._id,
      verificationRevoked: Boolean(revoked),
    },
    requestId,
  });

  return { asset, transfer, revokedVerification: revoked };
}
