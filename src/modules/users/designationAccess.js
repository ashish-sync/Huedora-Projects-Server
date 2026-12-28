import { ROLE_PERMISSIONS } from '../../config/constants.js';
import { shouldApplyDesignationRoleIds } from './seedRoles.js';

/** Template permissions for Camp Coordinator — seed creates the role if missing; never overwrites. */
export const CAMP_COORDINATOR_PERMISSIONS = [...ROLE_PERMISSIONS['Camp Coordinator']];

const CAMP_COORDINATOR_TEMPLATE = {
  roleNames: ['Camp Coordinator'],
  summary:
    'Document One, Camp One (incl. Confirm / Hold / Unhold / Submit to Finance One), Request One, Operations Dashboard & Notifications, and Verification One.',
  modules: [
    { moduleId: 'agreements', access: 'All' },
    { moduleId: 'camps', access: 'All' },
    { moduleId: 'assetRequests', access: 'View, Request' },
    { moduleId: 'platform', access: 'All' },
    { moduleId: 'verifications', access: 'Viewer' },
    { moduleId: 'finance', access: 'View, Add' },
  ],
};

export const DESIGNATION_ACCESS_TEMPLATES = {
  'camp coordinator': CAMP_COORDINATOR_TEMPLATE,
  // Legacy title — same access as Camp Coordinator
  'healthcare camp coordinator': CAMP_COORDINATOR_TEMPLATE,
};

export function normalizeDesignationKey(designation) {
  return String(designation || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function getDesignationAccessTemplate(designation) {
  return DESIGNATION_ACCESS_TEMPLATES[normalizeDesignationKey(designation)] || null;
}

export function hasDesignationAccessTemplate(designation) {
  return Boolean(getDesignationAccessTemplate(designation));
}

export function designationRoleNames(designation) {
  return getDesignationAccessTemplate(designation)?.roleNames || [];
}

export async function resolveDesignationRoleIds(designation, Role) {
  const template = getDesignationAccessTemplate(designation);
  if (!template) return null;
  const roles = await Role.find({ isDeleted: false });
  const byName = new Map(roles.map((r) => [r.name, r]));
  const ids = [];
  for (const name of template.roleNames) {
    const role = byName.get(name);
    if (!role) {
      throw new Error(`Role "${name}" is missing — restart the server to seed designation roles`);
    }
    ids.push(String(role._id));
  }
  return [...new Set(ids)];
}

/**
 * Assign designation template roleIds only when the user has no access set at all (RBAC-07 / W0.6).
 * Never reset custom Access Control role bundles on boot.
 */
export async function applyDesignationAccessRoles(User, Role) {
  const users = await User.find({ isDeleted: false });
  let updated = 0;
  for (const user of users) {
    if (!hasDesignationAccessTemplate(user.designation)) continue;
    if (!shouldApplyDesignationRoleIds(user.roleIds, user.grantedPermissions)) continue;
    const ids = await resolveDesignationRoleIds(user.designation, Role);
    if (!ids?.length) continue;
    user.roleIds = ids;
    await user.save();
    updated += 1;
  }
  if (updated) {
    console.log(`[roles] Applied designation access for ${updated} user(s) with empty roleIds`);
  }
  return updated;
}
