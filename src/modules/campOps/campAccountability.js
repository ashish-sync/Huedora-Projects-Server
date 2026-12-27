/**
 * Who was assigned to a camp, by whom and when, and when each GPS selfie reached the server.
 *
 * Both lists only grow. The live HCW fields are still cleared when a camp is cancelled or
 * refused (so the worker is free for other camps); these lists keep what happened.
 */
import { parseLocalDateInput, parseTimeToMinutes, trimStr } from './campOps.helpers.js';
import { EXECUTION_STATUS, normalizeExecutionStatus } from './campOps.lifecycle.js';
import { clearCampHcwAssignment, HCW_ASSIGNMENT_FIELDS } from './hcwAssignmentGap.js';

const ASSIGNED_STATUSES = ['Assigned', 'Reassigned'];

function assignedHcw(camp) {
  const id = trimStr(camp?.hcwContactId);
  const name = trimStr(camp?.hcwName);
  if (!id && !name) return null;
  const decision = trimStr(camp.assignmentDecision);
  if (decision === 'refuse') return null;
  if (decision !== 'assign' && !ASSIGNED_STATUSES.includes(trimStr(camp.assignmentStatus))) return null;
  return {
    hcwContactId: id || null,
    hcwName: name,
    hcwContact: trimStr(camp.hcwContact),
    hcwCategory: trimStr(camp.hcwCategory),
  };
}

function sameHcw(a, b) {
  if (a.hcwContactId && b.hcwContactId) return String(a.hcwContactId) === String(b.hcwContactId);
  return a.hcwName.toLowerCase() === b.hcwName.toLowerCase() && a.hcwContact === b.hcwContact;
}

function resolveEndReason(camp) {
  const status = trimStr(camp.status);
  if (status === 'cancelled') {
    return trimStr(camp.cancelledBy) === 'brand' ? 'cancelled_by_client' : 'cancelled_by_tylo';
  }
  return status === 'rejected' ? 'refused' : 'removed';
}

/**
 * Bring `hcwAssignmentHistory` in line with the camp's current HCW. Call after changing the
 * camp and before saving it; does nothing when the HCW has not changed. Also notes when the camp was
 * cancelled or refused (`closedAt`), because every way of closing one passes through here.
 *
 * `before` is the camp as it was loaded. A worker assigned before this history existed is
 * added from it with no assigned time or person, because those were never recorded.
 */
export function recordHcwAssignment(camp, { before = null, actor = null, endReason = '', now = new Date() } = {}) {
  const at = now.toISOString();
  const isClosed = (c) => ['cancelled', 'rejected'].includes(trimStr(c?.status));
  if (isClosed(camp) && !isClosed(before)) camp.closedAt = at;
  const history = (Array.isArray(camp.hcwAssignmentHistory) ? camp.hcwAssignmentHistory : []).map((e) => ({ ...e }));
  const by = { id: actor?.id || null, email: actor?.email || '' };
  let open = history.find((entry) => !entry.endedAt);

  const previous = open ? null : assignedHcw(before);
  if (previous) {
    open = { ...previous, assignedAt: null, assignedById: null, assignedByEmail: '', endedAt: null };
    history.push(open);
  }

  const current = assignedHcw(camp);
  if (open && current && sameHcw(open, current)) {
    if (!open.hcwContactId) open.hcwContactId = current.hcwContactId;
  } else {
    if (open) {
      const reason = current ? 'changed' : endReason || resolveEndReason(camp);
      const campClosed = ['cancelled_by_client', 'cancelled_by_tylo', 'refused'].includes(reason);
      Object.assign(open, {
        endedAt: at,
        endedById: by.id,
        endedByEmail: by.email,
        endReason: reason,
        endSubReason: campClosed ? trimStr(camp.closureSubReason) : '',
      });
    }
    if (current) {
      history.push({ ...current, assignedAt: at, assignedById: by.id, assignedByEmail: by.email, endedAt: null });
    }
  }

  if (history.length) camp.hcwAssignmentHistory = history;
  return camp;
}

/** Fields to clear on save after releaseHcwOnReschedule (blanks are otherwise kept). */
export const RESCHEDULE_CLEAR_KEYS = [...HCW_ASSIGNMENT_FIELDS, 'assignmentDecision'];

/**
 * A camp moved to another date or start time gives up its HCW and goes back to Assignment, so
 * the worker is free for any camp. Returns true when it did.
 *
 * Left alone: camps that have started (a date correction is not a reschedule), and a different
 * worker chosen in the same save, who was picked for the new time.
 */
export function releaseHcwOnReschedule(camp, before = {}) {
  const day = (c) => parseLocalDateInput(c.campDate) || trimStr(c.campDate).slice(0, 10);
  const moved = day(camp) !== day(before)
    || parseTimeToMinutes(camp.startTime) !== parseTimeToMinutes(before.startTime);
  if (!moved || trimStr(before.status) !== 'approved') return false;
  const execution = normalizeExecutionStatus(before.executionStatus);
  if ((execution && execution !== EXECUTION_STATUS.CAMP_SCHEDULED) || trimStr(before.inTime)) return false;
  const previous = assignedHcw(before);
  const current = assignedHcw(camp);
  if (!previous || (current && !sameHcw(previous, current))) return false;
  clearCampHcwAssignment(camp);
  camp.assignmentDecision = '';
  camp.lifecycleStage = 'assignment';
  camp.executionStatus = EXECUTION_STATUS.CAMP_SCHEDULED;
  return true;
}

/**
 * Note that a GPS selfie reached the server. `receivedAt` is the server's clock and is never
 * edited, unlike In Time / Out Time; `phoneTime` is what the worker's phone said.
 */
export function recordSelfieReceipt(camp, { docType, source, phoneTime = '', gps = null, actor = null, now = new Date() } = {}) {
  if (docType !== 'gps_selfie' && docType !== 'gps_selfie_out') return camp;
  camp.selfieReceipts = [
    ...(Array.isArray(camp.selfieReceipts) ? camp.selfieReceipts : []),
    {
      type: docType === 'gps_selfie_out' ? 'out' : 'in',
      receivedAt: now.toISOString(),
      /** executor = sent from the worker's own link; staff = uploaded in Camp One. */
      source,
      phoneTime: trimStr(phoneTime),
      withinRadius: gps?.withinRadius ?? null,
      distanceMeters: gps?.distanceMeters ?? null,
      uploadedById: actor?.id || null,
      uploadedByEmail: actor?.email || '',
    },
  ];
  return camp;
}
