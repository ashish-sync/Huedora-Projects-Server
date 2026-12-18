/**
 * Demo Goods Issue / Goods Receipt rows for previewing the Movement One
 * "Locations & routes" India map on a local / QA data store.
 *
 *   node scripts/seed-movement-map-demo.js            # add (replaces earlier demo rows)
 *   node scripts/seed-movement-map-demo.js --remove   # remove all demo rows
 *
 * Every row has uniqueKey "DEMO-MAP-###" and demoTag "movement-map-demo".
 * Rows are NOT applied to stock (no inventoryAppliedAt, no ledger entries),
 * so warehouse balances and lots are untouched. Refuses to run in production.
 */
import { connectDb, disconnectDb } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { LogisticsInOutEntry, LogisticsWarehouse } from '../src/modules/logistics/logistics.model.js';

const DEMO_TAG = 'movement-map-demo';
const remove = process.argv.includes('--remove');

// [city, state, recipient, weight] — weight scales how much each city receives.
const DESTINATIONS = [
  ['Pune', 'Maharashtra', 'Pune Field Team', 9],
  ['Nagpur', 'Maharashtra', 'Vidarbha HCW Desk', 4],
  ['Delhi', 'Delhi', 'North Zone Hub', 8],
  ['Gurugram', 'Haryana', 'Gurugram Clinic Partner', 3],
  ['Jaipur', 'Rajasthan', 'Jaipur Camp Team', 5],
  ['Lucknow', 'Uttar Pradesh', 'Lucknow HCW Desk', 6],
  ['Patna', 'Bihar', 'Patna Field Team', 3],
  ['Kolkata', 'West Bengal', 'East Zone Hub', 6],
  ['Guwahati', 'Assam', 'North-East Desk', 2],
  ['Bhubaneswar', 'Odisha', 'Odisha Camp Team', 3],
  ['Ranchi', 'Jharkhand', 'Ranchi HCW Desk', 2],
  ['Raipur', 'Chhattisgarh', 'Raipur Field Team', 2],
  ['Bhopal', 'Madhya Pradesh', 'Bhopal Camp Team', 4],
  ['Indore', 'Madhya Pradesh', 'Indore Clinic Partner', 3],
  ['Ahmedabad', 'Gujarat', 'West Zone Hub', 6],
  ['Surat', 'Gujarat', 'Surat HCW Desk', 3],
  ['Hyderabad', 'Telangana', 'South-Central Hub', 7],
  ['Visakhapatnam', 'Andhra Pradesh', 'Vizag Field Team', 3],
  ['Bengaluru', 'Karnataka', 'South Zone Hub', 8],
  ['Chennai', 'Tamil Nadu', 'Chennai Camp Team', 7],
  ['Coimbatore', 'Tamil Nadu', 'Coimbatore HCW Desk', 3],
  ['Kochi', 'Kerala', 'Kerala Field Team', 4],
  ['Chandigarh', 'Chandigarh', 'Tricity Clinic Partner', 2],
  ['Srinagar', 'Jammu and Kashmir', 'Srinagar HCW Desk', 1],
  ['Goa', 'Goa', 'Goa Camp Team', 2],
];

const ITEMS = [
  ['Glucose Test Strips (50s)', 'Consumable', 18],
  ['Lancets (100s)', 'Consumable', 6],
  ['HbA1c Test Cartridge', 'Consumable', 220],
  ['Lipid Profile Strips', 'Consumable', 140],
  ['Digital BP Monitor', 'Medical Device', 1850],
  ['Pulse Oximeter', 'Medical Device', 950],
];

const RECEIPT_SOURCES = [
  ['Mumbai', 'Maharashtra', 'Medisupply Distributors'],
  ['Ahmedabad', 'Gujarat', 'Gujarat Diagnostics Pvt Ltd'],
  ['Delhi', 'Delhi', 'NorthStar Med Traders'],
];

/** Small deterministic PRNG so re-running gives the same demo picture. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function isoDaysAgo(days, hour) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  d.setUTCHours(hour, 15, 0, 0);
  return d.toISOString();
}

async function removeDemoRows() {
  const rows = await LogisticsInOutEntry.find({ demoTag: DEMO_TAG });
  for (const row of rows) await LogisticsInOutEntry.deleteOne({ _id: row._id });
  return rows.length;
}

async function main() {
  if (env.isProd) throw new Error('Refusing to touch demo data in production.');
  await connectDb();
  const removed = await removeDemoRows();
  if (remove) {
    console.log(`[movement-map-demo] Removed ${removed} demo rows.`);
    await disconnectDb();
    return;
  }

  const warehouse = await LogisticsWarehouse.findOne({ isDeleted: false });
  const rand = rng(20261218);
  let n = 0;
  const key = () => `DEMO-MAP-${String(++n).padStart(3, '0')}`;
  const base = {
    demoTag: DEMO_TAG,
    isDeleted: false,
    status: 'Available',
    trackingKind: 'None',
    warehouseId: warehouse?._id || null,
    sourceWarehouseId: warehouse?._id || null,
    remark: 'Demo data for the Locations & routes map',
  };

  const rows = [];
  for (const [city, state, recipient, weight] of DESTINATIONS) {
    const issues = 1 + Math.round(weight * 0.6);
    for (let i = 0; i < issues; i++) {
      const [productName, productType, unit] = ITEMS[Math.floor(rand() * ITEMS.length)];
      const qty = productType === 'Medical Device'
        ? 1 + Math.floor(rand() * 3)
        : Math.round((5 + rand() * 25) * (0.6 + weight / 10));
      const at = isoDaysAgo(Math.floor(rand() * 75), 4 + Math.floor(rand() * 9));
      rows.push({
        ...base,
        uniqueKey: key(),
        entryType: 'Outward',
        logisticsKind: 'Fresh Dispatch',
        deliveryMode: rand() > 0.35 ? 'Courier' : 'Hand Delivery',
        deliveryOutcome: 'Delivered',
        dispatchStatus: 'Delivered',
        productName,
        productType,
        qty,
        perUnitCost: unit,
        invoiceAmount: qty * unit,
        city,
        state,
        recipientName: recipient,
        name: recipient,
        transactionDateTime: at,
        transactionDate: at.slice(0, 10),
        createdAt: at,
        updatedAt: at,
      });
    }
  }

  for (const [city, state, vendor] of RECEIPT_SOURCES) {
    for (let i = 0; i < 3; i++) {
      const [productName, productType, unit] = ITEMS[Math.floor(rand() * ITEMS.length)];
      const qty = productType === 'Medical Device' ? 10 + Math.floor(rand() * 20) : 200 + Math.floor(rand() * 400);
      const at = isoDaysAgo(Math.floor(rand() * 80), 5);
      rows.push({
        ...base,
        uniqueKey: key(),
        entryType: 'Inward',
        productName,
        productType,
        qty,
        perUnitCost: unit,
        invoiceAmount: qty * unit,
        city,
        state,
        vendor,
        recipientName: vendor,
        name: vendor,
        transactionDateTime: at,
        transactionDate: at.slice(0, 10),
        createdAt: at,
        updatedAt: at,
      });
    }
  }

  for (const row of rows) await LogisticsInOutEntry.create(row);
  console.log(
    `[movement-map-demo] Added ${rows.length} demo rows (${rows.filter((r) => r.entryType === 'Outward').length} Goods Issue, `
      + `${rows.filter((r) => r.entryType === 'Inward').length} Goods Receipt)`
      + `${removed ? `, replacing ${removed} earlier demo rows` : ''}.`,
  );
  await disconnectDb();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
