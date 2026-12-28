import { AppError } from '../../utils/helpers.js';
import { notifyEvent } from '../notifications/notifyEvent.js';
import { userIsSuperAdmin } from './systemRole.js';
import { User } from './user.model.js';

function managerIdOf(user = {}) {
  const raw = user.reportingManagerId;
  if (!raw) return null;
  return String(raw?._id || raw);
}

function asId(value) {
  if (value == null || value === '') return null;
  return String(value?._id || value).trim() || null;
}

export async function assertReportingManager({ userId, reportingManagerId }) {
  const nextId =
    reportingManagerId == null || reportingManagerId === ''
      ? null
      : String(reportingManagerId).trim();

  if (!nextId) return null;

  if (userId && nextId === String(userId)) {
    throw new AppError('A user cannot be their own reporting manager', 400, 'VALIDATION_ERROR');
  }

  const manager = await User.findOne({ _id: nextId, isDeleted: false, isActive: true });
  if (!manager) {
    throw new AppError('Reporting manager not found or inactive', 400, 'VALIDATION_ERROR');
  }

  if (userId) {
    let cursor = nextId;
    const seen = new Set([String(userId)]);
    for (let depth = 0; depth < 64; depth += 1) {
      if (seen.has(cursor)) {
        throw new AppError('Reporting manager would create a circular chain', 400, 'VALIDATION_ERROR');
      }
      seen.add(cursor);
      const row = await User.findOne({ _id: cursor, isDeleted: false });
      if (!row) break;
      const parentId = managerIdOf(row);
      if (!parentId) break;
      cursor = parentId;
    }
  }

  return nextId;
}

/** The closest active manager above this person, skipping any who left earlier. */
async function nextActiveManager(user) {
  const seen = new Set([String(user._id)]);
  let id = managerIdOf(user);
  while (id && !seen.has(id)) {
    seen.add(id);
    const manager = await User.findOne({ _id: id });
    if (!manager) return null;
    if (!manager.isDeleted && manager.isActive !== false) return manager;
    id = managerIdOf(manager);
  }
  return null;
}

/**
 * When someone leaves, their direct reports move to the manager above, so nobody higher up loses sight
 * of that team. Without one they are left with no manager. Super Admins are told either way.
 */
export async function moveReportsUp(leaver) {
  const next = await nextActiveManager(leaver);
  const reports = await User.find({ isDeleted: false, reportingManagerId: String(leaver._id) });
  const moved = [];
  for (const report of reports) {
    const manager = next && String(next._id) !== String(report._id) ? next : null;
    report.reportingManagerId = manager ? String(manager._id) : null;
    // Without clearKeys a null is ignored on save and the old manager would stay.
    await report.save({ clearKeys: manager ? [] : ['reportingManagerId'] });
    if (report.isActive !== false) moved.push(report);
  }
  if (moved.length) await tellSuperAdmins(leaver, next, moved);
  return { manager: next, moved };
}

async function tellSuperAdmins(leaver, manager, moved) {
  const users = await User.find({ isDeleted: false, isActive: true }).populate('roleIds');
  const nameOf = (user) => user.fullName || user.email;
  const names = moved.slice(0, 5).map(nameOf).join(', ') + (moved.length > 5 ? ` and ${moved.length - 5} more` : '');
  const one = moved.length === 1;
  await notifyEvent({
    type: 'TEAM_MANAGER_LEFT',
    title: manager
      ? `${nameOf(leaver)} is no longer active: ${one ? '1 person moved' : `${moved.length} people moved`} to ${nameOf(manager)}`
      : `${nameOf(leaver)} is no longer active: ${one ? '1 person has' : `${moved.length} people have`} no reporting manager`,
    body: manager
      ? `${names} now ${one ? 'reports' : 'report'} to ${nameOf(manager)}. Change it in Access Control if needed.`
      : `${names}: choose a reporting manager in Access Control. Until then only Super Admins see their camps and chats.`,
    entityType: 'access_check',
    entityId: String(leaver._id),
    recipients: users.filter((user) => userIsSuperAdmin(user)).map((user) => user._id),
    includeWatchers: false,
  });
}

/** True when at least one active person reports directly to this user. */
export async function hasDirectReports(userId) {
  const id = asId(userId);
  if (!id) return false;
  return Boolean(await User.findOne({ isDeleted: false, isActive: true, reportingManagerId: id }));
}

/** Active users who report directly to this manager. */
export async function listDirectReportIds(managerId) {
  const id = asId(managerId);
  if (!id) return [];
  const rows = await User.find({
    isDeleted: false,
    isActive: true,
    reportingManagerId: id,
  });
  return rows.map((row) => String(row._id));
}

/**
 * Walk reportingManagerId upward from a user (excludes self).
 * @returns {Promise<string[]>} manager ids, closest first
 */
export async function resolveManagerChainIds(userId, { maxDepth = 16 } = {}) {
  const start = asId(userId);
  if (!start) return [];
  const chain = [];
  const seen = new Set([start]);
  let cursor = start;
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const row = await User.findOne({ _id: cursor, isDeleted: false });
    if (!row) break;
    const parentId = managerIdOf(row);
    if (!parentId || seen.has(parentId)) break;
    const manager = await User.findOne({ _id: parentId, isDeleted: false, isActive: true });
    if (!manager) break;
    chain.push(parentId);
    seen.add(parentId);
    cursor = parentId;
  }
  return chain;
}

/**
 * All active users under a manager (direct + nested reports).
 */
export async function listSubtreeUserIds(managerId, { maxDepth = 64 } = {}) {
  const root = asId(managerId);
  if (!root) return [];
  const out = [];
  const seen = new Set([root]);
  let frontier = [root];
  for (let depth = 0; depth < maxDepth && frontier.length; depth += 1) {
    const nextFrontier = [];
    for (const parentId of frontier) {
      const kids = await listDirectReportIds(parentId);
      for (const kid of kids) {
        if (seen.has(kid)) continue;
        seen.add(kid);
        out.push(kid);
        nextFrontier.push(kid);
      }
    }
    frontier = nextFrontier;
  }
  return out;
}

/** True when managerId is in subject's reporting chain (direct or higher). */
export async function isInManagerChain(managerId, subjectUserId) {
  const mid = asId(managerId);
  const sid = asId(subjectUserId);
  if (!mid || !sid || mid === sid) return false;
  const chain = await resolveManagerChainIds(sid);
  return chain.includes(mid);
}

export function buildHierarchyTree(people = []) {
  const nodes = people.map((person) => ({
    id: String(person.id || person._id),
    fullName: person.fullName || '',
    email: person.email || '',
    designation: person.designation || '',
    reportingManagerId: person.reportingManagerId
      ? String(person.reportingManagerId)
      : person.reportingManager?.id
        ? String(person.reportingManager.id)
        : null,
    isActive: person.isActive !== false,
    directReports: [],
  }));

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const roots = [];

  for (const node of nodes) {
    const parent = node.reportingManagerId ? byId.get(node.reportingManagerId) : null;
    if (parent && parent.id !== node.id) {
      parent.directReports.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortBranch = (branch) => {
    branch.sort((a, b) => (a.fullName || a.email).localeCompare(b.fullName || b.email));
    branch.forEach((child) => sortBranch(child.directReports));
  };
  sortBranch(roots);

  return roots;
}
