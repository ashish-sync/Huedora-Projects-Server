/**
 * V2 extension point: Movement One readiness plugs in here.
 * V1 implementation uses Asset One physical-location verification only —
 * never invent a second source of truth beside the active verification row.
 */

import { AssetLocationVerification } from './deviceSchedule.model.js';
import { DEVICE_SCHEDULE_DEFAULTS } from './deviceSchedule.config.js';
import { idsEqual } from '../../utils/entityIds.js';

export function isVerificationCurrentlyValid(verification, now = new Date()) {
  if (!verification || verification.isDeleted || verification.revokedAt) return false;
  if (!verification.isCurrent) return false;
  if (!verification.verifiedAt || !verification.expiresAt) return false;
  const exp = Date.parse(verification.expiresAt);
  if (!Number.isFinite(exp) || exp <= now.getTime()) return false;
  return true;
}

/**
 * @returns {Promise<{
 *   ready: boolean,
 *   reason: string,
 *   verification: object|null,
 *   source: 'asset_one_verification' | 'movement_one'
 * }>}
 */
export async function evaluateLogisticsReadiness({
  assetId,
  requiredHqId,
  requiredCityId,
  now = new Date(),
} = {}) {
  if (!assetId) {
    return { ready: false, reason: 'ASSET_REQUIRED', verification: null, source: 'asset_one_verification' };
  }

  const verification = await AssetLocationVerification.findOne({
    assetId,
    isCurrent: true,
    isDeleted: false,
  });

  if (!isVerificationCurrentlyValid(verification, now)) {
    return {
      ready: false,
      reason: 'LOCATION_VERIFICATION_INVALID',
      verification: verification || null,
      source: 'asset_one_verification',
    };
  }

  if (requiredHqId && !idsEqual(verification.hqId, requiredHqId)) {
    return {
      ready: false,
      reason: 'LOCATION_HQ_MISMATCH',
      verification,
      source: 'asset_one_verification',
    };
  }

  if (requiredCityId && !idsEqual(verification.cityId, requiredCityId)) {
    return {
      ready: false,
      reason: 'LOCATION_CITY_MISMATCH',
      verification,
      source: 'asset_one_verification',
    };
  }

  return {
    ready: true,
    reason: 'OK',
    verification,
    source: 'asset_one_verification',
    validityDays: DEVICE_SCHEDULE_DEFAULTS.locationVerificationValidityDays,
  };
}
