import { defineCollection } from '../../store/filedb.js';
import { softDelete } from '../common/counter.model.js';

export const DeviceMaster = defineCollection('device_masters', {
  ...softDelete,
  isActive: true,
  name: '',
  assetType: null, // Ownership Type: Client Owned | Tylo Owned | Rented Asset
  description: null,
  cost: null, // Asset Value
  purchaseMonth: null, // MM/YYYY
  serialNumber: null,
  agreementStatus: 'Not Initiated', // Asset Status
  custody: null, // Asset Custody
  custodianName: null,
  custodianContact: null,
  custodianCity: null,
  custodianState: null,
  quantity: 1,
  /** Product Master link (LogisticsProduct) */
  productId: null,
  /** Device Scheduling defaults (serial may override). */
  schedule: {
    maxCampsPerDay: 2,
    operatingHours: { start: '09:00', end: '19:00' },
    minDurationMinutes: 60,
    turnaroundMinutes: 30,
    allocationStrategy: 'geo_lru_serial',
  },
});
