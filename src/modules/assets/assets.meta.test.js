import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAssetsMeta } from './assets.meta.js';
import { ASSET_STATUSES, ASSET_TRANSITIONS } from '../../config/constants.js';

describe('assets.meta (W3 AST-01)', () => {
  it('exposes lifecycle statuses and transitions unchanged', () => {
    const meta = buildAssetsMeta();
    assert.equal(meta.version, 'assets-meta-w3');
    assert.deepEqual(meta.assetStatuses, ASSET_STATUSES);
    assert.deepEqual(meta.assetTransitions, ASSET_TRANSITIONS);
    assert.deepEqual(meta.assetTransitions.Purchased, ['Received']);
    assert.deepEqual(meta.assetTransitions.Disposed, []);
  });
});
