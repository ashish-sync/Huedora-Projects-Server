import test from 'node:test';
import assert from 'node:assert/strict';
import { findStaleCustodians } from './list-stale-asset-custodians.js';

const held = { contactId: 'c1', custodianName: 'Asha Rao', location: { city: 'Pune' } };
const asset = (id, custody, extra = {}) => ({ _id: id, serialNumber: id, custody, ...extra });
const moved = (assetId, at, extra = {}) => ({
  assetId, at, eventType: 'CUSTODY_CHANGE', fromCustody: 'Individual', toCustody: 'Tylo Office', actorName: 'Admin', ...extra,
});
const serials = (rows) => rows.map((r) => r.serial);

test('separates returns that kept the person from ones to check by hand', () => {
  const { leftBehind, checkByHand } = findStaleCustodians({
    contacts: [{ _id: 'c1', name: 'Asha Rao' }],
    assets: [
      asset('RETURNED', 'Tylo Office', held),
      asset('NAME-FROM-CONTACT', 'Tylo Office', { contactId: 'c1' }),
      asset('OLD-LABEL', 'TCPL - HO', held),
      asset('IMPORTED', 'Client / Rented', held),
      asset('ON-AGREEMENT', 'Tylo Office', { ...held, activeAgreementId: 'g1' }),
      asset('REASSIGNED', 'Tylo Office', held),
    ],
    events: [
      moved('RETURNED', '2026-12-01T10:00:00Z'), moved('NAME-FROM-CONTACT', '2026-12-02T10:00:00Z'),
      moved('OLD-LABEL', '2026-12-03T10:00:00Z'), moved('ON-AGREEMENT', '2026-12-04T10:00:00Z'),
      moved('REASSIGNED', '2026-12-05T10:00:00Z'),
      { assetId: 'REASSIGNED', at: '2026-12-06T10:00:00Z', eventType: 'CUSTODY_CHANGE', toContactId: 'c1' },
    ],
  });
  assert.deepEqual(serials(leftBehind), ['NAME-FROM-CONTACT', 'OLD-LABEL', 'RETURNED']);
  assert.deepEqual(serials(checkByHand), ['IMPORTED', 'ON-AGREEMENT', 'REASSIGNED']);
  assert.equal(leftBehind[0].custodian, 'Asha Rao');
  assert.equal(leftBehind[2].movedOn, '2026-12-01');
  assert.equal(leftBehind[2].movedBy, 'Admin');
});

test('leaves out assets that are right, deleted, or held by a person', () => {
  const { leftBehind, checkByHand } = findStaleCustodians({
    assets: [
      asset('CLEARED', 'Tylo Office', { contactId: null, custodianName: '', location: {} }),
      asset('CITY-ONLY', 'Tylo Office', { location: { city: 'Mumbai' } }),
      asset('HELD', 'Individual', held),
      asset('FULL-TIME', 'Full-Time', held),
      asset('NO-CUSTODY', '', held),
      asset('DELETED', 'Tylo Office', { ...held, isDeleted: true }),
    ],
  });
  assert.deepEqual([leftBehind, checkByHand], [[], []]);
});
