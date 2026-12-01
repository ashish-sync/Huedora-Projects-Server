import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAssetRequestsMeta } from './assetRequests.meta.js';
import { REQUEST_TYPES, REQUEST_TYPE_LABELS } from './assetRequest.model.js';
import { APPROVER_KEYS, requiredApproverKeysForType } from './requestApproval.js';

describe('assetRequests.meta (W3 AST-04 / AST-05)', () => {
  it('exposes request type catalog', () => {
    const meta = buildAssetRequestsMeta();
    assert.equal(meta.version, 'asset-requests-meta-w3');
    assert.deepEqual(meta.requestTypes, REQUEST_TYPES);
    assert.equal(meta.requestTypeLabels.REPAIR, REQUEST_TYPE_LABELS.REPAIR);
    assert.ok(meta.requestTypes.includes('MASTER_ADD'));
  });

  it('approval matrix matches requestApproval required keys', () => {
    const meta = buildAssetRequestsMeta();
    assert.deepEqual(meta.approverKeys, APPROVER_KEYS);
    assert.deepEqual(
      meta.approvalMatrix.REPAIR.requiredApproverKeys,
      requiredApproverKeysForType('REPAIR')
    );
    assert.deepEqual(
      meta.approvalMatrix.TRAINING.requiredApproverKeys,
      requiredApproverKeysForType('TRAINING')
    );
    assert.match(meta.approvalMatrix.REPAIR.ruleLabel, /Ops\. Manager/);
  });
});
