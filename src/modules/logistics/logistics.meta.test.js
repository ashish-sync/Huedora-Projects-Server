import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  IN_OUT_PRODUCT_TYPES,
  OUTWARD_DISPATCH_STATUSES,
  OUTWARD_TERMINAL_DISPATCH_STATUSES,
  OUTWARD_IN_PROGRESS_FILTER_VALUES,
  GOODS_ISSUE_PIPELINE_STAGES,
} from './logistics.constants.js';

describe('logistics meta contract (W2 LOG-01 / LOG-04)', () => {
  it('product taxonomy and dispatch pipeline constants are stable for /logistics/meta', () => {
    assert.ok(IN_OUT_PRODUCT_TYPES.includes('Consumable'));
    assert.ok(IN_OUT_PRODUCT_TYPES.includes('Document'));
    assert.deepEqual(OUTWARD_TERMINAL_DISPATCH_STATUSES, ['Delivered', 'RTO', 'Closed']);
    assert.ok(OUTWARD_DISPATCH_STATUSES.includes('Packed'));
    assert.ok(OUTWARD_DISPATCH_STATUSES.includes('POD Booked'));
    assert.ok(OUTWARD_IN_PROGRESS_FILTER_VALUES.includes('Active'));
    assert.ok(GOODS_ISSUE_PIPELINE_STAGES.some((s) => s.id === 'pod'));
    assert.ok(GOODS_ISSUE_PIPELINE_STAGES.some((s) => s.id === 'delivery' && s.label === 'In transit'));
  });
});
