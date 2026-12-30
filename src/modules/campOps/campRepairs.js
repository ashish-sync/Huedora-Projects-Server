/**
 * What the one-time repairs did, camp by camp, for admins to check:
 * - lost HCWs put back (campHcwRestore.js), and the camps left with the reason;
 * - overtime corrected (correctRoundedOvertime), and the camps left because their payment was
 *   already confirmed or paid;
 * - overtime left on earlier times (campStuckOvertime.js).
 *
 * The repairs keep their outcome on their own record. The camp's details are read as they are
 * now, so a camp that staff have settled since shows its HCW.
 */
import { loadCollection } from '../../store/persistence.js';
import { filterRowsByCampClientScope, resolveCampClientScope } from './campOps.clientAccess.js';
import { isPaymentSettled, resolveClientMasterPricingForCamp } from './campOps.clientMasterPricing.js';
import { computeLifecycleDerived } from './campOps.lifecycle.js';
import { CampOpsCamp } from './campOps.model.js';

export const REPAIR_JOBS = { hcw: 'restore_lost_hcws:v1', overtime: 'correct_rounded_overtime:v1', times: 'correct_stuck_overtime:v1' };

/** Settled camps still carrying the old amount, with what it would have been. */
async function settledOvertime(camps) {
  const pricing = new Map();
  const left = [];
  for (const camp of camps) {
    if (!(Number(camp.overtimeRevenue) > 0) || !isPaymentSettled(camp)) continue;
    const key = [camp.clientId, camp.campaignType, camp.campaignName, camp.clientName].join('|');
    if (!pricing.has(key)) pricing.set(key, await resolveClientMasterPricingForCamp(camp.clientId, camp));
    const { overtimeRevenue: after } = computeLifecycleDerived(
      { ...camp, paymentSubmitStatus: '', financePaymentStatus: '' },
      { pricing: pricing.get(key) },
    );
    const before = Number(camp.overtimeRevenue);
    if (after !== before) left.push({ campId: camp.campId, before, after });
  }
  return left;
}

/** @returns {Promise<{ jobs: Record<string, { status, at }>, rows: object[] }>} */
export async function listCampRepairs(user) {
  const [records, scope, docs] = await Promise.all([
    loadCollection('system_boot_locks'),
    resolveCampClientScope(user),
    CampOpsCamp.find({ isDeleted: false }),
  ]);
  const camps = filterRowsByCampClientScope(docs.map((doc) => doc.toObject()), scope, { camp: true });
  const byCampId = new Map(camps.map((camp) => [camp.campId, camp]));
  const job = (id) => records.find((row) => String(row._id) === id) || {};
  const hcw = job(REPAIR_JOBS.hcw);
  const overtime = job(REPAIR_JOBS.overtime);
  const times = job(REPAIR_JOBS.times);

  const found = [
    ...(hcw.movedLeft || []).map(({ campId, reason }) => ({ campId, repair: 'hcw', result: 'left', cause: 'moved', reason })),
    ...(hcw.movedRestored || []).map((campId) => ({ campId, repair: 'hcw', result: 'repaired', cause: 'moved' })),
    ...(hcw.cancelledRestored || []).map((campId) => ({ campId, repair: 'hcw', result: 'repaired', cause: 'cancelled' })),
    ...(overtime.status === 'completed' ? await settledOvertime(camps) : [])
      .map((row) => ({ ...row, repair: 'overtime', result: 'left', reason: 'payment was already confirmed or paid' })),
    ...(times.left || []).map((row) => ({ ...row, repair: 'times', result: 'left', reason: 'payment was already confirmed or paid' })),
    ...(times.corrected || []).map((row) => ({ ...row, repair: 'times', result: 'repaired' })),
    ...(overtime.corrected || []).map((row) => ({ ...row, repair: 'overtime', result: 'repaired' })),
  ];
  const rows = found.flatMap((row) => {
    const camp = byCampId.get(row.campId);
    if (!camp) return []; // deleted since, or not this person's camp
    return [{
      ...row,
      key: `${row.repair}:${row.campId}`,
      id: String(camp._id),
      clientName: camp.clientName || '',
      division: camp.campaignType || '',
      campDate: camp.campDate || '',
      startTime: camp.startTime || '',
      hcwName: camp.hcwName || '',
      status: camp.status || '',
    }];
  });
  const summary = (record) => ({ status: record.status || 'not_run', at: record.completedAt || record.updatedAt || null });
  return { jobs: { hcw: summary(hcw), overtime: summary(overtime), times: summary(times) }, rows };
}
