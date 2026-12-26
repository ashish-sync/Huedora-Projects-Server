import { AppError } from '../../utils/helpers.js';
import { normalizeEntityId } from '../../utils/entityIds.js';
import { normalizeDesignationKey } from '../users/designationAccess.js';
import { resolveSystemRole } from '../users/systemRole.js';
import {
  requiresTeamDataScope,
  resolveTeamMemberEmails,
} from '../users/userTeamScope.js';
import { CampOpsClientMaster } from './campOps.model.js';
import {
  campMatchesProgramAssignment,
  clientIdsFromProgramAssignments,
  filterCampsByProgramAssignments,
  filterMastersByProgramAssignments,
  masterMatchesProgramScope,
} from './clientMaster.programScope.js';

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeClientId(value) {
  return normalizeEntityId(value) || String(value || '').trim().toLowerCase();
}

const CAMP_COORDINATOR_DESIGNATION_KEY = 'healthcare camp coordinator';
const CAMP_COORDINATOR_ROLE_NAME = 'camp coordinator';

/**
 * Assigned-Users camp/program scoping applies to Healthcare Camp Coordinators
 * (legacy designation/role path) and to System role "User".
 * Admin / Super Admin remain organisation-wide.
 */
export function isHealthcareCampCoordinator(user = {}) {
  if (normalizeDesignationKey(user.designation) === CAMP_COORDINATOR_DESIGNATION_KEY) {
    return true;
  }
  const roles = Array.isArray(user.roleIds) ? user.roleIds : [];
  return roles.some((role) => {
    const name = String(role?.name || role || '')
      .trim()
      .toLowerCase();
    return name === CAMP_COORDINATOR_ROLE_NAME;
  });
}

/** True when camp visibility must be limited to Client Master assigned programmes. */
export function requiresCampProgramScope(user = {}) {
  if (isHealthcareCampCoordinator(user)) return true;
  const systemRole = resolveSystemRole({
    systemRole: user.systemRole,
    designation: user.designation,
  });
  return systemRole === 'User';
}

export function parseAssignedUserEmails(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map(normalizeEmail).filter(Boolean))];
  }
  return [...new Set(String(raw || '')
    .split(/[;,\n]/)
    .map(normalizeEmail)
    .filter(Boolean))];
}

/** Programmes that list any of these emails as an Assigned User. */
export function collectAssignmentsForEmails(masters, allowedEmails) {
  const emailSet = new Set((allowedEmails || []).map(normalizeEmail).filter(Boolean));
  let anyAssignmentsConfigured = false;
  const assignments = [];
  const seen = new Set();

  for (const master of masters) {
    const emails = parseAssignedUserEmails(master.assignedUserEmails);
    if (!emails.length) continue;
    anyAssignmentsConfigured = true;
    if (!master.clientId) continue;
    if (!emails.some((entry) => emailSet.has(entry))) continue;
    const programName = String(master.programName || master.drugTherapyName || '').trim();
    const campName = String(master.campName || '').trim();
    if (!programName || !campName) continue;
    const key = [
      normalizeClientId(master.clientId),
      programName.toLowerCase(),
      campName.toLowerCase(),
    ].join('\0');
    if (seen.has(key)) continue;
    seen.add(key);
    assignments.push({
      clientId: normalizeClientId(master.clientId),
      programName,
      campName,
    });
  }

  return { anyAssignmentsConfigured, assignments };
}

/**
 * Returns null when client-scoped RBAC is not configured or user is unrestricted.
 * Returns [] when the user has no matching assignments.
 * Returns assignment rows `{ clientId, programName, campName }` when listed on masters.
 *
 * Final Camp One visibility (systemRole + designation):
 * - Super Admin → unrestricted (null).
 * - Admin – non–Team Leader → unrestricted (null).
 * - Admin – Team Leader → programmes assigned to self + direct/indirect reports
 *   (Client Master assignedUserEmails). No reports → own email assignments only.
 * - User (and Healthcare Camp Coordinators) → own Client Master assignments only.
 *
 * When no Client Master rows have assignedUserEmails configured, scope is treated
 * as not enabled (null) for all actors — same as legacy behaviour.
 */
export async function resolveCampClientScope(user = {}) {
  const email = normalizeEmail(user.email);
  if (!email) return null;

  const masters = await CampOpsClientMaster.find({ isDeleted: false });

  // Admin (Team Leader): own camps + reporting Users via Client Master assignments.
  // Without reports, allowed emails collapse to self → own Client Master scope.
  if (requiresTeamDataScope(user)) {
    const teamEmails = await resolveTeamMemberEmails(user._id || user.id, { includeSelf: true });
    const allowed = teamEmails.length ? teamEmails : [email];
    const { anyAssignmentsConfigured, assignments } = collectAssignmentsForEmails(masters, allowed);
    if (!anyAssignmentsConfigured) return null;
    return assignments;
  }

  // User / Camp Coordinator: assigned Client Master scope only.
  // Admin (non–Team Leader) / Super Admin: requiresCampProgramScope is false → null.
  if (!requiresCampProgramScope(user)) return null;

  const { anyAssignmentsConfigured, assignments } = collectAssignmentsForEmails(masters, [email]);
  if (!anyAssignmentsConfigured) return null;
  return assignments;
}

function scopeIdField(filter, scopedAssignments, field) {
  if (scopedAssignments === null || scopedAssignments === undefined) return filter;
  if (!Array.isArray(scopedAssignments) || scopedAssignments.length === 0) {
    return { ...filter, [field]: '__none__' };
  }
  const ids = clientIdsFromProgramAssignments(scopedAssignments);
  const current = filter[field];
  if (current && typeof current === 'object' && Array.isArray(current.$in)) {
    const allowed = current.$in.map(normalizeClientId).filter((id) => ids.includes(id));
    return { ...filter, [field]: allowed.length ? { $in: allowed } : '__none__' };
  }
  if (current != null && current !== '') {
    const normalized = normalizeClientId(current);
    if (!ids.includes(normalized)) {
      return { ...filter, [field]: '__none__' };
    }
    return filter;
  }
  return { ...filter, [field]: ids.length === 1 ? ids[0] : { $in: ids } };
}

/** Restrict camp queries to assigned clientIds (program filter applied after fetch). */
export function applyClientScopeToFilter(filter, scopedAssignments) {
  return scopeIdField(filter, scopedAssignments, 'clientId');
}

/** Restrict Client Master queries by assigned clientIds (program filter applied after fetch). */
export function applyClientScopeToIdField(filter, scopedAssignments, field = '_id') {
  return scopeIdField(filter, scopedAssignments, field);
}

export function filterRowsByCampClientScope(rows, scopedAssignments, { camp = false, master = false } = {}) {
  if (scopedAssignments === null || scopedAssignments === undefined) return rows;
  if (!Array.isArray(scopedAssignments) || scopedAssignments.length === 0) return [];
  if (camp) return filterCampsByProgramAssignments(rows, scopedAssignments);
  if (master) return filterMastersByProgramAssignments(rows, scopedAssignments);
  return rows;
}

export async function assertCampClientAccess(user, camp) {
  const scoped = await resolveCampClientScope(user);
  if (!scoped) return;
  if (!Array.isArray(scoped) || !scoped.length) {
    throw new AppError('You do not have access to this camp', 403, 'FORBIDDEN');
  }
  if (!scoped.some((assignment) => campMatchesProgramAssignment(camp, assignment))) {
    throw new AppError('You do not have access to this camp', 403, 'FORBIDDEN');
  }
}

export async function assertClientIdAccess(user, clientId) {
  const scoped = await resolveCampClientScope(user);
  if (!scoped) return;
  if (!Array.isArray(scoped) || !scoped.length) {
    throw new AppError('You do not have access to this client', 403, 'FORBIDDEN');
  }
  const normalized = normalizeClientId(clientId);
  if (!scoped.some((assignment) => normalizeClientId(assignment.clientId) === normalized)) {
    throw new AppError('You do not have access to this client', 403, 'FORBIDDEN');
  }
}

export async function assertClientMasterAccess(user, master = {}) {
  const scoped = await resolveCampClientScope(user);
  if (!scoped) return;
  if (!isClientMasterInScope(scoped, master)) {
    throw new AppError('You do not have access to this program', 403, 'FORBIDDEN');
  }
}

export function isClientIdInScope(scopedAssignments, clientId) {
  if (scopedAssignments === null || scopedAssignments === undefined) return true;
  if (!Array.isArray(scopedAssignments) || !scopedAssignments.length) return false;
  if (!clientId) return false;
  const normalized = normalizeClientId(clientId);
  return scopedAssignments.some(
    (assignment) => normalizeClientId(assignment.clientId) === normalized,
  );
}

export function isClientMasterInScope(scopedAssignments, master = {}) {
  if (scopedAssignments === null || scopedAssignments === undefined) return true;
  if (!Array.isArray(scopedAssignments) || !scopedAssignments.length) return false;
  return scopedAssignments.some((assignment) => masterMatchesProgramScope(master, assignment));
}
