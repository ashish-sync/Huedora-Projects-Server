/**
 * Camp One centralised authorisation.
 *
 * What someone can do comes from the Camp One ticks in Access Control: View, Edit, Approve.
 * Admin-only extras (Hold, Unhold, Payment Confirmed edits, patients, consents) also need System Role Admin.
 * Super Admin can do everything; delete and recovery stay with Super Admin.
 * Visibility (which camps) comes from assigned programmes + reporting hierarchy
 * via campOps.clientAccess / userTeamScope — not from this module.
 */
import { AppError } from '../../utils/helpers.js';
import {
  normalizeSystemRole,
  resolveSystemRole,
  userIsSuperAdmin,
} from '../users/systemRole.js';
import { PERMISSIONS } from '../../config/constants.js';
import { collectUserPermissions } from '../users/userAccess.js';
import { isTeamLeaderDesignation } from './campDatePolicy.js';

export const CAMP_SYSTEM_ROLES = Object.freeze(['Super Admin', 'Admin', 'User']);

/** Resolve platform system role for Camp One (stored value, then designation map). */
export function resolveCampSystemRole(user = {}) {
  return resolveSystemRole({
    systemRole: user?.systemRole,
    designation: user?.designation,
  });
}

export function isCampSuperAdmin(user = {}) {
  return resolveCampSystemRole(user) === 'Super Admin';
}

export function isCampAdmin(user = {}) {
  const role = resolveCampSystemRole(user);
  return role === 'Admin' || role === 'Super Admin';
}

export function isCampUser(user = {}) {
  return resolveCampSystemRole(user) === 'User';
}

/** `user` must carry its roles, as signed-in users do (`populate('roleIds')`). */
function holds(user, ...keys) {
  if (isCampSuperAdmin(user)) return true;
  const held = collectUserPermissions(user);
  return held.has(PERMISSIONS.ALL) || keys.some((key) => held.has(key));
}

/** Any Camp One tick opens the module: Edit and Approve are no use without seeing the camps. */
export function canAccessCampModule(user = {}) {
  return holds(user, PERMISSIONS.CAMPS_READ, PERMISSIONS.CAMPS_REQUEST, PERMISSIONS.CAMPS_APPROVE);
}

/** Admin or Super Admin who also has Camp One. */
export function isCampAdminWithAccess(user = {}) {
  return isCampAdmin(user) && canAccessCampModule(user);
}

export function canReadCamps(user = {}) {
  return canAccessCampModule(user);
}

export function canExportCamps(user = {}) {
  return canAccessCampModule(user);
}

/** Edit: create and change camps. */
export function canRequestCamps(user = {}) {
  return holds(user, PERMISSIONS.CAMPS_REQUEST);
}

/** Approve covers self-approve too. */
export function canApproveCamps(user = {}) {
  return holds(user, PERMISSIONS.CAMPS_APPROVE);
}

export function canRejectCamps(user = {}) {
  return canApproveCamps(user);
}

export function canImportCamps(user = {}) {
  return canRequestCamps(user);
}

export function canCreateViaPasteOrEmail(user = {}) {
  return canRequestCamps(user);
}

export function canMintExecutorLink(user = {}) {
  return canRequestCamps(user);
}

export function canBulkCampAction(user = {}) {
  return canApproveCamps(user) || canRequestCamps(user) || isCampAdminWithAccess(user);
}

/** Money moves with Approve; Hold / Unhold also need System Role Admin. */
export function canConfirmPayment(user = {}) {
  return canApproveCamps(user);
}

/** Submit to Finance One, after Confirm Payment. */
export function canSubmitToFinance(user = {}) {
  return canApproveCamps(user);
}

export function canHoldPayment(user = {}) {
  return isCampAdmin(user) && canApproveCamps(user);
}

export function canUnholdPayment(user = {}) {
  return isCampAdmin(user) && canApproveCamps(user);
}

export function canOverrideCancelled(user = {}) {
  return isCampAdmin(user);
}

export function canOverrideStageStatus(user = {}) {
  return isCampAdmin(user);
}

export function canEditPaymentConfirmed(user = {}) {
  return isCampAdmin(user);
}

export function canSaveFinancialChanges(user = {}) {
  return isCampAdmin(user) && canRequestCamps(user);
}

/** Soft-delete + recovery: Super Admin only. */
export function canDeleteCamps(user = {}) {
  return isCampSuperAdmin(user);
}

export function canRecoverCamps(user = {}) {
  return isCampSuperAdmin(user);
}

/**
 * Historical camp dates (>2 days ago): Admin (incl. Team Leader designation) or Super Admin.
 * Matches locked policy — retain existing override for Admin and Team Leader.
 */
export function canSetHistoricalCampDates(user = {}) {
  if (!user) return false;
  if (isCampAdmin(user)) return true;
  return isTeamLeaderDesignation(user.designation);
}

/**
 * Full-record Cancelled edit is Admin/Super Admin only.
 * Users still save Other Payouts via canSaveCancelledOtherPayouts on PUT.
 * Rejected camps stay editable at Request for correction/resubmission.
 */
export function canEditCampRecord(user = {}, camp = {}) {
  if (!canRequestCamps(user)) return false;
  const status = String(camp?.status || '').trim().toLowerCase();
  if (status === 'cancelled' && !canOverrideCancelled(user)) return false;
  if (isPaymentConfirmedStatus(camp) && !canEditPaymentConfirmed(user)) return false;
  return true;
}

function isPaymentConfirmedStatus(camp = {}) {
  const submit = String(camp?.paymentSubmitStatus || '').trim().toLowerCase();
  if (submit === 'payment_confirmed') return true;
  const status = String(camp?.status || '').trim().toLowerCase();
  const payment = String(camp?.paymentStatus || camp?.financialStatus || '').trim().toLowerCase();
  return status === 'payment_confirmed'
    || payment === 'payment_confirmed'
    || payment === 'confirmed';
}

/** Map bulk / finance action names to auth predicates. */
export function canPerformCampAction(user = {}, action = '') {
  const key = String(action || '').trim();
  switch (key) {
    case 'approve':
    case 'reject':
    case 'execute':
    case 'request-information':
    case 'cancel':
    case 'close':
    case 'submitToFinance':
      return canSubmitToFinance(user);
    case 'submit-review':
      return canApproveCamps(user) || canRequestCamps(user);
    case 'confirmPayment':
      return canConfirmPayment(user);
    case 'hold':
      return canHoldPayment(user);
    case 'unhold':
    case 'releaseHold':
      return canUnholdPayment(user);
    case 'saveFinancialChanges':
      return canSaveFinancialChanges(user);
    case 'delete':
      return canDeleteCamps(user);
    default:
      return canRequestCamps(user);
  }
}

/**
 * Express middleware: require any Camp One tick.
 */
export function requireCampModuleAccess(req, _res, next) {
  if (!req.user) return next(new AppError('Authentication required', 401, 'UNAUTHORIZED'));
  if (!canAccessCampModule(req.user)) {
    return next(new AppError('Forbidden', 403, 'FORBIDDEN'));
  }
  next();
}

/**
 * Express middleware factory for a Camp One action predicate.
 * @param {(user: object) => boolean} predicate
 */
export function requireCampAuth(predicate, message = 'Forbidden') {
  return (req, _res, next) => {
    if (!req.user) return next(new AppError('Authentication required', 401, 'UNAUTHORIZED'));
    if (!predicate(req.user)) {
      return next(new AppError(message, 403, 'FORBIDDEN'));
    }
    next();
  };
}

export const requireCampRead = requireCampAuth(canReadCamps);
export const requireCampRequest = requireCampAuth(canRequestCamps);
export const requireCampApprove = requireCampAuth(canApproveCamps);
export const requireCampConfirmPayment = requireCampAuth(canConfirmPayment);
export const requireCampHold = requireCampAuth(canHoldPayment, 'Only Admin or Super Admin can Hold payments');
export const requireCampUnhold = requireCampAuth(canUnholdPayment, 'Only Admin or Super Admin can Unhold payments');
export const requireCampSubmitToFinance = requireCampAuth(canSubmitToFinance);
export const requireCampDelete = requireCampAuth(canDeleteCamps, 'Only Super Admin can delete camps');
export const requireCampRecover = requireCampAuth(canRecoverCamps, 'Only Super Admin can recover deleted camps');
export const requireCampAdmin = requireCampAuth(isCampAdminWithAccess, 'Only Admin or Super Admin may perform this action');
export const requireCampExport = requireCampAuth(canExportCamps);
export const requireCampImport = requireCampAuth(canImportCamps);
export const requireCampBulk = requireCampAuth(canBulkCampAction);

/** Re-export for callers that previously used normalizeSystemRole on camp paths. */
export { normalizeSystemRole, userIsSuperAdmin };
