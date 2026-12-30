import { queryCollection } from '../../store/persistence.js';

/** Every In/Out field buildDashboard and the warehouse lookup read. Files, addresses and notes stay in the database. */
export const DASHBOARD_ROW_FIELDS = [
  'entryType', 'adjustmentType', 'qty', 'invoiceAmount', 'perUnitCost',
  'productType', 'inventoryType', 'productName', 'itemName', 'deviceName', 'partName',
  'transactionDate', 'transactionDateTime', 'campDate', 'createdAt',
  'empId', 'hcwId', 'employeeName', 'recipientName', 'name', 'hcwName',
  'city', 'recipientCity', 'toCity', 'machineCity', 'state', 'recipientState', 'toState',
  'fromCity', 'warehouseCity', 'sourceCity', 'fromState', 'warehouseState', 'sourceState',
  'warehouseId', 'sourceWarehouseId',
  'trackingType', 'trackingKind', 'expiryApplicable', 'expiryDate', 'expDate',
  'inventoryReversedAt',
];

const PROJECTION = Object.fromEntries(DASHBOARD_ROW_FIELDS.map((field) => [field, 1]));

const createdTime = (row) => new Date(row.createdAt || 0).getTime() || 0;

/**
 * All live In/Out entries, newest first. Never cap this: the dashboards add these rows up,
 * so a limit silently drops older entries from the totals.
 */
export async function loadDashboardRows() {
  const { data } = await queryCollection('logistics_in_out_entries', {
    filter: { isDeleted: false },
    projection: PROJECTION,
    count: false,
  });
  // Sorted here: sorting the whole collection in MongoDB can hit its sort memory limit.
  // A parcel that came back is in the warehouse again, not issued.
  return data.filter((row) => !row.inventoryReversedAt).sort((a, b) => createdTime(b) - createdTime(a));
}
