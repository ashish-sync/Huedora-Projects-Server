import { AppError } from '../../utils/helpers.js';
import { idsEqual } from '../../utils/entityIds.js';
import { HqMaster } from './hq.model.js';

function trimStr(v) {
  return v == null ? '' : String(v).trim();
}

/**
 * Validate operational HQ + city pair for Device Inventory mapping.
 * No-op when both empty (geo optional until scheduling is needed).
 */
export async function assertOperationalHqCityPair({ hqId, cityId, requireBoth = false } = {}) {
  const hq = trimStr(hqId);
  const city = trimStr(cityId);
  if (!hq && !city) {
    if (requireBoth) {
      throw new AppError('Operational HQ and city are required', 400, 'VALIDATION_ERROR');
    }
    return { hqId: null, cityId: null, hq: null };
  }
  if (!hq || !city) {
    throw new AppError('Operational HQ and city must be set together', 400, 'VALIDATION_ERROR');
  }
  const row = await HqMaster.findOne({ _id: hq, isDeleted: false, isActive: true });
  if (!row) throw new AppError('HQ not found or inactive', 400, 'VALIDATION_ERROR');
  const allowed = Array.isArray(row.cityIds) ? row.cityIds.map(String) : [];
  if (allowed.length && !allowed.some((id) => idsEqual(id, city))) {
    throw new AppError('City is not served by this HQ', 400, 'HQ_CITY_NOT_ALLOWED');
  }
  return { hqId: row._id, cityId: city, hq: row };
}
