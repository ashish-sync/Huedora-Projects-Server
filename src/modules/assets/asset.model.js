import { defineCollection } from '../../store/filedb.js';
import { softDelete, archiveFields } from '../common/counter.model.js';

export const Asset = defineCollection('assets', {
  ...softDelete,
  ...archiveFields,
  quantity: 1,
  status: 'Available',
  /** Product Master type — agreements/custody only for Medical / Non-Medical Device */
  productType: 'Medical Device',
  location: {},
  currency: 'INR',
  hcwId: null,
  contactId: null,
  activeAgreementId: null,
  openMovementId: null,
  openRepairId: null,
  openMaintenanceId: null,
  /** Repair in progress — see assetRepair.js. Dates are YYYY-MM-DD. */
  repairExpectedReturn: '',
  repairFromAgreementStatus: '',
  repairRequestId: null,
  repairStartedAt: null,
  /** asset (Asset One) | request (Request One) */
  repairStartedBy: '',
  /** Device Scheduling — operational geography (not warehouse). */
  operationalHqId: null,
  /** Geo master State(s) for booking coverage (Asset One Device booking). */
  operationalStateId: null,
  operationalStateName: '',
  operationalStateIds: [],
  operationalStateNames: [],
  /** Selected covering districts across chosen state(s). */
  operationalDistrictIds: [],
  operationalDistrictNames: [],
  assignedCityId: null,
  /**
   * Device booking allocation (per serial).
   * shared | dedicated | general — see deviceBooking.constants.js
   * Default general = unrestricted until Shared/Dedicated is assigned.
   */
  bookingAllocationType: 'general',
  /** CampOpsClient ids allowed to book this serial (shared multi / dedicated single). */
  bookingClientIds: [],
  /** Monotonic fencing for lock/reservation CAS. */
  scheduleVersion: 0,
  currentLocationVerificationId: null,
  /** Optional per-serial schedule overrides (null = inherit Device Master). */
  scheduleOverrides: null,
});
