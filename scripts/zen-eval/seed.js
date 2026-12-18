/** Made-up TYLO ONE data for the Zen question test set. Nothing here is a real person or company. */
import { User } from '../../src/modules/users/user.model.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from '../../src/modules/campOps/campOps.model.js';
import { FinanceCommercialDocument, FinanceInvoice } from '../../src/modules/finance/finance.model.js';
import { AssetRequest } from '../../src/modules/assetRequests/assetRequest.model.js';
import { Agreement } from '../../src/modules/agreements/agreement.model.js';
import { Asset } from '../../src/modules/assets/asset.model.js';
import { LogisticsInOutEntry, LogisticsStockItem, LogisticsWarehouse } from '../../src/modules/logistics/logistics.model.js';

/** Every question is asked at this moment: Friday 18-12-2026, 12:00 PM IST. */
export const NOW = new Date('2026-12-18T06:30:00.000Z');
export const SUNRISE = 'Sunrise Pharma Limited';
export const MERIDIAN = 'Meridian Healthcare Pvt Ltd';

const STATES = {
  executed: { lifecycleStage: 'execution', assignmentStatus: 'Assigned', executionStatus: 'Marked Executed', hcwName: 'Asha Patil' },
  client: { status: 'cancelled', lifecycleStage: 'execution', assignmentStatus: 'Assigned', executionStatus: 'Cancelled by Client', cancelledBy: 'brand', hcwName: 'Asha Patil' },
  tylo: { status: 'cancelled', lifecycleStage: 'execution', assignmentStatus: 'Assigned', executionStatus: 'Cancelled by Tylo', cancelledBy: 'khw', hcwName: 'Ravi Deshmukh' },
  planned: { lifecycleStage: 'execution', assignmentStatus: 'Assigned', hcwName: 'Ravi Deshmukh' },
  unassigned: { lifecycleStage: 'assignment', assignmentStatus: 'Unassigned', hcwName: '' },
};
/** client, date, city, state */
const CAMPS = [
  [SUNRISE, '2026-11-04', 'Pune', 'executed'],
  [SUNRISE, '2026-11-09', 'Pune', 'executed'],
  [SUNRISE, '2026-11-12', 'Mumbai', 'executed'],
  [SUNRISE, '2026-11-18', 'Mumbai', 'client'],
  [SUNRISE, '2026-11-24', 'Pune', 'tylo'],
  [SUNRISE, '2026-12-01', 'Pune', 'executed'],
  [SUNRISE, '2026-12-03', 'Pune', 'executed'],
  [SUNRISE, '2026-12-07', 'Mumbai', 'executed'],
  [SUNRISE, '2026-12-08', 'Pune', 'client'],
  [SUNRISE, '2026-12-09', 'Mumbai', 'client'],
  [SUNRISE, '2026-12-10', 'Pune', 'tylo'],
  [SUNRISE, '2026-12-11', 'Nagpur', 'tylo'],
  [SUNRISE, '2026-12-22', 'Pune', 'unassigned'],
  [MERIDIAN, '2026-11-05', 'Nagpur', 'executed'],
  [MERIDIAN, '2026-11-06', 'Nagpur', 'executed'],
  [MERIDIAN, '2026-11-16', 'Pune', 'executed'],
  [MERIDIAN, '2026-11-17', 'Pune', 'client'],
  [MERIDIAN, '2026-11-25', 'Pune', 'client'],
  [MERIDIAN, '2026-11-26', 'Pune', 'tylo'],
  [MERIDIAN, '2026-12-02', 'Nagpur', 'executed'],
  [MERIDIAN, '2026-12-09', 'Pune', 'tylo'],
  [MERIDIAN, '2026-12-21', 'Nagpur', 'unassigned'],
  [MERIDIAN, '2026-12-23', 'Nagpur', 'unassigned'],
];
/** Payouts sent to finance: camp date + client → [amount, paid?] */
const PAYOUTS = {
  [`${SUNRISE}|2026-11-04`]: [2500, true],
  [`${SUNRISE}|2026-11-09`]: [2500, false],
  [`${SUNRISE}|2026-12-01`]: [3000, false],
  [`${SUNRISE}|2026-12-03`]: [3200, false],
  [`${MERIDIAN}|2026-12-02`]: [4100, false],
};

export async function seedZenEval() {
  const user = await User.create({ email: 'eval@tylo.local', fullName: 'Eval Person', systemRole: 'Super Admin', isActive: true });
  for (const [name, programName, spocName] of [[SUNRISE, 'Bone Health', 'Priya Nair'], [MERIDIAN, 'Heart Care', 'Sunil Joshi']]) {
    const client = await CampOpsClient.create({ name });
    await CampOpsClientMaster.create({ clientId: String(client._id), clientName: name, programName, spocName, spocNumber: '9876543210', spocEmail: 'spoc@example.test' });
  }
  for (const [i, [clientName, campDate, city, state]] of CAMPS.entries()) {
    const [amount, paid] = PAYOUTS[`${clientName}|${campDate}`] || [];
    await CampOpsCamp.create({
      campId: `C-${1001 + i}`, clientName, campDate, city, state: 'Maharashtra', startTime: '09:00', endTime: '13:00', status: 'approved',
      ...STATES[state],
      ...(amount
        ? {
            lifecycleStage: 'financial', campAmount: amount, paidAmount: paid ? amount : 0, submittedToFinanceAt: `${campDate}T12:00:00.000Z`,
            paymentSubmitStatus: 'payment_confirmed', financePaymentStatus: paid ? 'paid' : 'not_paid',
          }
        : {}),
    });
  }
  const invoice = (documentNumber, recipientName, grandTotal, documentDate, dueDate, extra = {}) =>
    FinanceCommercialDocument.create({
      documentType: 'client_invoice', documentNumber, recipientName, status: 'Issued', paymentStatus: 'Unpaid', grandTotal, paidAmount: 0, documentDate, dueDate, ...extra,
    });
  await invoice('INV-101', SUNRISE, 50000, '2026-10-01', '2026-11-01');
  await invoice('INV-102', SUNRISE, 20000, '2026-12-02', '2027-01-02');
  await invoice('INV-103', MERIDIAN, 30000, '2026-11-05', '2026-12-05');
  await invoice('INV-104', MERIDIAN, 7000, '2026-11-20', '2026-12-20', { paymentStatus: 'Paid', paidAmount: 7000 });
  await FinanceInvoice.create({ billNumber: 'VB-1', vendorName: 'Quick Couriers', status: 'approved', totalAmount: 5000, paidAmount: 1000, billDate: '2026-12-01', dueDate: '2026-12-10' });
  await FinanceInvoice.create({ billNumber: 'VB-2', vendorName: 'Bluepeak Supplies', status: 'approved', totalAmount: 8200, paidAmount: 0, billDate: '2026-12-05', dueDate: '2027-01-05' });

  const request = (n, requestType, status, createdAt) =>
    AssetRequest.create({ requestNumber: `REQ-2612-000${n}`, requestType, status, requestorId: user._id, createdAt });
  await request(1, 'REPAIR', 'REQUESTED', '2026-12-04T06:00:00.000Z');
  await request(2, 'REPAIR', 'REQUESTED', '2026-12-05T06:00:00.000Z');
  await request(3, 'REPAIR', 'APPROVED', '2026-12-06T06:00:00.000Z');
  await request(4, 'HIRING', 'REQUESTED', '2026-12-07T06:00:00.000Z');
  await request(5, 'TRAINING', 'COMPLETED', '2026-12-08T06:00:00.000Z');

  const agreement = (n, status, partyName, extra = {}) =>
    Agreement.create({ agreementNumber: `AGR-00000${n}`, status, title: 'Device lease', partyName, ...extra });
  await agreement(1, 'SENT', 'Meera Clinic');
  await agreement(2, 'ACTIVE', 'Lotus Hospital', { endDate: '2027-01-05' });
  await agreement(3, 'ACTIVE', 'Meera Clinic', { endDate: '2027-01-10' });
  await agreement(4, 'ACTIVE', 'Lotus Hospital', { endDate: '2026-12-01' });

  const device = (serialNumber, status) =>
    Asset.create({ deviceNameSnapshot: 'BMD Scanner', serialNumber, status, productType: 'Medical Device', agreementStatus: 'Agreement Signed', custody: 'Individual', custodianName: 'Ravi Deshmukh' });
  for (const [n, status] of [[1, 'Repair'], [2, 'Repair'], [3, 'Repair'], [4, 'Available'], [5, 'Assigned']]) await device(`SN-000${n}`, status);

  const wh = await LogisticsWarehouse.create({ name: 'Pune Warehouse' });
  await LogisticsStockItem.create({ name: 'Round Lancets', warehouseId: wh._id, quantity: 900, status: 'Available' });
  await LogisticsStockItem.create({ name: 'Glucose Strips', warehouseId: wh._id, quantity: 40, status: 'Available' });
  const move = (n, entryType, qty, transactionDate, extra = {}) =>
    LogisticsInOutEntry.create({ uniqueKey: `TXN-0004${n}`, productName: 'Round Lancets', warehouseId: wh._id, entryType, qty, transactionDate, ...extra });
  await move(1, 'Inward', 1000, '2026-12-05');
  await move(2, 'Outward', 60, '2026-12-06', { dispatchStatus: 'POD Booked' });
  await move(3, 'Outward', 25, '2026-12-07', { dispatchStatus: 'Delivered' });
  await move(4, 'Outward', 15, '2026-11-06', { dispatchStatus: 'Delivered' });
  return user;
}
