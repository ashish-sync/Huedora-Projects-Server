/**
 * The ONLY way Zen skills reach TYLO ONE data. Zen is view/read-only:
 *  - collections are exposed through facades that carry read methods only (no create/save/update/delete)
 *  - loaders are existing read-only functions the app's own screens already use
 *  - access helpers are the same permission / client-scope checks the app's routes apply
 * Skills must import from here, never from models directly (zen.skills.test.js enforces this).
 */
import { PERMISSIONS } from '../../../config/constants.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from '../../campOps/campOps.model.js';
import { FinanceCommercialDocument, FinanceInvoice } from '../../finance/finance.model.js';
import { normalizeVendorBillStatus } from '../../finance/vendorBill.constants.js';
import {
  campSnapshotPricing,
  computeLifecycleDerived,
  normalizeFinancePaymentStatus,
  normalizePaymentSubmitStatus,
} from '../../campOps/campOps.lifecycle.js';
import { Asset } from '../../assets/asset.model.js';
import { canAccessCampModule } from '../../campOps/campOps.auth.js';
import { applyAssignedUserAssignmentsToFilter } from '../../campOps/clientMaster.programScope.js';
import { resolveOperationsBoardStage, resolveOperationsBoardStatus } from '../../campOps/campOps.operationsBoard.js';
import { buildMonitoringPayload, MONITORING_EXCEPTION_LABEL } from '../../campOps/campOps.monitoring.js';
import { istTodayIso } from '../../campOps/istTime.js';
import { loadCampScheduleMatrix } from '../../dashboards/campSchedule.js';
import { computeClientMasterPoBalanceMap } from '../../finance/poUtilization.service.js';
import {
  applyClientScopeToIdField,
  filterRowsByCampClientScope,
  resolveCampClientScope,
} from '../../campOps/campOps.clientAccess.js';
import { loadCampPipelineBoard } from '../../dashboards/campPipeline.js';

const READ_METHODS = ['find', 'findOne', 'countDocuments', 'aggregate', 'distinct', 'exists'];

/** A frozen object exposing only the read methods of a collection. */
export function readOnly(collection) {
  const facade = {};
  for (const method of READ_METHODS) {
    if (typeof collection?.[method] === 'function') {
      facade[method] = (...args) => collection[method](...args);
    }
  }
  return Object.freeze(facade);
}

export const zenData = Object.freeze({
  clients: readOnly(CampOpsClient),
  clientMasters: readOnly(CampOpsClientMaster),
  assets: readOnly(Asset),
  camps: readOnly(CampOpsCamp),
  vendorBills: readOnly(FinanceInvoice),
  commercialDocs: readOnly(FinanceCommercialDocument),
});

/** Read-only loaders shared with the app's own screens (same numbers the user sees there). */
export const zenLoaders = Object.freeze({
  /** Home > Camp Pipeline stage counts, scoped to the user exactly as the Home page is. */
  campPipelineBoard: (query, user) => loadCampPipelineBoard(query, user),
  /** Home > Camp Schedule (today, tomorrow, day after, rest of month by slot), scoped like Home. */
  campSchedule: (now, user) => loadCampScheduleMatrix(now, user),
  /** Which Camp Pipeline column and status one camp sits in (same rules as Home and Camp One). */
  campStageStatus(camp, now = new Date()) {
    const stage = resolveOperationsBoardStage(camp);
    return { stage, status: resolveOperationsBoardStatus(camp, stage, now) };
  },
  /** Sab Theek register for today, built exactly like GET /camp-ops/monitoring/today. */
  async monitoringToday(user, now = new Date()) {
    const filter = await zenAccess.scopeCampFilter(user, { isDeleted: false, campDate: istTodayIso(now) });
    const camps = await CampOpsCamp.find(filter).limit(2000);
    const raw = (camps || []).map((row) => (row?.toObject ? row.toObject() : row));
    return buildMonitoringPayload(raw, { now });
  },
  monitoringExceptionLabels: MONITORING_EXCEPTION_LABEL,
  /** PO value, billed and balance per Client Master row, as Master One shows them. */
  clientMasterPoBalances: (masters) => computeClientMasterPoBalanceMap(masters),
  /** Camp payout figures exactly as Finance One > Camp Payouts computes them (pure; works on a copy). */
  campPayoutFigures(camp) {
    const row = camp?.toObject ? camp.toObject() : { ...camp };
    const derived = computeLifecycleDerived({ ...row }, { pricing: campSnapshotPricing(row) });
    return {
      totalPayout: Number(derived.totalPayout) || 0,
      balance: Number(derived.balance) || 0,
      paidAmount: Number(row.paidAmount) || 0,
      financePaymentStatus: normalizeFinancePaymentStatus(row.financePaymentStatus) || 'not_paid',
      paymentSubmitStatus: normalizePaymentSubmitStatus(row.paymentSubmitStatus) || 'payment_not_checked',
    };
  },
  normalizeVendorBillStatus,
});

/** Camp filter limited to the programmes this user may see (same as Camp One / Sab Theek). */
async function scopeCampFilter(user, filter) {
  const scoped = await resolveCampClientScope(user);
  return scoped ? applyAssignedUserAssignmentsToFilter(filter, scoped) : filter;
}

export function hasPermission(permissions, permission) {
  return Boolean(permissions?.has?.(PERMISSIONS.ALL) || permissions?.has?.(permission));
}

export const zenAccess = Object.freeze({
  PERMISSIONS,
  hasPermission,
  canAccessCampModule,
  scopeCampFilter,
  resolveCampClientScope,
  applyClientScopeToIdField,
  filterRowsByCampClientScope,
});
