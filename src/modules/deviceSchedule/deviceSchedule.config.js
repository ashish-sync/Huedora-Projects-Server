import { env } from '../../config/env.js';

/** Org defaults — overridable later per client/HQ without rewriting callers. */
export const DEVICE_SCHEDULE_DEFAULTS = Object.freeze({
  lockTtlMinutes: 10,
  pendingCampReservationSlaHours: 72,
  locationVerificationValidityDays: 7,
  /** V1 auto-allocation statuses (P3): Available only + valid location verification. */
  autoAllocateStatuses: Object.freeze(['Available']),
});

/**
 * Production scheduling commits require real Mongo transactions (fail closed).
 * Non-prod defaults to allowing file/memory atomic fallback for local tests.
 * Set REQUIRE_SCHEDULE_TX=true in non-prod to exercise the hard gate.
 */
export function requireMongoTransactionsForScheduling() {
  if (env.isProd) return true;
  return String(process.env.REQUIRE_SCHEDULE_TX || '').toLowerCase() === 'true';
}

export function locationVerificationExpiryIso(verifiedAt = new Date(), validityDays = DEVICE_SCHEDULE_DEFAULTS.locationVerificationValidityDays) {
  const start = verifiedAt instanceof Date ? verifiedAt : new Date(verifiedAt);
  const days = Number(validityDays);
  const ms = (Number.isFinite(days) && days > 0 ? days : DEVICE_SCHEDULE_DEFAULTS.locationVerificationValidityDays) * 24 * 60 * 60 * 1000;
  return new Date(start.getTime() + ms).toISOString();
}
