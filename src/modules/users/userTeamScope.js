/**
 * Team Leader scope: view/manage only users in the reporting subtree
 * and data belonging to that team.
 */
import { AppError } from '../../utils/helpers.js';
import { isTeamLeaderDesignation } from '../campOps/campDatePolicy.js';
import { userIsSuperAdmin } from './systemRole.js';
import { User } from './user.model.js';
import { listSubtreeUserIds } from './user.hierarchy.js';

function asId(value) {
  if (value == null || value === '') return null;
  return String(value?._id || value).trim() || null;
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

/** True when actor is a Team Leader (designation) and not platform Super Admin. */
export function isTeamLeaderUser(user = {}) {
  if (!user) return false;
  if (userIsSuperAdmin(user)) return false;
  return isTeamLeaderDesignation(user.designation);
}

/**
 * Team Leaders must be limited to their reporting subtree for people + operational data.
 * Super Admin and non–Team Leader Admins remain organisation-wide.
 */
export function requiresTeamDataScope(user = {}) {
  return isTeamLeaderUser(user);
}

/** Active subtree user ids under this manager (excludes self). */
export async function resolveTeamMemberIds(managerId, { includeSelf = false } = {}) {
  const root = asId(managerId);
  if (!root) return [];
  const subtree = await listSubtreeUserIds(root);
  if (!includeSelf) return subtree;
  return [root, ...subtree.filter((id) => id !== root)];
}

/** Normalized emails for the manager + active reports (subtree). */
export async function resolveTeamMemberEmails(managerId, { includeSelf = true } = {}) {
  const ids = await resolveTeamMemberIds(managerId, { includeSelf });
  if (!ids.length) return [];
  const rows = await User.find({
    _id: { $in: ids },
    isDeleted: false,
    isActive: true,
  }).select('email');
  return [...new Set(rows.map((row) => normalizeEmail(row.email)).filter(Boolean))];
}

/**
 * Mongo filter for listing users a Team Leader may see.
 * Super Admin / unrestricted → null (no extra filter).
 */
export async function userListFilterForActor(actor) {
  if (!requiresTeamDataScope(actor)) return null;
  const actorId = asId(actor._id || actor.id);
  if (!actorId) return { _id: '__none__' };
  const memberIds = await resolveTeamMemberIds(actorId, { includeSelf: true });
  return { _id: { $in: memberIds.length ? memberIds : [actorId] } };
}

/** Target must be self or in the Team Leader's reporting subtree. */
export async function assertActorMayAccessTeamMember(actor, targetUserId) {
  if (!requiresTeamDataScope(actor)) return;
  const actorId = asId(actor._id || actor.id);
  const targetId = asId(targetUserId);
  if (!actorId || !targetId) {
    throw new AppError('Forbidden', 403, 'FORBIDDEN');
  }
  if (actorId === targetId) return;
  const memberIds = await resolveTeamMemberIds(actorId, { includeSelf: false });
  if (!memberIds.includes(targetId)) {
    throw new AppError('You can only view or manage users who report to you', 403, 'FORBIDDEN');
  }
}

/** Alias used by user routes for manage checks. */
export async function assertActorMayManageTeamMember(actor, targetUserId) {
  return assertActorMayAccessTeamMember(actor, targetUserId);
}
