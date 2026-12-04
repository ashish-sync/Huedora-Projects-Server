import { defineCollection } from '../../store/filedb.js';
import { softDelete, archiveFields } from '../common/counter.model.js';

/**
 * Confirmed (or cancelled) booking hold on one asset serial for a time window.
 * Linked to a Camp One camp when confirmed from Client One.
 */
export const DeviceBookingReservation = defineCollection('device_booking_reservations', {
  ...softDelete,
  ...archiveFields,
  assetId: null,
  deviceMasterId: null,
  clientId: null,
  clientMasterId: null,
  campId: null,
  /** YYYY-MM-DD (IST camp date) */
  campDate: '',
  startAt: null,
  endAt: null,
  startTime: '',
  endTime: '',
  /** soft_lock | confirmed | cancelled */
  status: 'confirmed',
  softLockExpiresAt: null,
  softLockHolderId: null,
  softLockToken: '',
  cancelledAt: null,
  cancelledBy: null,
  cancelChannel: '',
  cancelReason: '',
});
