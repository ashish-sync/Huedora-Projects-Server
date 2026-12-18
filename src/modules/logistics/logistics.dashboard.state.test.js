import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDashboard, movementStateKey } from './logistics.dashboard.js';

const rows = [
  { entryType: 'Outward', qty: 5, invoiceAmount: 500, city: 'Pune', state: 'Maharashtra', transactionDate: '2026-12-10' },
  { entryType: 'Outward', qty: 3, invoiceAmount: 300, city: 'Mumbai', state: '', transactionDate: '2026-12-11' },
  { entryType: 'Outward', qty: 2, invoiceAmount: 200, city: 'Leh', state: 'Ladakh', transactionDate: '2026-12-12' },
  { entryType: 'Outward', qty: 4, invoiceAmount: 400, city: 'Chennai', state: 'TN', fromCity: 'Delhi', fromState: 'Delhi', transactionDate: '2026-12-12' },
  { entryType: 'Inward', qty: 50, invoiceAmount: 5000, city: 'Ahmedabad', state: 'Gujarat', transactionDate: '2026-12-09' },
];

test('movementStateKey falls back to the city master when state is blank', () => {
  assert.equal(movementStateKey('', 'Mumbai'), 'maharashtra');
  assert.equal(movementStateKey('Karnataka', 'Mumbai'), 'karnataka');
  assert.equal(movementStateKey('', ''), '');
});

test('dashboard reports per-state destination totals with combined J&K + Ladakh', () => {
  const data = buildDashboard(rows, [], {});
  const byKey = Object.fromEntries(data.byState.map((s) => [s.key, s.qty]));
  assert.equal(byKey.maharashtra, 8);
  assert.equal(byKey['jammu-kashmir-ladakh'], 2);
  assert.equal(byKey['tamil-nadu'], 4);
  assert.equal(data.selectedState, null);
  // Destinations only: the Delhi warehouse origin and the Gujarat receipt source are left out.
  assert.equal(byKey.delhi, undefined);
  assert.equal(byKey.gujarat, undefined);
  assert.equal(data.byCity.some((c) => c.city === 'Ahmedabad' || c.city === 'Delhi'), false);
  assert.equal(data.routes[0].fromCity, 'Delhi');
});

test('state filter narrows KPIs and lists to that state', () => {
  const data = buildDashboard(rows, [], { state: 'maharashtra' });
  assert.equal(data.selectedState, 'maharashtra');
  const cities = data.byCity.map((c) => c.city).sort();
  assert.deepEqual(cities, ['Mumbai', 'Pune']);
  assert.equal(data.byState.length, 1);
  assert.equal(data.byState[0].qty, 8);
});
