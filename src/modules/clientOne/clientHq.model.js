import { defineCollection } from '../../store/filedb.js';
import { softDelete, archiveFields } from '../common/counter.model.js';

/**
 * Client Territory (stored as client_hqs for API stability).
 * Named client coverage area: districts and/or cities.
 * Distinct from Device / HCW Base (Master One).
 */
export const ClientHq = defineCollection('client_hqs', {
  ...softDelete,
  ...archiveFields,
  clientId: null,
  code: '',
  name: '',
  /** Covering district ids (expands to all cities in those districts at booking time). */
  districtIds: [],
  districtNames: [],
  /** Extra covering city ids (optional when districts are set). */
  cityIds: [],
  cityNames: [],
  isActive: true,
});
