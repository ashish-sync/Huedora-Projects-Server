/** Dashboard aggregations for Inventory & Logistics */

import fs from 'node:fs';
import { indiaStateKey } from '../../utils/indiaStateKey.js';

/** City name → state region key, from the geo city master (only unambiguous names). */
let cityStateIndex = null;
function cityStateKey(city) {
  if (!cityStateIndex) {
    cityStateIndex = new Map();
    try {
      const list = JSON.parse(
        fs.readFileSync(new URL('../geo/seed/city-master.json', import.meta.url), 'utf8'),
      );
      for (const row of Array.isArray(list) ? list : []) {
        const name = String(row?.name || '').trim().toLowerCase();
        const key = indiaStateKey(row?.stateName);
        if (!name || !key) continue;
        const prev = cityStateIndex.get(name);
        cityStateIndex.set(name, prev === undefined || prev === key ? key : '');
      }
    } catch {
      /* no city master: fall back to explicit state fields only */
    }
  }
  return cityStateIndex.get(String(city || '').trim().toLowerCase()) || '';
}

/** Map region key for a movement's location (state field, else its city). */
export function movementStateKey(state, city) {
  return indiaStateKey(state) || cityStateKey(city);
}

function rowLocation(row) {
  return {
    city: String(row.city || row.recipientCity || row.toCity || row.machineCity || '').trim(),
    state: String(row.state || row.recipientState || row.toState || '').trim(),
  };
}

const INWARD_TYPES = new Set([
  'Inward',
  'Inward to Warehouse',
  'Inward to Lotus',
  'Return',
]);

const OUTWARD_TYPES = new Set([
  'Outward',
  'Outward from Warehouse',
  'Outward from Lotus',
]);

const RETURN_TYPES = new Set(['Return', 'Returns']);

export function isInwardEntry(entryType) {
  const t = String(entryType || '').trim();
  if (INWARD_TYPES.has(t)) return true;
  return /^inward/i.test(t);
}

export function isOutwardEntry(entryType) {
  const t = String(entryType || '').trim();
  if (OUTWARD_TYPES.has(t)) return true;
  return /^outward/i.test(t);
}

export function isReturnEntry(entryType) {
  const t = String(entryType || '').trim();
  if (RETURN_TYPES.has(t)) return true;
  return /^return/i.test(t);
}

export function isAdjustmentEntry(entryType) {
  return /^stock\s*adjustment$/i.test(String(entryType || '').trim());
}

export function lineQty(row) {
  const n = Number(row?.qty);
  return Number.isFinite(n) ? Math.abs(n) : 0;
}

export function lineAmount(row) {
  const inv = Number(row?.invoiceAmount);
  if (Number.isFinite(inv) && inv !== 0) return Math.abs(inv);
  const unit = Number(row?.perUnitCost) || 0;
  return lineQty(row) * Math.abs(unit);
}

export function productLabel(row) {
  return (
    String(row?.productName || row?.itemName || row?.deviceName || row?.partName || '').trim() ||
    'Unknown'
  );
}

export function parseTxnDate(row) {
  const raw = row?.transactionDate || row?.transactionDateTime || row?.campDate || row?.createdAt || '';
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function monthKey(d) {
  if (!d) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/**
 * Field-balance expiry categories:
 * - Expired: past date
 * - Safe: 12+ months remaining
 * - Caution: 6–12 months remaining
 * - Critical: less than 6 months remaining
 */
export function expiryStatus(expiryDate, asOf = new Date()) {
  if (!expiryDate) return null;
  let exp;
  if (expiryDate instanceof Date) {
    exp = expiryDate;
  } else {
    const s = String(expiryDate).trim();
    const mmmYy = s.match(/^([A-Za-z]{3})-(\d{2})$/);
    if (mmmYy) {
      const months = {
        jan: 0,
        feb: 1,
        mar: 2,
        apr: 3,
        may: 4,
        jun: 5,
        jul: 6,
        aug: 7,
        sep: 8,
        oct: 9,
        nov: 10,
        dec: 11,
      };
      const mi = months[mmmYy[1].toLowerCase()];
      if (mi == null) return null;
      const yy = Number(mmmYy[2]);
      const year = yy < 70 ? 2000 + yy : 1900 + yy;
      exp = new Date(year, mi + 1, 0);
    } else {
      exp = new Date(s);
    }
  }
  if (Number.isNaN(exp.getTime())) return null;

  const today = new Date(asOf);
  today.setHours(0, 0, 0, 0);
  const e = new Date(exp);
  e.setHours(0, 0, 0, 0);

  if (e < today) return 'Expired';

  const monthsLeft =
    (e.getFullYear() - today.getFullYear()) * 12 + (e.getMonth() - today.getMonth());
  if (monthsLeft >= 12) return 'Safe';
  if (monthsLeft >= 6) return 'Caution';
  return 'Critical';
}

function usageQty(row, key) {
  const n = Number(row?.[key]);
  return Number.isFinite(n) ? Math.abs(n) : 0;
}

function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function endOfDay(d) {
  const x = new Date(d);
  x.setHours(23, 59, 59, 999);
  return x;
}

function parseBound(raw) {
  if (!raw || raw === 'all') return null;
  const d = new Date(String(raw).trim());
  return Number.isNaN(d.getTime()) ? null : d;
}

function filterRows(rows, query, labelFn = productLabel) {
  const month = String(query.month || 'all').trim();
  const dateFrom = parseBound(query.dateFrom);
  const dateTo = parseBound(query.dateTo);
  const inventoryType = String(query.inventoryType || 'all').trim();
  const hcwId = String(query.hcwId || 'all').trim();
  const stateKey = query.state && query.state !== 'all' ? indiaStateKey(query.state) : '';

  return rows.filter((row) => {
    const txnDate = parseTxnDate(row);

    if (dateFrom || dateTo) {
      if (!txnDate) return false;
      if (dateFrom && txnDate < startOfDay(dateFrom)) return false;
      if (dateTo && txnDate > endOfDay(dateTo)) return false;
    } else if (month && month !== 'all') {
      const mk = monthKey(txnDate);
      if (mk !== month) return false;
    }

    if (inventoryType && inventoryType !== 'all') {
      const cat = String(row.productType || row.inventoryType || '').trim() || labelFn(row);
      if (cat.toLowerCase() !== inventoryType.toLowerCase()) return false;
    }
    if (hcwId && hcwId !== 'all') {
      const eid = String(row.empId || row.hcwId || '').trim();
      if (eid !== hcwId) return false;
    }
    if (stateKey) {
      const loc = rowLocation(row);
      if (movementStateKey(loc.state, loc.city) !== stateKey) return false;
    }
    return true;
  });
}

/**
 * @param {object[]} ledgerRows In/Out transactions
 * @param {object[]} usageRows Usage tab (screen count = used, wastage)
 * @param {object} query filters
 *
 * Logic:
 * - Inward = all receipts into warehouse
 * - Outward = all issues from warehouse
 * - Balance (warehouse) = Inward − Outward
 * - Used / Wastage = from Usage (camp-linked)
 * - Field Balance = Outward − Returns − Used − Wastage (stock still with field)
 * - Safe / Caution / Critical / Expired = Field Balance split by expiry on outward lines
 */
export function buildDashboard(ledgerRows = [], usageRows = [], query = {}) {
  const months = new Set();
  const inventoryTypes = new Set();
  const hcws = new Map();

  for (const row of ledgerRows) {
    const d = parseTxnDate(row);
    const mk = monthKey(d);
    if (mk) months.add(mk);
    const cat = String(row.productType || row.inventoryType || '').trim();
    if (cat) inventoryTypes.add(cat);
    const eid = String(row.empId || '').trim();
    if (eid) {
      const existing = hcws.get(eid) || {};
      hcws.set(eid, {
        name: String(
          row.employeeName || row.name || row.recipientName || existing.name || eid
        ).trim(),
        city: String(row.city || row.recipientCity || row.toCity || existing.city || '').trim(),
        state: String(
          row.state || row.recipientState || row.toState || existing.state || ''
        ).trim(),
      });
    }
  }

  for (const row of usageRows) {
    const d = parseTxnDate(row);
    const mk = monthKey(d);
    if (mk) months.add(mk);
    const cat = String(row.productType || row.inventoryType || '').trim();
    if (cat) inventoryTypes.add(cat);
    const eid = String(row.hcwId || row.empId || '').trim();
    if (eid) {
      const existing = hcws.get(eid) || {};
      hcws.set(eid, {
        name: String(row.hcwName || row.employeeName || existing.name || eid).trim(),
        city: String(row.city || row.recipientCity || row.toCity || existing.city || '').trim(),
        state: String(
          row.state || row.recipientState || row.toState || existing.state || ''
        ).trim(),
      });
    }
  }

  const filteredLedger = filterRows(ledgerRows, query);
  const filteredUsage = filterRows(usageRows, query, (row) =>
    String(row.productType || row.inventoryType || row.productName || '').trim() || 'Unknown'
  );

  let inwardQty = 0;
  let inwardAmount = 0;
  let outwardQty = 0;
  let outwardAmount = 0;
  let returnQty = 0;
  let returnAmount = 0;
  const expiryBuckets = { Safe: 0, Caution: 0, Critical: 0, Expired: 0 };
  const expiryBucketsAmt = { Safe: 0, Caution: 0, Critical: 0, Expired: 0 };
  const byCity = new Map();
  const byInventoryType = new Map();
  const byHcw = new Map();
  const byRoute = new Map();
  const byState = new Map();

  const bumpCity = (city, state, qtyDelta, amtDelta, role = 'destination') => {
    // Locations & routes shows where goods went: Goods Issue destinations only.
    // Warehouse origins and receipt sources are left out (routes still start there).
    if (role !== 'destination') return;
    const label = String(city || '').trim() || 'Unknown';
    const region = String(state || '').trim();
    const cityKey = `${label.toLowerCase()}|${region.toLowerCase()}`;
    const cityAgg = byCity.get(cityKey) || {
      city: label,
      state: region,
      qty: 0,
      amount: 0,
      inwardQty: 0,
      outwardQty: 0,
    };
    cityAgg.qty += qtyDelta;
    cityAgg.amount += amtDelta;
    if (role === 'origin') cityAgg.inwardQty += qtyDelta;
    if (role === 'destination') cityAgg.outwardQty += qtyDelta;
    byCity.set(cityKey, cityAgg);

    const stateKey = movementStateKey(region, label === 'Unknown' ? '' : label);
    if (stateKey) {
      const stateAgg = byState.get(stateKey) || { key: stateKey, qty: 0, amount: 0 };
      stateAgg.qty += qtyDelta;
      stateAgg.amount += amtDelta;
      byState.set(stateKey, stateAgg);
    }
  };

  const bumpRoute = (fromCity, fromState, toCity, toState, qtyDelta, amtDelta) => {
    const origin = String(fromCity || '').trim();
    const dest = String(toCity || '').trim();
    if (!origin || !dest || origin.toLowerCase() === dest.toLowerCase()) return;
    const key = [
      origin.toLowerCase(),
      String(fromState || '').trim().toLowerCase(),
      dest.toLowerCase(),
      String(toState || '').trim().toLowerCase(),
    ].join('|');
    const route = byRoute.get(key) || {
      fromCity: origin,
      fromState: String(fromState || '').trim(),
      toCity: dest,
      toState: String(toState || '').trim(),
      qty: 0,
      amount: 0,
    };
    route.qty += qtyDelta;
    route.amount += amtDelta;
    byRoute.set(key, route);
  };

  const bumpHcw = (row, qtyDelta, amtDelta) => {
    const id = String(row.empId || row.hcwId || '').trim();
    if (!id) return;
    const name = String(row.employeeName || row.recipientName || row.name || row.hcwName || id).trim();
    const agg = byHcw.get(id) || { id, name, qty: 0, amount: 0, lastAt: null };
    agg.qty += qtyDelta;
    agg.amount += amtDelta;
    const at = parseTxnDate(row);
    if (at && (!agg.lastAt || at > agg.lastAt)) agg.lastAt = at;
    byHcw.set(id, agg);
  };

  for (const row of filteredLedger) {
    const qty = lineQty(row);
    const amt = lineAmount(row);
    const toCity = String(row.city || row.recipientCity || row.toCity || row.machineCity || '').trim() || 'Unknown';
    const toState = String(row.state || row.recipientState || row.toState || '').trim();
    const fromCity = String(row.fromCity || row.warehouseCity || row.sourceCity || '').trim();
    const fromState = String(row.fromState || row.warehouseState || row.sourceState || '').trim();
    const inv = String(row.productType || row.inventoryType || '').trim() || productLabel(row);
    const adjDecrease =
      isAdjustmentEntry(row.entryType) &&
      (String(row.adjustmentType || '').toLowerCase() === 'decrease' || Number(row.qty) < 0);

    if (isInwardEntry(row.entryType) || (isAdjustmentEntry(row.entryType) && !adjDecrease)) {
      inwardQty += qty;
      inwardAmount += amt;
      bumpCity(toCity, toState, qty, amt, 'origin');
    }
    if (isOutwardEntry(row.entryType) || adjDecrease) {
      outwardQty += qty;
      outwardAmount += amt;

      bumpCity(toCity, toState, qty, amt, 'destination');
      if (fromCity) bumpCity(fromCity, fromState, qty, amt, 'origin');
      bumpRoute(fromCity, fromState, toCity, toState, qty, amt);

      const invAgg = byInventoryType.get(inv) || { name: inv, qty: 0, amount: 0 };
      invAgg.qty += qty;
      invAgg.amount += amt;
      byInventoryType.set(inv, invAgg);

      bumpHcw(row, qty, amt);

      const tracking = String(row.trackingType || row.trackingKind || '').toLowerCase();
      const expiryApplicable =
        row.expiryApplicable === true ||
        tracking.includes('expiry') ||
        Boolean(row.expiryDate || row.expDate);
      if (expiryApplicable) {
        const status = expiryStatus(row.expiryDate || row.expDate);
        if (status && expiryBuckets[status] != null) {
          expiryBuckets[status] += qty;
          expiryBucketsAmt[status] += amt;
        }
      }
    }
    if (isReturnEntry(row.entryType)) {
      returnQty += qty;
      returnAmount += amt;
      bumpHcw(row, -qty, -amt);
    }
  }

  let usedQty = 0;
  let usedAmount = 0;
  let wastageQty = 0;
  let wastageAmount = 0;
  for (const row of filteredUsage) {
    const used = usageQty(row, 'screenCount') || usageQty(row, 'usedQty') || usageQty(row, 'used');
    const waste = usageQty(row, 'wastage') || usageQty(row, 'wastageQty');
    const unit = Number(row.perUnitCost) || 0;
    usedQty += used;
    wastageQty += waste;
    usedAmount += used * Math.abs(unit);
    wastageAmount += waste * Math.abs(unit);
    bumpHcw(row, -(used + waste), -(used + waste) * Math.abs(unit));
  }

  /** Warehouse remaining */
  const balanceQty = inwardQty - outwardQty;
  const balanceAmount = inwardAmount - outwardAmount;

  /**
   * Field stock still with field resources:
   * Outward − Returns − Used − Wastage
   */
  const fieldBalanceQty = Math.max(0, outwardQty - returnQty - usedQty - wastageQty);
  const fieldBalanceAmount = Math.max(0, outwardAmount - returnAmount - usedAmount - wastageAmount);

  /** Split Field Balance across expiry buckets (scale outward expiry composition) */
  const classifiedQty =
    expiryBuckets.Safe + expiryBuckets.Caution + expiryBuckets.Critical + expiryBuckets.Expired;
  const scaleQty = classifiedQty > 0 ? fieldBalanceQty / classifiedQty : 0;
  const classifiedAmt =
    expiryBucketsAmt.Safe +
    expiryBucketsAmt.Caution +
    expiryBucketsAmt.Critical +
    expiryBucketsAmt.Expired;
  const scaleAmt = classifiedAmt > 0 ? fieldBalanceAmount / classifiedAmt : 0;

  const safeQty = expiryBuckets.Safe * scaleQty;
  const cautionQty = expiryBuckets.Caution * scaleQty;
  const criticalQty = expiryBuckets.Critical * scaleQty;
  const expiredQty = expiryBuckets.Expired * scaleQty;
  const safeAmount = expiryBucketsAmt.Safe * scaleAmt;
  const cautionAmount = expiryBucketsAmt.Caution * scaleAmt;
  const criticalAmount = expiryBucketsAmt.Critical * scaleAmt;
  const expiredAmount = expiryBucketsAmt.Expired * scaleAmt;

  if (!byInventoryType.size) {
    for (const row of filteredLedger) {
      const qty = lineQty(row);
      const amt = lineAmount(row);
      const inv = String(row.productType || row.inventoryType || '').trim() || productLabel(row);
      const invAgg = byInventoryType.get(inv) || { name: inv, qty: 0, amount: 0 };
      invAgg.qty += qty;
      invAgg.amount += amt;
      byInventoryType.set(inv, invAgg);
      const city =
        String(row.city || row.recipientCity || row.toCity || row.machineCity || '').trim() || 'Unknown';
      const state = String(row.state || row.recipientState || row.toState || '').trim();
      bumpCity(city, state, qty, amt, 'destination');
    }
  }

  const hcwRows = [...byHcw.values()]
    .map((h) => ({
      ...h,
      qty: Math.max(0, h.qty),
      amount: Math.max(0, h.amount),
      lastAt: h.lastAt ? h.lastAt.toISOString() : null,
    }))
    .filter((h) => h.qty > 0 || h.amount > 0)
    .sort((a, b) => b.qty - a.qty);

  return {
    filters: {
      months: [...months].sort().reverse(),
      inventoryTypes: [...inventoryTypes].sort((a, b) => a.localeCompare(b)),
      hcws: [...hcws.entries()]
        .map(([id, details]) => ({ id, ...details }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    },
    kpis: {
      inwardQty,
      inwardAmount,
      outwardQty,
      outwardAmount,
      returnQty,
      returnAmount,
      balanceQty,
      balanceAmount,
      usedQty,
      usedAmount,
      wastageQty,
      wastageAmount,
      fieldBalanceQty,
      fieldBalanceAmount,
      safeQty,
      safeAmount,
      cautionQty,
      cautionAmount,
      criticalQty,
      criticalAmount,
      expiredQty,
      expiredAmount,
    },
    logic: {
      balance: 'Inward − Outward (warehouse; transfers excluded)',
      fieldBalance: 'Outward − Returns − Used − Wastage (still in field)',
      expiry:
        'Field Balance by expiry: Safe 12+ mo · Caution 6–12 mo · Critical <6 mo · Expired',
      used: 'Usage.screenCount (camp-linked)',
      wastage: 'Usage.wastage (camp-linked)',
    },
    byCity: [...byCity.values()].sort((a, b) => b.qty - a.qty),
    byState: [...byState.values()].sort((a, b) => b.qty - a.qty),
    selectedState: query.state && query.state !== 'all' ? indiaStateKey(query.state) || null : null,
    routes: [...byRoute.values()].sort((a, b) => b.qty - a.qty).slice(0, 40),
    byInventoryType: [...byInventoryType.values()].sort((a, b) => b.qty - a.qty),
    byHcw: hcwRows,
  };
}
