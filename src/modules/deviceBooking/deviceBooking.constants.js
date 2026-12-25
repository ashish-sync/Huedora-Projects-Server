/**
 * Device Availability & Booking — Stage 1 constants.
 * Bookable unit = Asset serial. Explicit client authorisation only.
 */

/** Per-serial allocation modes (Asset One). */
export const BOOKING_ALLOCATION_TYPES = Object.freeze({
  SHARED: 'shared',
  DEDICATED: 'dedicated',
  GENERAL: 'general',
});

export const BOOKING_ALLOCATION_TYPE_LIST = Object.freeze([
  BOOKING_ALLOCATION_TYPES.SHARED,
  BOOKING_ALLOCATION_TYPES.DEDICATED,
  BOOKING_ALLOCATION_TYPES.GENERAL,
]);

/** Asset One statuses (agreementStatus) that mean the machine is gone, with their older spellings. */
export const OUT_OF_USE_ASSET_STATUSES = Object.freeze([
  'Lost/Stolen',
  'Lost',
  'Stolen',
  'Untraceable',
  'Non Traceable',
  'Non-traceable',
  'Nontraceable',
  'End of Life',
]);

/**
 * Statuses that must never appear on the Client One booking calendar.
 * Includes canonical Asset One values plus legacy / display aliases.
 */
export const NON_BOOKABLE_ASSET_STATUSES = Object.freeze([
  'Non Traceable',
  'Non-traceable',
  'Nontraceable',
  'Under Repairs',
  'Under Repair',
  'Repair',
  'Maintenance',
  'Lost/Stolen',
  'Lost',
  'Stolen',
  'Untraceable',
  'End of Life',
  'Retired',
  'Disposed',
  'Purchased',
  'Received',
  'Warehouse',
]);

/** Statuses allowed on the booking calendar (allowlist — safer than deny-only). */
export const BOOKABLE_ASSET_STATUSES = Object.freeze([
  'Available',
]);

/** Operating window (IST wall clock on camp date). */
export const BOOKING_DAY_START_MINUTES = 7 * 60; // 07:00
export const BOOKING_DAY_END_MINUTES = 22 * 60; // 22:00
export const BOOKING_GAP_MINUTES = 60;

export const DEVICE_BOOKING_DEFAULTS = Object.freeze({
  /** New assets default to unrestricted booking until Shared/Dedicated is assigned. */
  allocationType: BOOKING_ALLOCATION_TYPES.GENERAL,
  dayStartMinutes: BOOKING_DAY_START_MINUTES,
  dayEndMinutes: BOOKING_DAY_END_MINUTES,
  gapMinutes: BOOKING_GAP_MINUTES,
  softLockMinutes: 2,
  pollMinMs: 3000,
  pollMaxMs: 8000,
});
