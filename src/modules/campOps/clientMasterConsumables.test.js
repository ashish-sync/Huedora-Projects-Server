import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveMappedConsumablesFromRecords } from './clientMasterConsumables.js';

const camp = { campaignType: 'Cardiac', campaignName: 'ECG' };
const ids = (records, options = {}) => resolveMappedConsumablesFromRecords(records, { ...camp, ...options }).map((item) => item.productId);
const programme = (fields) => ({ programName: 'Cardiac', campName: 'ECG', mappedConsumables: [], ...fields });
const other = programme({ programName: 'Bone', campName: 'BMD', mappedConsumables: [{ productId: 'gel', itemName: 'Gel' }] });

test('a programme with its own list uses that list', () => {
  const own = programme({ mappedConsumables: [{ productId: 'paper', itemName: 'ECG paper' }] });
  assert.deepEqual(ids([other, own]), ['paper']);
});

test('a blank list still falls back to the client\'s other programmes', () => {
  assert.deepEqual(ids([programme(), other]), ['gel']);
  assert.deepEqual(ids([programme({ digitalConsent: false }), other]), ['gel']);
});

test('with digital consent on, a blank list means no consumables', () => {
  assert.deepEqual(ids([programme({ digitalConsent: true }), other]), []);
  assert.deepEqual(ids([programme({ digitalConsent: true }), other], { borrow: true }), ['gel'], 'a camp begun on the older form keeps its list');
});
