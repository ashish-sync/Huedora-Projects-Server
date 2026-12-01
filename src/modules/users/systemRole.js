/** Platform-level access tier shown in Access Control (independent of RBAC roleIds). */
export const SYSTEM_ROLES = ['Super Admin', 'Admin', 'User'];

const SYSTEM_ROLE_SET = new Set(SYSTEM_ROLES);

/**
 * Designation → System Role for backfill when systemRole is empty.
 * After the org rename, Ops Support Team / Manager titles are not forced here so
 * migrated people keep the platform tier they already had.
 */
const DESIGNATION_SYSTEM_ROLE = {
  'team leader': 'Admin',
  'business head': 'Super Admin',
  'camp coordinator': 'User',
  'ops. manager': 'Admin',
  'ops. support team': 'User',
  // Legacy titles (pre-rename) — kept so empty systemRole still backfills.
  'healthcare camp coordinator': 'User',
  'ops support team': 'User',
  manager: 'Admin',
  'operations leader': 'Admin',
  'system analyst': 'Admin',
  'lead - process & tech': 'Super Admin',
  'senior manager': 'Super Admin',
  'data analyst': 'User',
  'individual contributor': 'User',
  'logistics associate': 'User',
  'training manager': 'User',
  'team lead': 'Admin',
};

export function normalizeSystemRoleKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[–—−]/g, '-')
    .replace(/\s+/g, ' ');
}

export function normalizeSystemRole(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const match = SYSTEM_ROLES.find((role) => normalizeSystemRoleKey(role) === normalizeSystemRoleKey(raw));
  return match || '';
}

export function systemRoleFromDesignation(designation) {
  const key = normalizeSystemRoleKey(designation);
  return DESIGNATION_SYSTEM_ROLE[key] || '';
}

export function resolveSystemRole({ systemRole, designation, fallback = '' } = {}) {
  const explicit = normalizeSystemRole(systemRole);
  if (explicit) return explicit;
  const fromDesignation = systemRoleFromDesignation(designation);
  if (fromDesignation) return fromDesignation;
  return normalizeSystemRole(fallback) || '';
}

/**
 * Backfill empty systemRole from designation only.
 * Never overwrite an existing platform tier (protects designation renames).
 */
export async function applySystemRolesFromDesignation(User) {
  const users = await User.find({ isDeleted: false });
  let updated = 0;
  for (const user of users) {
    const current = normalizeSystemRole(user.systemRole);
    if (current) continue;
    const mapped = systemRoleFromDesignation(user.designation);
    if (!mapped) continue;
    user.systemRole = mapped;
    await user.save();
    updated += 1;
  }
  if (updated) {
    console.log(`[users] Applied system role from designation for ${updated} user(s)`);
  }
  return updated;
}

/** Platform Super Admin (systemRole), independent of RBAC `*`. */
export function userIsSuperAdmin(user) {
  return normalizeSystemRole(user?.systemRole) === 'Super Admin';
}

function roleNamesFromUser(user = {}) {
  const roles = Array.isArray(user.roleIds) ? user.roleIds : [];
  return roles
    .map((role) => String(role?.name || role || '').trim().toLowerCase())
    .filter(Boolean);
}

const CAMP_FACING_RBAC_ROLES = new Set([
  'viewer',
  'requester',
  'editor',
  'approver',
  'camp coordinator',
  'camprequester',
  'campapprover',
]);

/**
 * Pure decision helper for Viewer → User cutover.
 * Returns 'User' when migration should set systemRole, otherwise ''.
 */
export function planViewerRbacToSystemUser(user = {}) {
  const current = normalizeSystemRole(user.systemRole);
  if (current === 'Admin' || current === 'Super Admin') return '';

  const names = roleNamesFromUser(user);
  const isViewer = names.includes('viewer');
  if (isViewer && current !== 'User') return 'User';
  if (!current && names.some((name) => CAMP_FACING_RBAC_ROLES.has(name))) return 'User';
  return '';
}

/**
 * Camp One cutover: RBAC Viewer → platform System Role User.
 * Never demotes Admin / Super Admin. Never invents a tier when designation
 * already maps higher (handled earlier by applySystemRolesFromDesignation).
 * Users with only Viewer (or empty systemRole + Viewer) become User.
 */
export async function migrateViewerRbacToSystemUser(User) {
  const users = await User.find({ isDeleted: false }).populate('roleIds', 'name');
  let updated = 0;
  for (const user of users) {
    const next = planViewerRbacToSystemUser(user);
    if (!next) continue;
    user.systemRole = next;
    await user.save();
    updated += 1;
  }
  if (updated) {
    console.log(`[users] Migrated ${updated} user(s) to System Role User (Viewer/legacy camp RBAC cutover)`);
  }
  return updated;
}

/**
 * Record delete power: platform System Role Super Admin only.
 * Admin / User (and RBAC `*` alone) cannot soft-delete operational records.
 */
export function userCanDeleteRecords(user, _permissions) {
  return userIsSuperAdmin(user);
}

export function assertValidSystemRole(value, { required = false } = {}) {
  const normalized = normalizeSystemRole(value);
  if (!normalized) {
    if (required) {
      return { ok: false, message: 'System role is required' };
    }
    return { ok: true, value: '' };
  }
  if (!SYSTEM_ROLE_SET.has(normalized)) {
    return { ok: false, message: `System role must be one of: ${SYSTEM_ROLES.join(', ')}` };
  }
  return { ok: true, value: normalized };
}
