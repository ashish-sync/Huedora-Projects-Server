/**
 * RBAC-08 / W0.6 — system role seed policy: create-missing only.
 * Never replace user-edited role permission arrays on restart
 * (except Admin missing `*` — platform invariant).
 */

/**
 * @param {object|null} existing
 * @param {string} name
 * @param {string[]} templatePermissions
 * @returns {{ create?: object, patch?: object } | null}
 */
export function planSystemRoleSeed(existing, name, templatePermissions) {
  if (!existing) {
    return {
      create: {
        name,
        permissions: [...templatePermissions],
        isSystem: true,
        isDeleted: false,
      },
    };
  }

  const patch = {};
  if (existing.isDeleted) patch.isDeleted = false;
  if (existing.isSystem !== true) patch.isSystem = true;

  // Admin must retain full access — restore `*` if stripped; do not wipe other grants.
  if (name === 'Admin') {
    const perms = Array.isArray(existing.permissions) ? existing.permissions : [];
    if (!perms.includes('*')) {
      patch.permissions = ['*'];
    }
  }

  // Camp Coordinator / Editor / Approver / Viewer / Requester: never overwrite permissions.
  if (Object.keys(patch).length === 0) return null;
  return { patch };
}

/**
 * Designation access: assign template roleIds only when the user has no role and no hand-picked permissions.
 * Never reset Super Admin custom role bundles on boot (RBAC-07).
 */
export function shouldApplyDesignationRoleIds(currentRoleIds, grantedPermissions = []) {
  if (grantedPermissions?.length) return false;
  const current = [...new Set((currentRoleIds || []).map((id) => String(id?._id || id)).filter(Boolean))];
  return current.length === 0;
}
