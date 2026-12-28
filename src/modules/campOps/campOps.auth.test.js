import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveCampSystemRole,
  isCampSuperAdmin,
  isCampAdmin,
  isCampUser,
  canAccessCampModule,
  canReadCamps,
  canRequestCamps,
  isCampAdminWithAccess,
  canApproveCamps,
  canConfirmPayment,
  canSubmitToFinance,
  canHoldPayment,
  canUnholdPayment,
  canDeleteCamps,
  canRecoverCamps,
  canEditCampRecord,
  canSetHistoricalCampDates,
  canPerformCampAction,
  canExportCamps,
  canSaveFinancialChanges,
} from './campOps.auth.js';

const superAdmin = { systemRole: 'Super Admin', designation: 'Business Head', email: 'sa@tylo.local' };
const roleIds = [{ name: 'Camp Coordinator', permissions: ['camps:read', 'camps:request', 'camps:approve'] }];
const admin = { roleIds, systemRole: 'Admin', designation: 'Ops. Manager', email: 'admin@tylo.local' };
const teamLeader = { roleIds, systemRole: 'Admin', designation: 'Team Leader', email: 'tl@tylo.local' };
const user = { roleIds, systemRole: 'User', designation: 'Camp Coordinator', email: 'user@tylo.local' };
const noRole = { designation: '', email: 'none@tylo.local' };

test('resolveCampSystemRole uses stored systemRole then designation', () => {
  assert.equal(resolveCampSystemRole(superAdmin), 'Super Admin');
  assert.equal(resolveCampSystemRole(admin), 'Admin');
  assert.equal(resolveCampSystemRole(user), 'User');
  assert.equal(resolveCampSystemRole({ designation: 'Team Leader' }), 'Admin');
  assert.equal(resolveCampSystemRole({ designation: 'Camp Coordinator' }), 'User');
  assert.equal(resolveCampSystemRole(noRole), '');
});

test('role helpers classify the three tiers', () => {
  assert.equal(isCampSuperAdmin(superAdmin), true);
  assert.equal(isCampSuperAdmin(admin), false);
  assert.equal(isCampAdmin(admin), true);
  assert.equal(isCampAdmin(teamLeader), true);
  assert.equal(isCampAdmin(user), false);
  assert.equal(isCampUser(user), true);
  assert.equal(canAccessCampModule(user), true);
  assert.equal(canAccessCampModule(noRole), false);
});

test('the Camp One ticks decide, whatever the System Role', () => {
  for (const systemRole of ['User', 'Admin']) {
    const holding = (...grantedPermissions) => ({ systemRole, grantedPermissions });
    const can = (actor) => [canReadCamps, canRequestCamps, canApproveCamps, canSubmitToFinance].map((check) => check(actor));
    assert.deepEqual(can(holding()), [false, false, false, false]);
    assert.deepEqual(can(holding('camps:read')), [true, false, false, false]);
    assert.deepEqual(can(holding('camps:read', 'camps:request')), [true, true, false, false]);
    assert.deepEqual(can(holding('camps:read', 'camps:approve')), [true, false, true, true]);
    assert.equal(canPerformCampAction(holding('camps:request'), 'approve'), false);
    assert.equal(isCampAdminWithAccess(holding()), false);
  }
  assert.equal(canApproveCamps({ systemRole: 'Super Admin' }), true);
});

test('with all three ticks, everyone can read, approve, confirm, submit to finance, and export', () => {
  for (const actor of [superAdmin, admin, user]) {
    assert.equal(canReadCamps(actor), true);
    assert.equal(canApproveCamps(actor), true);
    assert.equal(canConfirmPayment(actor), true);
    assert.equal(canSubmitToFinance(actor), true);
    assert.equal(canExportCamps(actor), true);
  }
});

test('Hold / Unhold / Save Financial are Admin+ only', () => {
  assert.equal(canHoldPayment(user), false);
  assert.equal(canUnholdPayment(user), false);
  assert.equal(canSaveFinancialChanges(user), false);
  assert.equal(canHoldPayment(admin), true);
  assert.equal(canUnholdPayment(admin), true);
  assert.equal(canHoldPayment(superAdmin), true);
  assert.equal(canSaveFinancialChanges(superAdmin), true);
});

test('delete and recovery are Super Admin only', () => {
  assert.equal(canDeleteCamps(superAdmin), true);
  assert.equal(canRecoverCamps(superAdmin), true);
  assert.equal(canDeleteCamps(admin), false);
  assert.equal(canRecoverCamps(admin), false);
  assert.equal(canDeleteCamps(user), false);
  assert.equal(canRecoverCamps(teamLeader), false);
});

test('Cancelled camps locked for User; Admin can override', () => {
  const cancelled = { status: 'cancelled' };
  assert.equal(canEditCampRecord(user, cancelled), false);
  assert.equal(canEditCampRecord(admin, cancelled), true);
  assert.equal(canEditCampRecord(superAdmin, cancelled), true);
});

test('Rejected camps remain editable at Request for Users', () => {
  const rejected = { status: 'rejected', lifecycleStage: 'request' };
  assert.equal(canEditCampRecord(user, rejected), true);
  assert.equal(canEditCampRecord(admin, rejected), true);
});

test('historical dates allowed for Admin, Team Leader, Super Admin', () => {
  assert.equal(canSetHistoricalCampDates(superAdmin), true);
  assert.equal(canSetHistoricalCampDates(admin), true);
  assert.equal(canSetHistoricalCampDates(teamLeader), true);
  assert.equal(canSetHistoricalCampDates(user), false);
  assert.equal(
    canSetHistoricalCampDates({ systemRole: 'User', designation: 'Team Leader' }),
    true,
  );
});

test('canPerformCampAction maps hold/confirm/delete correctly', () => {
  assert.equal(canPerformCampAction(user, 'confirmPayment'), true);
  assert.equal(canPerformCampAction(user, 'hold'), false);
  assert.equal(canPerformCampAction(user, 'unhold'), false);
  assert.equal(canPerformCampAction(admin, 'hold'), true);
  assert.equal(canPerformCampAction(admin, 'delete'), false);
  assert.equal(canPerformCampAction(superAdmin, 'delete'), true);
  assert.equal(canPerformCampAction(user, 'approve'), true);
});
