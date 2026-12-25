import { DEVICE_SCHEDULE_DEFAULTS } from './deviceSchedule.config.js';
import { idsEqual } from '../../utils/entityIds.js';
import { isUnderRepair } from '../assets/assetRepair.js';

/**
 * V1 auto-allocation gate for a single asset candidate (HQ pool model).
 * Eligible when asset has operational HQ matching booking HQ + allowed status.
 * City match and location verification are not hard gates.
 */
export async function assertAssetEligibleForAutoAllocation({
  asset,
  bookingHqId,
  allowedStatuses = DEVICE_SCHEDULE_DEFAULTS.autoAllocateStatuses,
} = {}) {
  const reasons = [];
  if (!asset || asset.isDeleted) {
    return { eligible: false, reasons: ['ASSET_MISSING'] };
  }

  const status = String(asset.status || '');
  if (!allowedStatuses.includes(status)) {
    reasons.push('STATUS_NOT_ALLOCATABLE');
  }
  if (isUnderRepair(asset)) {
    reasons.push('UNDER_REPAIR');
  }

  if (!asset.operationalHqId) {
    reasons.push('ASSET_HQ_INCOMPLETE');
  } else if (bookingHqId && !idsEqual(asset.operationalHqId, bookingHqId)) {
    reasons.push('OPERATIONAL_HQ_MISMATCH');
  }

  return {
    eligible: reasons.length === 0,
    reasons,
  };
}
