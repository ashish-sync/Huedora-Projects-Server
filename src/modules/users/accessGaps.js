/**
 * Missing links that leave camps and WhatsApp chats visible only to Super Admins, for the Missing links
 * tab in Access Control:
 * - people with no active reporting manager,
 * - Admins with no program of their own or in their team,
 * - programs with no active assigned user.
 */
import { collectAssignmentsForEmails, parseAssignedUserEmails } from '../campOps/campOps.clientAccess.js';
import { CampOpsClientMaster } from '../campOps/campOps.model.js';
import { masterDivisionLabel, masterMethodLabel } from '../campOps/clientMaster.programScope.js';
import { resolveSystemRole, userIsSuperAdmin } from './systemRole.js';
import { User } from './user.model.js';

const idOf = (value) => String(value?._id || value || '');
const emailOf = (user) => String(user.email || '').trim().toLowerCase();
const nameOf = (user) => user.fullName || user.email || '';
const byName = (a, b) => a.name.localeCompare(b.name);

/** Everyone active below this person, at any level. The same people user.hierarchy.js finds, without a read per person. */
function teamOf(id, reportsOf) {
  const seen = new Set([id]);
  for (const current of seen) for (const report of reportsOf.get(current) || []) seen.add(idOf(report));
  seen.delete(id);
  return seen;
}

export async function findAccessGaps() {
  const [users, masters] = await Promise.all([
    User.find({}).populate('roleIds'),
    CampOpsClientMaster.find({ isDeleted: false }),
  ]);
  const everyone = new Map(users.map((user) => [idOf(user), user]));
  const active = users.filter((user) => !user.isDeleted && user.isActive !== false);
  const activeById = new Map(active.map((user) => [idOf(user), user]));
  const activeEmails = new Set(active.map(emailOf));
  const reportsOf = new Map();
  for (const user of active) {
    const manager = idOf(user.reportingManagerId);
    if (manager) reportsOf.set(manager, [...(reportsOf.get(manager) || []), user]);
  }
  const person = (user, reason) => ({ id: idOf(user), name: nameOf(user), designation: user.designation || '', reason });

  const noManager = active
    .filter((user) => !userIsSuperAdmin(user) && !activeById.has(idOf(user.reportingManagerId)))
    .map((user) => {
      const former = everyone.get(idOf(user.reportingManagerId));
      return person(user, former ? `Reports to ${nameOf(former)}, who is no longer active` : 'No reporting manager');
    })
    .sort(byName);

  const programsOf = (emails) => collectAssignmentsForEmails(masters, emails);
  // Until any program has an assigned user, nobody is limited yet.
  const limited = programsOf([]).anyAssignmentsConfigured;
  const adminsSeeingNothing = active
    .filter((user) => limited && resolveSystemRole(user) === 'Admin')
    .map((user) => ({ user, team: [...teamOf(idOf(user), reportsOf)].map((id) => activeById.get(id)) }))
    .filter(({ user, team }) => !programsOf([user, ...team].map(emailOf)).assignments.length)
    .map(({ user, team }) => person(user, team.length ? 'No programs assigned to them or their team' : 'No team and no assigned programs'))
    .sort(byName);

  const programs = masters
    .filter((master) => master.isActive !== false)
    .map((master) => ({ master, emails: parseAssignedUserEmails(master.assignedUserEmails) }))
    .filter(({ emails }) => !emails.some((email) => activeEmails.has(email)))
    .map(({ master, emails }) => ({
      id: idOf(master),
      name: [master.clientName, masterDivisionLabel(master), masterMethodLabel(master)].filter(Boolean).join(', '),
      reason: emails.length ? `Assigned only to ${emails.join(', ')}, not an active user` : 'Nobody assigned',
    }))
    .sort(byName);

  return { noManager, adminsSeeingNothing, programs, total: noManager.length + adminsSeeingNothing.length + programs.length };
}
