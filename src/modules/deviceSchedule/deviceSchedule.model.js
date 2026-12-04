import { defineCollection } from '../../store/filedb.js';
import { softDelete, archiveFields } from '../common/counter.model.js';

/** Asset One physical-location verification (V1 — no Movement One dependency). */
export const AssetLocationVerification = defineCollection('asset_location_verifications', {
  ...softDelete,
  ...archiveFields,
  assetId: null,
  hqId: null,
  cityId: null,
  hqName: '',
  cityName: '',
  verifiedAt: null,
  verifiedBy: null,
  verifiedByName: '',
  expiresAt: null,
  isCurrent: false,
  revokedAt: null,
  revokedBy: null,
  revokeReason: '',
  source: 'asset_one_manual',
});

/** Lightweight Asset One operational HQ/City transfer history (V1). */
export const AssetOperationalTransfer = defineCollection('asset_operational_transfers', {
  ...softDelete,
  ...archiveFields,
  assetId: null,
  fromHqId: null,
  fromCityId: null,
  toHqId: null,
  toCityId: null,
  reason: '',
  transferredAt: null,
  transferredBy: null,
  verificationRevoked: true,
});

export const DeviceEntitlement = defineCollection('device_entitlements', {
  ...softDelete,
  ...archiveFields,
  clientId: null,
  deviceMasterId: null,
  isActive: true,
});

/** Client-authorised operational HQ + City pairs (company-level). */
export const ClientDeviceGeoGrant = defineCollection('client_device_geo_grants', {
  ...softDelete,
  ...archiveFields,
  clientId: null,
  hqId: null,
  cityId: null,
  hqName: '',
  cityName: '',
  isActive: true,
});

export const DeviceProgrammeRequirement = defineCollection('device_programme_requirements', {
  ...softDelete,
  ...archiveFields,
  clientMasterId: null,
  clientId: null,
  deviceMasterId: null,
  qty: 1,
  mandatory: true,
  isActive: true,
});

export const DeviceSerialRestriction = defineCollection('device_serial_restrictions', {
  ...softDelete,
  ...archiveFields,
  assetId: null,
  clientId: null,
  clientMasterId: null,
  /** dedicated | exclude | allow_only_with_auth */
  mode: 'dedicated',
  reason: '',
  authorisedBy: null,
  isActive: true,
});

export const ClientOneHqCityGrant = defineCollection('client_one_hq_city_grants', {
  ...softDelete,
  ...archiveFields,
  memberId: null,
  clientId: null,
  hqId: null,
  cityId: null,
  isActive: true,
});

export const DeviceCalendarBlock = defineCollection('device_calendar_blocks', {
  ...softDelete,
  ...archiveFields,
  /** serial | hq */
  scope: 'serial',
  assetId: null,
  hqId: null,
  startAt: null,
  endAt: null,
  /** maintenance | repair | hq_closure | admin */
  kind: 'admin',
  reason: '',
  isActive: true,
  createdBy: null,
});

export const DeviceAllocationBatch = defineCollection('device_allocation_batches', {
  ...softDelete,
  ...archiveFields,
  campId: null,
  clientRequestId: '',
  /** locking | locked | confirmed | failed | released */
  status: 'locking',
  holderUserId: null,
  holderChannel: 'tylo',
  expiresAt: null,
  lines: [],
});

export const DeviceLock = defineCollection('device_locks', {
  ...softDelete,
  ...archiveFields,
  batchId: null,
  campId: null,
  deviceMasterId: null,
  assetId: null,
  startAt: null,
  endAt: null,
  expiresAt: null,
  /** active | converted | released | expired */
  status: 'active',
  clientRequestId: '',
  holderUserId: null,
  holderChannel: 'tylo',
  assetScheduleVersionAtLock: null,
});

export const DeviceReservation = defineCollection('device_reservations', {
  ...softDelete,
  ...archiveFields,
  batchId: null,
  lockId: null,
  campId: null,
  deviceMasterId: null,
  assetId: null,
  startAt: null,
  endAt: null,
  /**
   * confirmed | cancelled | completed | no_show | superseded | released
   */
  status: 'confirmed',
  clientRequestId: '',
  replacedByReservationId: null,
  policySnapshot: null,
  slaAnchorAt: null,
});

export const DeviceScheduleOutbox = defineCollection('device_schedule_outbox', {
  ...softDelete,
  eventVersion: 1,
  eventType: '',
  payload: null,
  /** pending | processed | failed */
  status: 'pending',
  createdAt: null,
  processedAt: null,
  error: '',
});

export const ServiceModelMapping = defineCollection('service_model_mappings', {
  ...softDelete,
  ...archiveFields,
  legacyCampType: '',
  /** hcw_and_device | hcw_only | device_only | neither */
  canonical: '',
  /** mapped | blocked_unmapped */
  mappingStatus: 'blocked_unmapped',
  isActive: true,
});
