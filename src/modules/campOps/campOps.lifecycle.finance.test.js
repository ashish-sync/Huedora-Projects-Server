import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyCampBusinessLogic,
  canEditLifecycleStage,
  canSaveCancelledOtherPayouts,
  financePatchFromPaymentActionBody,
  getExecutionFinanceBlockers,
  isCampExecutedForPayout,
  isExecutionCancellationForFinance,
  isExecutionReadyForFinance,
  lifecyclePayloadFromBody,
  resolveCancelledClosureExecutionStatus,
} from './campOps.lifecycle.js';

test('Camp Payout auto-pick is only for Executed execution status', () => {
  assert.equal(isCampExecutedForPayout({ executionStatus: 'Marked Executed' }), true);
  assert.equal(isCampExecutedForPayout({ executionStatus: 'Camp Completed' }), true);
  assert.equal(isCampExecutedForPayout({ executionStatus: 'Executed' }), true);
  assert.equal(isCampExecutedForPayout({ executionStatus: 'Camp Scheduled' }), false);
  assert.equal(isCampExecutedForPayout({ executionStatus: 'Cancelled by Tylo' }), false);
  assert.equal(isCampExecutedForPayout({ executionStatus: 'Cancelled by Client' }), false);
  assert.equal(
    isCampExecutedForPayout({ status: 'executed', executionStatus: 'Cancelled by Client' }),
    false,
  );
});

test('cancelled-by closure camps skip execution finance blockers', () => {
  const camp = {
    executionStatus: 'Cancelled by Tylo',
    status: 'cancelled',
    lifecycleStage: 'financial',
  };
  assert.equal(isExecutionCancellationForFinance(camp), true);
  assert.deepEqual(getExecutionFinanceBlockers(camp), []);
  assert.equal(isExecutionReadyForFinance(camp), true);
});

test('legacy cancelled camps match closure from assignment refusal reason', () => {
  const camp = {
    status: 'cancelled',
    lifecycleStage: 'execution',
    assignmentRefusalReason: 'Cancelled by Tylo',
    executionStatus: 'Ongoing',
  };
  assert.equal(isExecutionCancellationForFinance(camp), true);
  assert.equal(resolveCancelledClosureExecutionStatus(camp), 'Cancelled by Tylo');
  assert.deepEqual(getExecutionFinanceBlockers(camp), []);
  // Cancelled locked for non-admins; Admin may edit financial via isAdmin.
  assert.equal(canEditLifecycleStage(camp, 'financial'), false);
  assert.equal(canEditLifecycleStage(camp, 'financial', { isAdmin: true }), true);
});

test('cancelled camps lock full stage edit for Users; Other Payouts stays open until Confirm', () => {
  const camp = {
    status: 'cancelled',
    lifecycleStage: 'financial',
    executionStatus: 'Cancelled by Client',
  };
  assert.equal(canEditLifecycleStage(camp, 'financial'), false);
  assert.equal(canEditLifecycleStage(camp, 'execution'), false);
  assert.equal(canEditLifecycleStage(camp, 'assignment'), false);
  assert.equal(canSaveCancelledOtherPayouts(camp, 'financial'), true);
  assert.equal(canEditLifecycleStage(camp, 'financial', { isAdmin: true }), true);
  assert.equal(canEditLifecycleStage(camp, 'request', { isAdmin: true }), true);
  assert.equal(canEditLifecycleStage(camp, 'assignment', { isAdmin: true }), true);
  assert.equal(canEditLifecycleStage(camp, 'execution', { isAdmin: true }), true);
});

test('Admin can edit Request/Assignment/Execution after Financial and Payment Done', () => {
  const camp = {
    status: 'executed',
    lifecycleStage: 'financial',
    financePaymentStatus: 'paid',
  };
  assert.equal(canEditLifecycleStage(camp, 'request'), false);
  assert.equal(canEditLifecycleStage(camp, 'assignment'), false);
  assert.equal(canEditLifecycleStage(camp, 'execution'), false);
  assert.equal(canEditLifecycleStage(camp, 'request', { isAdmin: true }), true);
  assert.equal(canEditLifecycleStage(camp, 'assignment', { isAdmin: true }), true);
  assert.equal(canEditLifecycleStage(camp, 'execution', { isAdmin: true }), true);
  assert.equal(canEditLifecycleStage(camp, 'financial', { isAdmin: true }), true);
});

test('legacy refused execution still blocks finance readiness', () => {
  const camp = { executionStatus: 'Refused' };
  assert.equal(isExecutionCancellationForFinance(camp), false);
  assert.ok(getExecutionFinanceBlockers(camp).length > 0);
});

test('complete execution with consumables zero is ready for auto Financial advance', () => {
  const mapped = [{ productId: 'p1', itemName: 'Test Strip' }];
  const camp = {
    executionStatus: 'Marked Executed',
    chargeableStatus: 'Chargeable',
    inTime: '09:00',
    attire: 'No Issues',
    outTime: '12:00',
    kmRoundTrip: 0,
    actualPatients: 10,
    rxCount: 0,
    executionDocuments: [
      { docType: 'doctor_form' },
      { docType: 'patient_form' },
    ],
    consumablesUsed: [{ productId: 'p1', quantityUsed: 0, wastage: 0 }],
  };
  assert.equal(isExecutionReadyForFinance(camp, mapped), true);
  assert.deepEqual(getExecutionFinanceBlockers(camp, mapped), []);
});

test('blank consumable usage blocks finance readiness even when other fields are complete', () => {
  const mapped = [{ productId: 'p1', itemName: 'Test Strip' }];
  const camp = {
    executionStatus: 'Marked Executed',
    chargeableStatus: 'Chargeable',
    inTime: '09:00',
    attire: 'No Issues',
    outTime: '12:00',
    kmRoundTrip: 5,
    actualPatients: 10,
    rxCount: 1,
    executionDocuments: [
      { docType: 'doctor_form' },
      { docType: 'patient_form' },
    ],
    consumablesUsed: [{ productId: 'p1', quantityUsed: '', wastage: '' }],
  };
  const blockers = getExecutionFinanceBlockers(camp, mapped);
  assert.ok(blockers.some((b) => /Test Strip/i.test(b) && /0 if none/i.test(b)));
  assert.equal(isExecutionReadyForFinance(camp, mapped), false);
});

test('Admin can persist an explicit Execution Status instead of auto Planned→Executed', () => {
  const auto = lifecyclePayloadFromBody(
    {
      executionStatus: 'Camp Scheduled',
      chargeableStatus: 'Chargeable',
      inTime: '09:00',
      attire: 'No Issues',
    },
    { executionStatus: 'Camp Scheduled' },
  );
  assert.equal(auto.executionStatus, 'Marked Executed');

  const explicit = lifecyclePayloadFromBody(
    {
      executionStatus: 'Camp Scheduled',
      chargeableStatus: 'Chargeable',
      inTime: '09:00',
      attire: 'No Issues',
    },
    { executionStatus: 'Camp Completed' },
    { allowExplicitExecutionStatus: true },
  );
  assert.equal(explicit.executionStatus, 'Camp Scheduled');

  const cancelled = lifecyclePayloadFromBody(
    { executionStatus: 'Cancelled by Tylo' },
    { executionStatus: 'Camp Completed' },
    { allowExplicitExecutionStatus: true },
  );
  assert.equal(cancelled.executionStatus, 'Cancelled by Tylo');
});

test('Payment Confirmed locks all edits for non-admins; Admin may still edit', () => {
  const camp = {
    status: 'executed',
    lifecycleStage: 'financial',
    paymentSubmitStatus: 'payment_confirmed',
  };
  assert.equal(canEditLifecycleStage(camp, 'financial', { isAdmin: false }), false);
  assert.equal(canEditLifecycleStage(camp, 'execution', { isAdmin: false }), false);
  assert.equal(canEditLifecycleStage(camp, 'financial', { isAdmin: true }), true);
  assert.equal(canEditLifecycleStage(camp, 'request', { isAdmin: true }), true);
});

test('canSaveCancelledOtherPayouts closes after Payment Confirmed; stays open before Confirm', () => {
  const camp = {
    status: 'cancelled',
    lifecycleStage: 'financial',
    executionStatus: 'Cancelled by Client',
    financePaymentStatus: 'paid',
  };
  assert.equal(canEditLifecycleStage(camp, 'financial', { isAdmin: false }), false);
  // Payment Done alone still allows Other Payouts when not Payment Confirmed.
  assert.equal(canSaveCancelledOtherPayouts(camp, 'financial'), true);
  assert.equal(canSaveCancelledOtherPayouts({
    ...camp,
    paymentSubmitStatus: 'payment_confirmed',
  }, 'financial'), false);
  assert.equal(canSaveCancelledOtherPayouts({
    ...camp,
    executionStatus: 'Cancelled by Tylo',
    financePaymentStatus: '',
  }, 'financial'), true);
  assert.equal(canSaveCancelledOtherPayouts({
    status: 'cancelled',
    lifecycleStage: 'financial',
    executionStatus: 'Camp Ongoing',
  }, 'financial'), false);
});

test('cancelled camps keep Other Payouts and lock Camp/Travel/OT payouts', () => {
  const next = lifecyclePayloadFromBody(
    {
      otherExpenses: 250,
      campAmount: 1800,
      travelling: 200,
      overtimeExpense: 100,
      totalPayout: 2350,
      executionStatus: 'Cancelled by Client',
    },
    {
      status: 'cancelled',
      executionStatus: 'Cancelled by Client',
      campAmount: 0,
      travelling: 0,
      overtimeExpense: 0,
      otherExpenses: 0,
    },
  );
  assert.equal(next.otherExpenses, 250);
  assert.equal(next.campAmount, undefined);
  assert.equal(next.travelling, undefined);
  assert.equal(next.overtimeExpense, undefined);
  assert.equal(next.totalPayout, 250);
});

test('legacy cancelledBy camps accept Other Payouts-only body without wiping existing payout parts', () => {
  const next = lifecyclePayloadFromBody(
    { otherExpenses: 175 },
    {
      status: 'cancelled',
      cancelledBy: 'brand',
      executionStatus: 'Camp Ongoing',
      campAmount: 1800,
      travelling: 200,
      overtimeExpense: 50,
      otherExpenses: 0,
      totalPayout: 2050,
    },
  );
  assert.equal(next.otherExpenses, 175);
  assert.equal(next.campAmount, undefined);
  assert.equal(next.travelling, undefined);
  assert.equal(next.overtimeExpense, undefined);
  assert.equal(next.totalPayout, 2225);
});

test('financePatchFromPaymentActionBody persists Confirm Payment amounts for Excel export', () => {
  const patch = financePatchFromPaymentActionBody(
    {
      campAmount: 4200,
      travelling: 300,
      overtimeExpense: 100,
      otherExpenses: 50,
      totalPayout: 0,
      campRevenue: 8000,
      travelRevenue: 0,
      overtimeRevenue: 0,
      otherRevenue: 0,
    },
    {
      status: 'executed',
      lifecycleStage: 'financial',
      executionStatus: 'Camp Completed',
      campAmount: 0,
      travelling: 0,
      overtimeExpense: 0,
      otherExpenses: 0,
      totalPayout: 0,
    },
  );
  assert.equal(patch.campAmount, 4200);
  assert.equal(patch.travelling, 300);
  assert.equal(patch.overtimeExpense, 100);
  assert.equal(patch.otherExpenses, 50);
  assert.equal(patch.totalPayout, 4650);
  assert.equal(patch.campRevenue, 8000);
});

test('financePatchFromPaymentActionBody returns empty patch when body has no finance keys', () => {
  const patch = financePatchFromPaymentActionBody(
    { paymentRemark: 'Waiting for UTR' },
    { campAmount: 1800, totalPayout: 1800 },
  );
  assert.deepEqual(patch, {});
});

test('lifecyclePayloadFromBody persists travel estimate source and manual reason', () => {
  const next = lifecyclePayloadFromBody(
    {
      kmRoundTrip: 24.6,
      kmRoundTripSource: 'manual',
      kmRoundTripManualReason: 'HCW stayed overnight',
      kmRoundTripEstimateStatus: 'Estimated from HCW PIN 400058 to camp venue (round trip).',
      kmRoundTripEstimateKey: '400058|19.1197|72.8468',
    },
    { kmRoundTrip: 0 },
  );
  assert.equal(next.kmRoundTrip, 24.6);
  assert.equal(next.kmRoundTripSource, 'manual');
  assert.equal(next.kmRoundTripManualReason, 'HCW stayed overnight');
  assert.equal(next.kmRoundTripEstimateKey, '400058|19.1197|72.8468');
});

test('legacy camps keep empty kmRoundTripSource when body omits travel source', () => {
  const next = lifecyclePayloadFromBody(
    { kmRoundTrip: 36 },
    { kmRoundTrip: 36, kmRoundTripSource: '' },
  );
  assert.equal(next.kmRoundTrip, 36);
  assert.equal(next.kmRoundTripSource, '');
});

test('Camp PUT cannot set or reverse Payment Done (Finance One only)', () => {
  const unpaid = lifecyclePayloadFromBody(
    { financePaymentStatus: 'paid' },
    { financePaymentStatus: 'under_review' },
  );
  assert.notEqual(unpaid.financePaymentStatus, 'paid');

  const paid = lifecyclePayloadFromBody(
    { financePaymentStatus: 'not_paid' },
    { financePaymentStatus: 'paid' },
  );
  assert.equal(paid.financePaymentStatus, 'paid');
});

test('Super Admin can edit Financial stage regardless of payment, settlement, or cancellation stage', () => {
  const cases = [
    { status: 'executed', lifecycleStage: 'financial', paymentSubmitStatus: 'payment_confirmed' },
    { status: 'executed', lifecycleStage: 'financial', paymentSubmitStatus: 'payment_hold' },
    { status: 'executed', lifecycleStage: 'financial', financePaymentStatus: 'paid', paymentSubmitStatus: 'payment_confirmed' },
    { status: 'cancelled', lifecycleStage: 'financial', executionStatus: 'Cancelled by Tylo', paymentSubmitStatus: 'payment_confirmed', financePaymentStatus: 'paid' },
    { status: 'cancelled', lifecycleStage: 'request', executionStatus: 'Cancelled by Client', cancelledBy: 'brand' },
  ];
  for (const camp of cases) {
    assert.equal(canEditLifecycleStage(camp, 'financial', { isSuperAdmin: true }), true);
  }
  // Regular non-admin stays locked on confirmed/paid financial camps.
  assert.equal(canEditLifecycleStage(cases[2], 'financial', { isAdmin: false, isSuperAdmin: false }), false);
});

test('Super Admin can modify all Revenue and Payout sections on cancelled Non-Chargeable Financial camps', () => {
  const pricing = {
    executedCampUnit: 5000,
    cancelledCampUnit: 1000,
    otUnit: 400,
    minimumPatientCovered: 50,
    extPatientUnit: 10,
    minimumKmsCovered: 100,
    kmsUnit: 5,
    campDuration: '4:00',
  };
  const existing = {
    campDate: '2026-12-01',
    startTime: '09:00',
    endTime: '12:00',
    totalHours: 4,
    status: 'cancelled',
    lifecycleStage: 'financial',
    executionStatus: 'Cancelled by Client',
    chargeableStatus: 'Non-Chargeable',
    paymentSubmitStatus: 'payment_confirmed',
    financePaymentStatus: 'paid',
    paidAmount: 1800,
    campRevenue: 0,
    travelRevenue: 0,
    overtimeRevenue: 0,
    otherRevenue: 0,
    totalRevenue: 0,
    campAmount: 0,
    travelling: 0,
    overtimeExpense: 0,
    otherExpenses: 0,
    totalPayout: 0,
  };
  const next = lifecyclePayloadFromBody(
    {
      campRevenue: 2500,
      travelRevenue: 300,
      overtimeRevenue: 200,
      otherRevenue: 150,
      campAmount: 1500,
      travelling: 250,
      overtimeExpense: 100,
      otherExpenses: 75,
    },
    existing,
    { pricing, isSuperAdmin: true },
  );
  assert.equal(next.campRevenue, 2500);
  assert.equal(next.travelRevenue, 300);
  assert.equal(next.overtimeRevenue, 200);
  assert.equal(next.otherRevenue, 150);
  assert.equal(next.totalRevenue, 3150);
  assert.equal(next.campAmount, 1500);
  assert.equal(next.travelling, 250);
  assert.equal(next.overtimeExpense, 100);
  assert.equal(next.otherExpenses, 75);
  assert.equal(next.totalPayout, 1925);
  assert.equal(next.balance, 125);
  assert.equal(next.netContribution, 1225);

  const savedDoc = { ...existing, ...next, superAdminFinanceOverride: true };
  applyCampBusinessLogic(savedDoc, { pricing, payeeAmount: 9999 });
  assert.equal(savedDoc.campRevenue, 2500);
  assert.equal(savedDoc.totalRevenue, 3150);
  assert.equal(savedDoc.campAmount, 1500);
  assert.equal(savedDoc.totalPayout, 1925);
});

test('Super Admin direct Total Revenue and Total Payout edits persist when parts differ', () => {
  const next = lifecyclePayloadFromBody(
    {
      campRevenue: 0,
      travelRevenue: 0,
      overtimeRevenue: 0,
      otherRevenue: 0,
      totalRevenue: 4400,
      campAmount: 0,
      travelling: 0,
      overtimeExpense: 0,
      otherExpenses: 0,
      totalPayout: 2100,
    },
    { status: 'executed', lifecycleStage: 'financial', paidAmount: 500 },
    { isSuperAdmin: true },
  );
  assert.equal(next.totalRevenue, 4400);
  assert.equal(next.totalPayout, 2100);
  assert.equal(next.netContribution, 2300);
  assert.equal(next.balance, 1600);
});
