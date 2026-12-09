import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertClientOneFeature,
  canBookCamps,
  normalizeModuleVisibility,
  resolveEffectiveFeatures,
  DEFAULT_MODULE_VISIBILITY,
} from './clientOne.features.js';

describe('Client One Visibility Matrix', () => {
  it('defaults every tier × module to visible', () => {
    const matrix = normalizeModuleVisibility(null);
    assert.deepEqual(matrix.zonal, DEFAULT_MODULE_VISIBILITY.zonal);
    assert.equal(matrix.territory.dashboard, true);
    assert.equal(matrix.area.deviceBooking, true);
  });

  it('normalizes false flags without dropping unknown tiers', () => {
    const matrix = normalizeModuleVisibility({
      territory: { dashboard: false, deviceBooking: false, campTracker: true },
      zonal: { clinicInsights: false },
    });
    assert.equal(matrix.territory.dashboard, false);
    assert.equal(matrix.territory.deviceBooking, false);
    assert.equal(matrix.territory.campTracker, true);
    assert.equal(matrix.territory.invoices, true);
    assert.equal(matrix.zonal.clinicInsights, false);
    assert.equal(matrix.zonal.dashboard, true);
    assert.equal(matrix.regional.dashboard, true);
  });

  it('intersects programme features with the member tier matrix', () => {
    const access = {
      features: {
        dashboard: true,
        campTracker: true,
        deviceBooking: true,
        mis: true,
        campRequestLink: true,
        invoices: true,
        poUpload: true,
        clinicInsights: true,
      },
      moduleVisibility: {
        regional: { deviceBooking: false, clinicInsights: false, invoices: true },
      },
    };
    const member = { _id: 'm1', level: 'regional' };
    const effective = resolveEffectiveFeatures(access, member);
    assert.equal(effective.deviceBooking, false);
    assert.equal(effective.clinicInsights, false);
    assert.equal(effective.invoices, true);
    assert.equal(effective.dashboard, true);
  });

  it('keeps full programme features for main login and when programme disables a module', () => {
    const access = {
      features: { deviceBooking: false, dashboard: true },
      moduleVisibility: {
        zonal: { deviceBooking: true, dashboard: false },
      },
    };
    assert.equal(resolveEffectiveFeatures(access, null).deviceBooking, false);
    assert.equal(resolveEffectiveFeatures(access, null).dashboard, true);
    const zonal = resolveEffectiveFeatures(access, { _id: 'z1', level: 'zonal' });
    assert.equal(zonal.deviceBooking, false);
    assert.equal(zonal.dashboard, false);
  });

  it('blocks booking when Visibility Matrix turns Booking off for the tier', () => {
    const access = {
      features: { deviceBooking: true },
      campBookers: { regional: true },
      moduleVisibility: { regional: { deviceBooking: false } },
    };
    assert.equal(canBookCamps(access, { _id: 'r1', level: 'regional' }), false);
    assert.equal(canBookCamps(access, null), true);
  });

  it('assertClientOneFeature respects the Visibility Matrix for members', () => {
    const access = {
      features: { invoices: true },
      moduleVisibility: { territory: { invoices: false } },
    };
    assert.throws(
      () => assertClientOneFeature(access, 'invoices', { _id: 't1', level: 'territory' }),
      (err) => err?.code === 'FEATURE_DISABLED',
    );
    assert.doesNotThrow(() => assertClientOneFeature(access, 'invoices', null));
  });
});
