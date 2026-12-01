/**
 * AST-01 — Asset lifecycle meta (W3).
 * Behaviour-identical snapshot of ASSET_STATUSES / ASSET_TRANSITIONS.
 */

import { ASSET_STATUSES, ASSET_TRANSITIONS } from '../../config/constants.js';

export function buildAssetsMeta() {
  return {
    version: 'assets-meta-w3',
    assetStatuses: ASSET_STATUSES,
    assetTransitions: ASSET_TRANSITIONS,
  };
}
