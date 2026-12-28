import { AppError } from '../../utils/helpers.js';
import { PERMISSIONS } from '../../config/constants.js';
import { normalizeFinancePaymentStatus } from '../campOps/campOps.lifecycle.js';

/** Role names that may return a camp from Payout Queue → Camp One Financial. */
export const CAMP_PAYOUT_RETURN_ROLE_NAMES = new Set([
  'admin',
  'accounts',
]);

/** Platform systemRole values that may return (independent of RBAC roleIds). */
export const CAMP_PAYOUT_RETURN_SYSTEM_ROLES = new Set([
  'admin',
  'super admin',
]);

/**
 * Designations that may return a camp from Payout Queue.
 * Normalized with lowercase + collapsed spaces + en/em dash → hyphen.
 * Capability is role/designation/permission — never person email/name (CAMP-010).
 */
export const CAMP_PAYOUT_RETURN_DESIGNATIONS = new Set([
  'ops. support team',
  'ops. manager',
  'ops support team',
  'manager',
  // Pre-rename titles (transitional)
  'accounts',
  'lead - technology & process implementation',
  'lead - process & tech',
]);

/** Who may correct or reverse a camp payment already marked Paid in Full: Admin and Super Admin. */
export function canCorrectPaidCamp(user, permissions) {
  return Boolean(permissions?.has?.(PERMISSIONS.ALL))
    || CAMP_PAYOUT_RETURN_SYSTEM_ROLES.has(normalizePayoutReturnKey(user?.systemRole));
}

export function normalizePayoutReturnKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ');
}

function collectRoleNames(user = {}) {
  const names = [];
  for (const role of user.roleIds || []) {
    const name = typeof role === 'object' ? role?.name : '';
    if (name) names.push(name);
  }
  for (const role of user.roles || []) {
    const name = typeof role === 'object' ? role?.name : role;
    if (name) names.push(name);
  }
  return names.map((name) => normalizePayoutReturnKey(name));
}

function collectPermissionKeys(user = {}, permissions) {
  const perms = new Set(
    permissions instanceof Set ? [...permissions] : permissions || []
  );
  for (const role of user.roleIds || []) {
    for (const p of role?.permissions || []) perms.add(p);
  }
  for (const role of user.roles || []) {
    for (const p of role?.permissions || []) perms.add(p);
  }
  for (const p of user.grantedPermissions || user.permissions || []) perms.add(p);
  return perms;
}

/**
 * Admin (* / systemRole), finance:payout-return, Ops Support Team / Manager
 * (and pre-rename Accounts / Lead – Process & Tech), or Accounts role may push
 * a camp back from Payout Queue.
 * Person-specific email/name allowlists were removed (CAMP-010).
 */
export function canReturnCampFromPayoutQueue(user, permissions) {
  const perms = collectPermissionKeys(user, permissions);
  if (perms.has(PERMISSIONS.ALL) || perms.has('*')) return true;
  if (perms.has(PERMISSIONS.FINANCE_PAYOUT_RETURN)) return true;

  const systemRole = normalizePayoutReturnKey(user?.systemRole);
  if (CAMP_PAYOUT_RETURN_SYSTEM_ROLES.has(systemRole)) return true;

  const designation = normalizePayoutReturnKey(user?.designation);
  if (CAMP_PAYOUT_RETURN_DESIGNATIONS.has(designation)) return true;

  for (const roleName of collectRoleNames(user)) {
    if (CAMP_PAYOUT_RETURN_ROLE_NAMES.has(roleName)) return true;
  }

  return false;
}

export function assertCanReturnCampFromPayoutQueue(user, permissions) {
  if (canReturnCampFromPayoutQueue(user, permissions)) return;
  throw new AppError(
    'Only Admin, Accounts, Ops Support Team / Manager, or users with finance:payout-return can return a camp from Payout Queue',
    403,
    'FORBIDDEN',
  );
}

/**
 * Fields blanked on return. Must be passed to save/upsert as clearKeys —
 * mergeDocumentFields otherwise preserves non-blank existing values and the
 * camp stays in Payout Queue (hiding Confirm Payment on Financial).
 */
export const CAMP_PAYOUT_RETURN_CLEAR_KEYS = [
  'submittedToFinanceAt',
  'submittedToFinanceById',
  'submittedToFinanceByEmail',
  'financePaymentStatus',
  'paymentConfirmedAt',
];

/**
 * Clear Finance One queue membership and restore Camp One Financial as if the
 * camp just arrived from Execution — Pending Confirmation — so revenue/payout
 * amounts can be edited and Confirm Payment run again before re-submit.
 * Payment Done camps cannot be returned.
 *
 * Callers must persist with `save({ clearKeys: CAMP_PAYOUT_RETURN_CLEAR_KEYS })`
 * (or equivalent upsert clearKeys) so blank clears actually stick.
 */
export function applyReturnCampFromPayoutQueue(camp) {
  if (!camp) {
    throw new AppError('Camp payout not found', 404);
  }
  if (!camp.submittedToFinanceAt) {
    throw new AppError('Camp is not in the Payout Queue', 400, 'VALIDATION_ERROR');
  }
  if (normalizeFinancePaymentStatus(camp.financePaymentStatus) === 'paid') {
    throw new AppError(
      'Payment Done camps cannot be returned to Camp One Financial',
      400,
      'INVALID_TRANSITION',
    );
  }

  camp.submittedToFinanceAt = null;
  camp.submittedToFinanceById = null;
  camp.submittedToFinanceByEmail = '';
  camp.financePaymentStatus = '';
  camp.paymentConfirmedAt = null;
  // Same state as Mark Complete → Financial (Pending Confirmation).
  camp.paymentSubmitStatus = 'payment_not_checked';
  camp.lifecycleStage = 'financial';
  return camp;
}
