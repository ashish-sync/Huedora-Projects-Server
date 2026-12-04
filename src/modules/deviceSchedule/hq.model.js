import { defineCollection } from '../../store/filedb.js';
import { softDelete, archiveFields } from '../common/counter.model.js';

/**
 * Device / HCW Base (Master One).
 * Location of a device or the HCW who has custody — not a Client HQ and not a warehouse.
 * Covering cities define where this base can serve.
 */
export const HqMaster = defineCollection('hq_masters', {
  ...softDelete,
  ...archiveFields,
  code: '',
  name: '',
  /** Covering city ids for this Device / HCW Base. */
  cityIds: [],
  /** Display labels parallel to cityIds (denormalized). */
  cityNames: [],
  timezone: 'Asia/Kolkata',
  workingDays: [1, 2, 3, 4, 5, 6],
  isActive: true,
});
