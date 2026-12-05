import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCampClosure } from './campOps.closure.js';

function baseCamp(overrides = {}) {
  return {
    status: 'approved',
    lifecycleStage: 'execution',
    chargeableStatus: '',
    assignmentStatus: 'Assigned',
    hcwContactId: 'c1',
    hcwCategory: 'Technician',
    hcwName: 'A',
    hcwContact: '999',
    ...overrides,
  };
}

test('execution cancel requires Chargeable Status already on the camp', () => {
  const camp = baseCamp();
  assert.throws(
    () => applyCampClosure(camp, {
      closureType: 'Cancelled by Client',
      reasonCategory: 'Client Decision',
      subReason: 'client_cancelled',
      cancellationSource: 'Call',
    }),
    /Set Chargeable Status on the camp before cancelling/,
  );
});

test('execution cancel requires Source', () => {
  const camp = baseCamp({ chargeableStatus: 'Chargeable' });
  assert.throws(
    () => applyCampClosure(camp, {
      closureType: 'Cancelled by Client',
      reasonCategory: 'Client Decision',
      subReason: 'client_cancelled',
    }),
    /Select cancellation source/,
  );
});

test('execution cancel updates Chargeable Status from payload when provided', () => {
  const camp = baseCamp({ chargeableStatus: 'Chargeable' });
  applyCampClosure(camp, {
    closureType: 'Cancelled by Tylo',
    reasonCategory: 'Resource Issue',
    subReason: 'hcw_unavailability',
    chargeableStatus: 'Non-Chargeable',
    cancelledAt: '2026-12-05T09:15:00.000Z',
    cancellationSource: 'Email',
  });
  assert.equal(camp.status, 'cancelled');
  assert.equal(camp.chargeableStatus, 'Non-Chargeable');
  assert.equal(camp.assignmentRefusalReason, 'Cancelled by Tylo');
  assert.equal(camp.executionStatus, 'Cancelled by Tylo');
  assert.equal(camp.lifecycleStage, 'financial');
  assert.equal(camp.hcwContactId, null);
  assert.equal(camp.assignmentStatus, 'Unassigned');
  assert.equal(camp.cancelledAt, '2026-12-05T09:15:00.000Z');
  assert.equal(camp.cancellationSource, 'Email');
});

test('execution cancel by client advances to financial stage and stores Others source', () => {
  const camp = baseCamp({ chargeableStatus: 'Chargeable' });
  applyCampClosure(camp, {
    closureType: 'Cancelled by Client',
    reasonCategory: 'Client Decision',
    subReason: 'client_cancelled',
    cancellationSource: 'Others',
    cancellationSourceOther: 'SMS',
    cancelledAt: '2026-12-05T14:30:00.000Z',
  });
  assert.equal(camp.status, 'cancelled');
  assert.equal(camp.executionStatus, 'Cancelled by Client');
  assert.equal(camp.lifecycleStage, 'financial');
  assert.equal(camp.cancelledBy, 'brand');
  assert.equal(camp.cancelledAt, '2026-12-05T14:30:00.000Z');
  assert.equal(camp.cancellationSource, 'Others');
  assert.equal(camp.cancellationSourceOther, 'SMS');
});

test('assignment cancel by tylo is rejected (cancellation is Execution-only)', () => {
  const camp = baseCamp({
    lifecycleStage: 'assignment',
    chargeableStatus: '',
  });
  assert.throws(
    () => applyCampClosure(camp, {
      closureType: 'Cancelled by Tylo',
      reasonCategory: 'Resource Issue',
      subReason: 'hcw_unavailability',
    }),
    /Only Refused is allowed at the assignment stage/,
  );
});

test('assignment refuse moves to Request / Refused without Chargeable Status', () => {
  const camp = baseCamp({
    lifecycleStage: 'assignment',
    chargeableStatus: '',
  });
  applyCampClosure(camp, {
    closureType: 'Refused',
    reasonCategory: 'Request Issue',
    subReason: 'duplicate_request',
  });
  assert.equal(camp.status, 'rejected');
  assert.equal(camp.lifecycleStage, 'request');
  assert.equal(camp.requestReviewStatus, 'request_rejected');
  assert.equal(camp.chargeableStatus, '');
  assert.notEqual(camp.lifecycleStage, 'financial');
});
