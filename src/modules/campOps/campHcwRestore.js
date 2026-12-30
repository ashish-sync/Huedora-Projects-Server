/**
 * Gives back the HCWs that camps lost without anyone removing them:
 * - from 23-12-2026, a new date or start time took the HCW off the camp;
 * - cancelling a camp wiped who had been on it.
 *
 * Moved camps get their HCW back only when it is safe to: nobody else was assigned since, the
 * HCW is still in the Contact Directory, has not backed out, and is free at the camp's time now.
 * The rest are listed with the reason, for staff to settle.
 */
import { AuditLog } from '../audit/audit.model.js';
import { resolveCampPayoutPayeeContact } from '../contacts/campPayoutPayee.js';
import { recordHcwAssignment } from './campAccountability.js';
import { trimStr } from './campOps.helpers.js';
import { EXECUTION_STATUS, normalizeExecutionStatus } from './campOps.lifecycle.js';
import { CampOpsCamp } from './campOps.model.js';
import { findHcwAssignmentGapConflict } from './hcwAssignmentGap.js';

const DETAILS = ['hcwContactId', 'hcwCategory', 'hcwName', 'hcwContact'];
const SYSTEM = { id: null, email: 'system' };

const lastEntry = (camp) => (Array.isArray(camp.hcwAssignmentHistory) ? camp.hcwAssignmentHistory : []).at(-1);
const hasHcw = (camp) => Boolean(trimStr(camp?.hcwContactId) || trimStr(camp?.hcwName));

function giveBack(camp, from) {
  for (const key of DETAILS) camp[key] = from[key] || (key === 'hcwContactId' ? null : '');
  camp.assignmentStatus = 'Assigned';
}

/** Why the HCW cannot simply go back, or ''. */
async function whyNot(camp, entry) {
  if (camp.assignmentStatus === 'Hiring Requested') return 'hiring was requested';
  if (camp.hcwBackout?.at && !camp.hcwBackout.settledAt && camp.hcwBackout.at >= (entry.assignedAt || '')) return 'HCW said they cannot attend';
  const id = trimStr(entry.hcwContactId);
  if (!id) return 'HCW is not in the Contact Directory';
  if (!id.startsWith('spe:') && !(await resolveCampPayoutPayeeContact(id)).assignedContact) return 'HCW is not in the Contact Directory';
  const others = await CampOpsCamp.find({ isDeleted: false, hcwContactId: id, status: { $nin: ['cancelled', 'rejected'] } });
  const clash = findHcwAssignmentGapConflict({
    ...camp.toObject(), hcwContactId: id, assignmentDecision: 'assign', assignmentStatus: 'Assigned',
  }, others);
  return clash ? `clashes with camp ${clash.conflictingCamp.campId}` : '';
}

async function restoreMovedCamps({ dryRun, now }) {
  const restored = [];
  const left = [];
  const camps = await CampOpsCamp.find({ isDeleted: false, status: 'approved', hcwAssignmentHistory: { $exists: true } });
  for (const camp of camps) {
    const entry = lastEntry(camp);
    if (entry?.endReason !== 'rescheduled' || hasHcw(camp) || trimStr(camp.inTime)) continue;
    const execution = normalizeExecutionStatus(camp.executionStatus);
    if (execution && execution !== EXECUTION_STATUS.CAMP_SCHEDULED) continue;
    const reason = await whyNot(camp, entry);
    if (reason) {
      left.push({ campId: camp.campId, reason });
      continue;
    }
    restored.push(camp.campId);
    if (dryRun) continue;
    const before = camp.toObject();
    giveBack(camp, entry);
    camp.assignmentDecision = 'assign';
    camp.lifecycleStage = 'execution';
    camp.executionStatus = EXECUTION_STATUS.CAMP_SCHEDULED;
    // A new assignment, so an HCW who was told they are off the camp is told they are on it.
    recordHcwAssignment(camp, { before, actor: SYSTEM, now });
    await camp.save();
  }
  return { restored, left };
}

async function restoreCancelledCamps({ dryRun }) {
  const camps = (await CampOpsCamp.find({ isDeleted: false, status: 'cancelled' })).filter((camp) => !hasHcw(camp));
  const wiped = new Map();
  for (const camp of camps) {
    const entry = lastEntry(camp);
    if (/^cancelled_by_/.test(entry?.endReason || '')) wiped.set(String(camp._id), entry);
  }
  // Before 23-12-2026 only the Activity Log has it.
  const unknown = camps.filter((camp) => !lastEntry(camp)).map((camp) => String(camp._id));
  if (unknown.length) {
    const logs = await AuditLog.find({ action: 'camp_ops.close', entityId: { $in: unknown } });
    for (const log of logs) if (hasHcw(log.before)) wiped.set(String(log.entityId), { ...log.before, fromLog: true });
  }
  const restored = [];
  for (const camp of camps) {
    const from = wiped.get(String(camp._id));
    if (!from) continue;
    restored.push(camp.campId);
    if (dryRun) continue;
    // The log hides part of a phone number, so that comes from the Contact Directory.
    const contact = from.fromLog && trimStr(from.hcwContactId)
      ? (await resolveCampPayoutPayeeContact(from.hcwContactId)).assignedContact : null;
    giveBack(camp, from.fromLog ? { ...from, hcwContact: trimStr(contact?.contact || contact?.mobile) } : from);
    await camp.save();
  }
  return restored;
}

export async function restoreLostHcws({ dryRun = false, now = new Date() } = {}) {
  const moved = await restoreMovedCamps({ dryRun, now });
  const cancelled = await restoreCancelledCamps({ dryRun });
  return {
    dryRun: Boolean(dryRun),
    updated: dryRun ? 0 : moved.restored.length + cancelled.length,
    movedRestored: moved.restored,
    movedLeft: moved.left,
    cancelledRestored: cancelled,
  };
}
