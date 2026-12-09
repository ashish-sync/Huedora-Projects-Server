import { defineCollection } from '../../store/filedb.js';

/**
 * Client One portal access — one active grant per Client Master programme.
 * PIN is stored hashed only; plaintext is returned once on mint/rotate.
 * Retained as programme-level config; member PINs are separate (client_one_members).
 */
export const ClientOneAccess = defineCollection('client_one_access', {
  clientMasterId: null,
  clientId: null,
  clientName: '',
  programName: '',
  campName: '',
  accessId: '',
  pinHash: '',
  label: '',
  isActive: true,
  expiresAt: null,
  createdById: null,
  createdByEmail: '',
  rotatedAt: null,
  revokedAt: null,
  failedAttempts: 0,
  lockedUntil: null,
  lastLoginAt: null,
  /** Per-programme Client One feature gates (staff-configurable). */
  features: null,
  /**
   * Organogram levels allowed to book camps (User Base).
   * Main login is gated by Portal permissions (deviceBooking).
   * Shape: { zonal, regional, area, territory } — booleans.
   */
  campBookers: null,
  /**
   * Visibility Matrix — which Client One modules each hierarchy tier can see.
   * Shape: { zonal|regional|area|territory: { dashboard, campTracker, … } }
   */
  moduleVisibility: null,
  /**
   * Optional device booking HQ/City restrictions for this programme access.
   * Empty = inherit all client-authorised locations (may only narrow, never expand).
   * Shape: [{ hqId, cityId, hqName, cityName }]
   */
  deviceGeoGrants: [],
});

/**
 * Client One User Base members — HO / Regional / Location organogram.
 * Per-member PIN (hashed); plaintext returned only on create / rotate.
 */
export const ClientOneMember = defineCollection('client_one_members', {
  clientMasterId: null,
  clientId: null,
  accessId: '',
  fullName: '',
  mobile: '',
  email: '',
  designation: '',
  /** ho | regional | location */
  level: 'ho',
  parentId: null,
  /** Region / state labels for Regional (and inherited context). */
  regions: [],
  /** Location / branch labels for Location level. */
  locations: [],
  pinHash: '',
  /** Optional bcrypt password (alternative to 6-digit PIN at login). */
  passwordHash: '',
  /** True while the member is still on the shared starting password. */
  mustChangePassword: false,
  /** active | inactive */
  status: 'active',
  failedAttempts: 0,
  lockedUntil: null,
  lastLoginAt: null,
  createdByMemberId: null,
  createdByAccessId: '',
  /** client_master_spoc | '' — SPOC synced from Client Master for portal login */
  source: '',
  /** Mapped Client HQ ids (Client One) — not Device / HCW bases. */
  clientHqIds: [],
  updatedAt: null,
});
