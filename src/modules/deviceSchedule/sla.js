import { DEVICE_SCHEDULE_DEFAULTS } from './deviceSchedule.config.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { DeviceReservation } from './deviceSchedule.model.js';
import { releaseCampDeviceAllocations, computeDeviceAllocationStatus } from './reservationLedger.js';
import { writeAudit } from '../../utils/audit.js';

/**
 * Release device reservations for Draft / Pending Review camps past SLA (U1/U2).
 * Timer starts at first confirmed reservation (slaAnchorAt); camp edits do not reset.
 * Never auto-touches approved (or later) camps.
 */
export async function sweepPendingCampReservationSla({
  now = new Date(),
  slaHours = DEVICE_SCHEDULE_DEFAULTS.pendingCampReservationSlaHours,
  actor = null,
} = {}) {
  const hours = Number(slaHours);
  const windowMs = (Number.isFinite(hours) && hours > 0 ? hours : 72) * 60 * 60 * 1000;
  const cutoffMs = now.getTime() - windowMs;

  const pendingCamps = await CampOpsCamp.find({
    isDeleted: false,
    status: { $in: ['pending_review', 'draft'] },
  });

  let releasedCamps = 0;
  for (const camp of pendingCamps || []) {
    const reservations = await DeviceReservation.find({
      campId: camp._id,
      status: 'confirmed',
      isDeleted: false,
    });
    if (!reservations?.length) continue;

    const anchor = reservations
      .map((r) => Date.parse(r.slaAnchorAt || r.createdAt || ''))
      .filter((t) => Number.isFinite(t))
      .sort((a, b) => a - b)[0];
    if (!anchor || anchor > cutoffMs) continue;

    const campPlain = typeof camp.toObject === 'function' ? camp.toObject() : { ...camp };
    const status = computeDeviceAllocationStatus(campPlain, []);
    campPlain.deviceAllocationStatus = status === 'not_required' || status === 'blocked_config'
      ? status
      : 'pending';
    campPlain.updatedAt = now.toISOString();

    await releaseCampDeviceAllocations({
      campId: camp._id,
      reason: 'pending_camp_sla_expired',
      terminalStatus: 'released',
      campPatch: campPlain,
      actor,
    });
    releasedCamps += 1;

    await writeAudit({
      actorId: actor?._id || null,
      actorEmail: actor?.email || 'system',
      action: 'DEVICE_SCHEDULE.SLA_RELEASE',
      entityType: 'CampOpsCamp',
      entityId: camp._id,
      after: { slaHours: hours, releasedAt: now.toISOString() },
    });
  }

  return { releasedCamps };
}
