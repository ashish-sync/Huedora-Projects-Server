/**
 * Overtime that stayed on a camp's earlier times: until 30-12-2026, changing the In or Out Time
 * kept the old amount, as if it had been typed by hand. The Activity Log shows which it was:
 * an amount that is exactly the charge for times the camp had before was never typed.
 * Camps whose payment is confirmed or paid are listed, not changed.
 */
import { queryCollection } from '../../store/persistence.js';
import { idVariants } from '../masters/masterRename.js';
import {
  chargedForHours, isPaymentSettled, overtimeAfterTimeChange, resolveClientMasterPricingForCamp,
} from './campOps.clientMasterPricing.js';
import { computeDurationHours } from './campOps.helpers.js';
import { computeLifecycleDerived } from './campOps.lifecycle.js';
import { CampOpsCamp } from './campOps.model.js';

const hoursOf = (snapshot) => [
  snapshot?.totalHours,
  snapshot?.inTime && snapshot?.outTime ? computeDurationHours(snapshot.inTime, snapshot.outTime) : null,
].map(Number).filter((hours) => hours > 0);

async function earlierHours(camp) {
  const { data: logs } = await queryCollection('audit_logs', {
    count: false,
    filter: { entityId: { $in: idVariants(camp._id) } },
    projection: { _id: 1, before: 1, after: 1 },
  });
  return logs.flatMap((log) => [...hoursOf(log.before), ...hoursOf(log.after)]);
}

export async function correctStuckOvertime({ dryRun = false } = {}) {
  const camps = await CampOpsCamp.find({ isDeleted: false });
  const pricingCache = new Map();
  const corrected = [];
  const left = [];
  for (const camp of camps) {
    const before = Number(camp.overtimeRevenue);
    if (!(before > 0)) continue;
    const key = [camp.clientId, camp.campaignType, camp.campaignName, camp.clientName].join('|');
    if (!pricingCache.has(key)) pricingCache.set(key, await resolveClientMasterPricingForCamp(camp.clientId, camp));
    const pricing = pricingCache.get(key);
    const { totalHours, formulaOvertimeRevenue: after } = computeLifecycleDerived(camp, { pricing });
    if (!pricing || after === before) continue;
    const stuck = (await earlierHours(camp)).some((hours) => overtimeAfterTimeChange(hours, totalHours, pricing) != null
      && chargedForHours(before, hours, pricing));
    if (!stuck) continue;
    if (isPaymentSettled(camp)) {
      left.push({ campId: camp.campId, before, after });
      continue;
    }
    corrected.push({ campId: camp.campId, before, after });
    if (dryRun) continue;
    camp.overtimeRevenue = after;
    const derived = computeLifecycleDerived(camp, { pricing });
    for (const field of ['totalHours', 'extraHours', 'totalRevenue', 'netContribution']) camp[field] = derived[field];
    await camp.save();
  }
  return { dryRun: Boolean(dryRun), scanned: camps.length, updated: dryRun ? 0 : corrected.length, corrected, left };
}
