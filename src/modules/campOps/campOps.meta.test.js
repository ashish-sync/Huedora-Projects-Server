import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCampOpsMeta,
  CLOSURE_TYPES_BY_STAGE,
  FINANCE_SETTLEMENT_CHECKLIST,
  CLOSURE_CHARGEABILITY_POLICY,
} from './campOps.meta.js';
import { CAMP_LIFECYCLE_STAGES, EXECUTION_STATUS, CHARGEABLE_STATUSES } from './campOps.lifecycle.js';
import { CAMP_OPS_STATUSES } from './campOps.constants.js';
import { CAMP_CLOSURE_TAXONOMY, getAvailableClosureTypes } from './campOps.closure.js';
import { WORKFLOW_ACTIONS } from './campOps.workflow.js';
import { CAMP_WORKING_CALENDAR_PROFILES } from './campWorkingCalendars.js';

describe('campOps.meta (W1 CAMP-001…007 / CAMP-012)', () => {
  it('exposes behaviour-identical lifecycle, status, and execution catalogs', () => {
    const meta = buildCampOpsMeta();
    assert.equal(meta.version, 'camp-ops-meta-w1');
    assert.deepEqual(meta.lifecycleStages, CAMP_LIFECYCLE_STAGES);
    assert.deepEqual(meta.campStatuses, CAMP_OPS_STATUSES);
    assert.equal(meta.executionStatus.MARKED_EXECUTED, EXECUTION_STATUS.MARKED_EXECUTED);
    assert.deepEqual(meta.chargeableStatuses, CHARGEABLE_STATUSES);
    assert.ok(Object.values(WORKFLOW_ACTIONS).every((k) => meta.workflowActionKeys.includes(k)));
  });

  it('closure taxonomy and stage gates match getAvailableClosureTypes', () => {
    const meta = buildCampOpsMeta();
    assert.deepEqual(meta.closureTaxonomy, CAMP_CLOSURE_TAXONOMY);
    assert.deepEqual(meta.closureTypesByStage, CLOSURE_TYPES_BY_STAGE);
    assert.deepEqual(
      getAvailableClosureTypes({ lifecycleStage: 'request' }),
      CLOSURE_TYPES_BY_STAGE.request
    );
    assert.deepEqual(
      getAvailableClosureTypes({ lifecycleStage: 'execution' }),
      CLOSURE_TYPES_BY_STAGE.execution
    );
    assert.deepEqual(
      getAvailableClosureTypes({ lifecycleStage: 'financial' }),
      CLOSURE_TYPES_BY_STAGE.financial
    );
  });

  it('documents finance settlement checklist and chargeability policy', () => {
    assert.ok(FINANCE_SETTLEMENT_CHECKLIST.length >= 8);
    assert.equal(CLOSURE_CHARGEABILITY_POLICY.executionCancelRequiresChargeableStatus, true);
    assert.equal(CLOSURE_CHARGEABILITY_POLICY.financialStageClosuresAllowed, false);
    const meta = buildCampOpsMeta();
    assert.equal(meta.financeSettlementChecklist.length, FINANCE_SETTLEMENT_CHECKLIST.length);
  });

  it('registers three working-calendar profiles without changing windows', () => {
    const meta = buildCampOpsMeta();
    assert.equal(meta.workingCalendars.profiles.request_review.workStartHour, 9);
    assert.equal(meta.workingCalendars.profiles.request_review.slaWorkingHours, 6);
    assert.equal(meta.workingCalendars.profiles.advance_booking.workStartHour, 10);
    assert.equal(meta.workingCalendars.profiles.advance_booking.requiredWorkingHours, 18);
    assert.equal(meta.workingCalendars.profiles.camp_cycle_kpi.goodMaxHours, 16);
    assert.equal(meta.workingCalendars.profiles.camp_cycle_kpi.averageMaxHours, 32);
    assert.deepEqual(
      Object.keys(CAMP_WORKING_CALENDAR_PROFILES).sort(),
      ['advance_booking', 'camp_cycle_kpi', 'request_review']
    );
  });
});
