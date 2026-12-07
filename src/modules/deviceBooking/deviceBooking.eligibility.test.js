import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertAssetBookableForClient,
  isAssetStatusBookable,
  isClientAuthorisedForAsset,
  normalizeBookingAllocationPayload,
  normalizeBookingAllocationType,
} from './deviceBooking.eligibility.js';
import { BOOKING_ALLOCATION_TYPES } from './deviceBooking.constants.js';

describe('deviceBooking Stage 1 eligibility', () => {
  it('allowlists Available and blocks repair/lost/EOL aliases', () => {
    assert.equal(isAssetStatusBookable('Available'), true);
    assert.equal(isAssetStatusBookable('Under Repairs'), false);
    assert.equal(isAssetStatusBookable('Repair'), false);
    assert.equal(isAssetStatusBookable('Lost/Stolen'), false);
    assert.equal(isAssetStatusBookable('Untraceable'), false);
    assert.equal(isAssetStatusBookable('End of Life'), false);
    assert.equal(isAssetStatusBookable('Warehouse'), false);
    assert.equal(isAssetStatusBookable('Assigned'), false);
  });

  it('shared with no clients authorises nobody', () => {
    const asset = {
      bookingAllocationType: 'shared',
      bookingClientIds: [],
    };
    assert.equal(isClientAuthorisedForAsset(asset, 'client-a'), false);
  });

  it('shared with selected clients authorises only those', () => {
    const asset = {
      bookingAllocationType: 'shared',
      bookingClientIds: ['client-a', 'client-b'],
    };
    assert.equal(isClientAuthorisedForAsset(asset, 'client-a'), true);
    assert.equal(isClientAuthorisedForAsset(asset, 'client-b'), true);
    assert.equal(isClientAuthorisedForAsset(asset, 'client-c'), false);
  });

  it('dedicated authorises only the single assigned client', () => {
    const asset = {
      bookingAllocationType: 'dedicated',
      bookingClientIds: ['client-a'],
    };
    assert.equal(isClientAuthorisedForAsset(asset, 'client-a'), true);
    assert.equal(isClientAuthorisedForAsset(asset, 'client-b'), false);
  });

  it('general with empty list authorises any client; with list only those', () => {
    const open = {
      bookingAllocationType: 'general',
      bookingClientIds: [],
    };
    assert.equal(isClientAuthorisedForAsset(open, 'client-z'), true);

    const limited = {
      bookingAllocationType: 'general',
      bookingClientIds: ['client-a', 'client-b'],
    };
    assert.equal(isClientAuthorisedForAsset(limited, 'client-a'), true);
    assert.equal(isClientAuthorisedForAsset(limited, 'client-c'), false);
  });

  it('normalize payload: dedicated requires one client; general/shared keep multi list', () => {
    const bad = normalizeBookingAllocationPayload({
      bookingAllocationType: 'dedicated',
      bookingClientIds: [],
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'DEDICATED_CLIENT_REQUIRED');

    const dedupe = normalizeBookingAllocationPayload({
      bookingAllocationType: 'dedicated',
      bookingClientIds: ['a', 'b'],
    });
    assert.equal(dedupe.ok, true);
    assert.deepEqual(dedupe.bookingClientIds, ['a']);

    const general = normalizeBookingAllocationPayload({
      bookingAllocationType: 'general',
      bookingClientIds: ['a', 'b'],
    });
    assert.equal(general.ok, true);
    assert.equal(general.bookingAllocationType, BOOKING_ALLOCATION_TYPES.GENERAL);
    assert.deepEqual(general.bookingClientIds, ['a', 'b']);

    const sharedEmpty = normalizeBookingAllocationPayload({
      bookingAllocationType: 'shared',
      bookingClientIds: [],
    });
    assert.equal(sharedEmpty.ok, true);
    assert.deepEqual(sharedEmpty.bookingClientIds, []);
  });

  it('assertAssetBookableForClient combines status, HQ, and allocation', () => {
    const base = {
      _id: 'asset-1',
      status: 'Available',
      operationalHqId: 'hq-del',
      bookingAllocationType: 'shared',
      bookingClientIds: ['client-a'],
      isDeleted: false,
    };
    assert.equal(
      assertAssetBookableForClient({ asset: base, clientId: 'client-a', hqId: 'hq-del' }).eligible,
      true,
    );
    assert.ok(
      assertAssetBookableForClient({
        asset: { ...base, status: 'Under Repairs' },
        clientId: 'client-a',
        hqId: 'hq-del',
      }).reasons.includes('STATUS_NOT_BOOKABLE'),
    );
    assert.ok(
      assertAssetBookableForClient({
        asset: base,
        clientId: 'client-b',
        hqId: 'hq-del',
      }).reasons.includes('CLIENT_NOT_AUTHORISED'),
    );
    assert.ok(
      assertAssetBookableForClient({
        asset: base,
        clientId: 'client-a',
        hqId: 'hq-bom',
      }).reasons.includes('DEVICE_BASE_MISMATCH'),
    );
  });

  it('normalizeBookingAllocationType falls back to general', () => {
    assert.equal(normalizeBookingAllocationType('DEDICATED'), 'dedicated');
    assert.equal(normalizeBookingAllocationType('nope'), 'general');
  });
});
