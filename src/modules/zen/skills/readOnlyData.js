/**
 * The ONLY way Zen skills reach TYLO ONE data. Zen is view/read-only:
 *  - collections are exposed through facades that carry read methods only (no create/save/update/delete)
 *  - loaders are existing read-only functions the app's own screens already use
 *  - access helpers are the same permission / client-scope checks the app's routes apply
 * Skills must import from here, never from models directly (zen.skills.test.js enforces this).
 */
import { PERMISSIONS, RAISE_REQUEST_PERMISSIONS } from '../../../config/constants.js';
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
import * as campIntelligence from '../../campOps/campIntelligence.js';
import { savedCampWeather } from '../../weather/campWeather.service.js';
import { loadCampScheduleMatrix } from '../../dashboards/campSchedule.js';
import { computeClientMasterPoBalanceMap } from '../../finance/poUtilization.service.js';
import {
  applyClientScopeToIdField,
  filterRowsByCampClientScope,
  resolveCampClientScope,
} from '../../campOps/campOps.clientAccess.js';
import { buildCampPipelineFilter, loadCampPipelineBoard } from '../../dashboards/campPipeline.js';
import { AssetRequest, HIRING_PROGRESS_LABELS, typeLabel } from '../../assetRequests/assetRequest.model.js';
import { ALL_TYPE_MANAGE_PERMISSIONS, applyActorListScope } from '../../assetRequests/requestAccess.js';
import { applyArchiveListFilter } from '../../retention/archivePolicy.js';
import { Contact } from '../../contacts/contact.model.js';
import { User } from '../../users/user.model.js';
import { Notification } from '../../notifications/notification.model.js';
import { PREVIEW_SELECT, buildListFilter, passesCategorySafety } from '../../notifications/notificationQuery.js';
import { Agreement } from '../../agreements/agreement.model.js';
import { AGREEMENT_STATUS_META } from '../../agreements/agreements.meta.js';
import { VerificationCampaign, VerificationRecord } from '../../verifications/verification.model.js';
import { computeDeviceCondition } from '../../verifications/verification.condition.js';
import { isVerificationOneEligibleAsset, medicalDeviceProductTypeQuery } from '../../devices/device.constants.js';
import { LogisticsInOutEntry, LogisticsStockItem, LogisticsWarehouse } from '../../logistics/logistics.model.js';
import { IN_OUT_ENTRY_TYPE_ALIASES, isOutwardDispatchInProgress } from '../../logistics/logistics.constants.js';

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
  agreements: readOnly(Agreement),
  inOut: readOnly(LogisticsInOutEntry),
  stock: readOnly(LogisticsStockItem),
  warehouses: readOnly(LogisticsWarehouse),
});

const CAMP_LIST_LIMIT = 5000;
/** A slow read is given up, so Zen can never hold the database. */
const CAMP_READ_MS = 8000;

/** The camp rules themselves (pure): what needs action, how a day is going, how periods compare. */
export const campRules = Object.freeze({ ...campIntelligence, istTodayIso });
const INBOX_LIMIT = 200;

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
  /** Camps in a date range, with the same filter and programme scope as Home > Camp Pipeline. */
  async campsInRange(user, { from, to }, extra = []) {
    const { filter } = await buildCampPipelineFilter({ dateFrom: from, dateTo: to }, user);
    if (extra.length) filter.$and = [...(filter.$and || []), ...extra];
    return CampOpsCamp.find(filter).sort('campDate').limit(CAMP_LIST_LIMIT);
  },
  /** Camps for the rules in campIntelligence.js, one list per read: same scope as Sab Theek, only the fields asked for. */
  async campsForRules(user, reads, extra = []) {
    const scope = await zenAccess.scopeCampFilter(user, { isDeleted: false });
    return Promise.all(reads.map(async ({ days, where = {}, fields }) => {
      const dates = { campDate: { $gte: days.from, $lt: campIntelligence.addDaysIso(days.to, 1) } };
      const rows = await CampOpsCamp.find({ $and: [scope, dates, where, ...extra] })
        .select(fields).sort({ campDate: 1 }).limit(CAMP_LIST_LIMIT).maxTime(CAMP_READ_MS);
      return (rows || []).map((row) => (row?.toObject ? row.toObject() : row));
    }));
  },
  /** Every camp in these days that could need action (see attentionReads). */
  async campsToCheck(user, range, today, extra) {
    return (await zenLoaders.campsForRules(user, campIntelligence.attentionReads(range, today), extra)).flat();
  },
  /** Weather risk from forecasts already saved for Sab Theek; never asks the weather service itself. */
  savedCampWeather,
  /** Request One rows this user may see: own, their reports', and the types they process. */
  async requestsFor(user, permissions, extra = {}) {
    const filter = { isDeleted: false, ...extra };
    applyArchiveListFilter(filter, {});
    await applyActorListScope(filter, user, permissions);
    return AssetRequest.find(filter).sort('-createdAt').limit(5000);
  },
  requestTypeLabel: typeLabel,
  hiringProgressLabels: HIRING_PROGRESS_LABELS,
  /** The user's own unread inbox, in the same three buckets as the Notifications page. */
  async inboxFor(user) {
    const load = async (category) => {
      const rows = await Notification.find(buildListFilter(user._id, { unread: 'true', category }))
        .sort({ createdAt: -1 })
        .limit(INBOX_LIMIT)
        .select(PREVIEW_SELECT);
      return rows.filter((n) => passesCategorySafety(n, category));
    };
    const [approvals, reviews, updates] = await Promise.all(['approvals', 'reviews', 'updates'].map(load));
    return { approvals, reviews, updates };
  },
  /** Document One rows, hiding archived ones as its list does. */
  agreements(extra = {}) {
    return Agreement.find(applyArchiveListFilter({ isDeleted: false, ...extra }, {})).sort('-updatedAt').limit(5000);
  },
  agreementStatusLabel: (status) => AGREEMENT_STATUS_META[status]?.label || String(status || 'Draft'),
  /**
   * Verification One board for a month, read-only. The app's own board creates missing campaign and
   * device records as it loads; this one never does, and treats a missing record as "not verified".
   */
  async verificationBoard(day) {
    const [y, m, d] = day.split('-').map(Number);
    const campaign = await VerificationCampaign.findOne({ periodKey: day.slice(0, 7), isDeleted: false });
    const [candidates, records] = await Promise.all([
      Asset.find({ isDeleted: false, ...medicalDeviceProductTypeQuery() }),
      campaign ? VerificationRecord.find({ campaignId: campaign._id, isDeleted: false }) : [],
    ]);
    const byAsset = new Map();
    for (const r of records) if (!byAsset.has(String(r.assetId))) byAsset.set(String(r.assetId), r);
    const anchor = new Date(y, m - 1, Math.min(d, 28));
    return candidates
      .filter(isVerificationOneEligibleAsset)
      .map((asset) => ({ asset, condition: computeDeviceCondition(asset, byAsset.get(String(asset._id)) || {}, anchor) }));
  },
  /**
   * Names held anywhere Zen can read, only so they can be hidden from the AI (see zen.mask.js).
   * They are never shown to anyone. Only the name fields are read.
   */
  async knownNames() {
    const read = (collection, fields) => collection.find({}).select(fields).lean();
    const [clients, masters, camps, users, contacts, bills, invoices, agreements, assets, inOut] = await Promise.all([
      read(CampOpsClient, 'name'),
      read(CampOpsClientMaster, 'clientName spocName'),
      read(CampOpsCamp, 'clientName hcwName doctorName fieldPersonName city state district'),
      read(User, 'fullName'),
      read(Contact, 'name'),
      read(FinanceInvoice, 'vendorName'),
      read(FinanceCommercialDocument, 'recipientName'),
      read(Agreement, 'partyName'),
      read(Asset, 'custodianName'),
      read(LogisticsInOutEntry, 'vendor recipientName employeeName'),
    ]);
    const pick = (...pairs) => [
      ...new Set(pairs.flatMap(([rows, ...fields]) => rows.flatMap((r) => fields.map((f) => String(r?.[f] || '').trim())))),
    ].filter(Boolean);
    return {
      clients: pick([clients, 'name'], [masters, 'clientName'], [camps, 'clientName'], [invoices, 'recipientName'], [bills, 'vendorName'], [inOut, 'vendor']),
      people: pick(
        [masters, 'spocName'], [camps, 'hcwName', 'doctorName', 'fieldPersonName'], [users, 'fullName'], [contacts, 'name'],
        [agreements, 'partyName'], [assets, 'custodianName'], [inOut, 'recipientName', 'employeeName'],
      ),
      places: pick([camps, 'city', 'state', 'district']),
    };
  },
  movementType: (raw) => IN_OUT_ENTRY_TYPE_ALIASES[String(raw || '').trim()] || String(raw || '').trim(),
  isIssueInProgress: isOutwardDispatchInProgress,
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
  RAISE_REQUEST_PERMISSIONS,
  hasPermission,
  canAccessCampModule,
  /** Mirrors canRead in assetRequest.routes.js; keep the two in step. */
  canReadRequests: (permissions) =>
    [
      PERMISSIONS.ASSET_REQUESTS_READ,
      ...RAISE_REQUEST_PERMISSIONS,
      PERMISSIONS.ASSET_REQUESTS_APPROVE,
      PERMISSIONS.REPAIRS_READ,
      PERMISSIONS.MOVEMENTS_READ,
      ...ALL_TYPE_MANAGE_PERMISSIONS,
    ].some((p) => hasPermission(permissions, p)),
  scopeCampFilter,
  resolveCampClientScope,
  applyClientScopeToIdField,
  filterRowsByCampClientScope,
});
