import { assignPreservingExisting, assertNotStale, resolveClearKeys } from '../../store/dataIntegrity.js';
import { assertEntityNotStale } from '../../utils/mutationGuards.js';
import { Router } from 'express';
import { authenticate, requirePermission, requireDeleteAccess } from '../../middleware/auth.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { importAppError } from '../../utils/importErrors.js';
import { PERMISSIONS, RAISE_REQUEST_PERMISSIONS } from '../../config/constants.js';
import {
  canAccessCampModule,
  canEditCampRecord,
  canPerformCampAction,
  canRecoverCamps,
  canRejectCamps,
  canSaveFinancialChanges,
  isCampAdmin as isCampAdminUser,
  isCampAdminWithAccess,
  requireCampAdmin,
  requireCampApprove,
  requireCampBulk,
  requireCampConfirmPayment,
  requireCampHold,
  requireCampRead,
  requireCampRecover,
  requireCampRequest,
  requireCampSubmitToFinance,
  requireCampUnhold,
} from './campOps.auth.js';
import { writeAudit } from '../../utils/audit.js';
import {
  findActiveAccessForMaster,
  mintClientOnePreviewSession,
  mintOrRotateClientOneAccess,
  publicAccessSummary,
  revokeClientOneAccess,
  updateClientOneAccessFeatures,
} from '../clientOne/clientOne.service.js';
import { schedulesForProgramme } from '../clientMis/clientMis.service.js';
import { assertValidEmail, assertValidPhone } from '../../utils/identityNormalize.js';
import { idsEqual } from '../../utils/entityIds.js';
import { sendExcel, sendCsv } from '../../utils/excelExport.js';
import { formatDate } from '../../utils/dateFormat.js';
import { cellValue, excelUpload, parseSheetRows, assertSpreadsheetUpload, discardUploadBuffer, sampleCsvFilename } from '../../utils/masterExcel.js';
import { importRateLimiter } from '../../middleware/importRateLimit.js';
import { executeUploadedImport } from '../imports/streaming/runStreamingImport.js';
import { User } from '../users/user.model.js';
import {
  CAMP_OPS_STATUSES,
  CAMP_OPS_SOURCES,
  CAMP_OPS_CANCEL_SOURCES,
  CAMP_OPS_DURATION_OPTIONS,
  CAMP_NAME_OPTIONS,
  CAMP_IMPORT_FIELDS,
  STANDARD_IMPORT_MAPPING,
  CAMP_OPS_ROLE_CATALOG,
  normalizeCampName,
} from './campOps.constants.js';
import {
  CLIENT_MASTER_HEADERS,
  CLIENT_MASTER_SAMPLE_ROW,
  clientMasterToExcelRow,
  normalizeClientMasterDuration,
  parseClientMasterImportRow,
} from './clientMaster.excel.js';
import {
  normalizeMasterBillingGstin,
  buildClientMasterBusinessKeyFilter,
  seedMasterBillingFromCompany,
  mirrorClientBillingOntoMaster,
  promoteMasterFixedFieldsToClient,
  resolvePortalBrandImage,
  buildLegacyEmptyGstinMatchFilter,
  hasExplicitMasterBilling,
  applyMasterBillingFields,
  trimMasterBillingAddress,
} from './clientMaster.businessKey.js';
import {
  isMeaningfulPurchaseOrder,
  resolveCampTermsFilesForPersist,
  resolvePurchaseOrdersForPersist,
} from './clientMaster.campTermsPersist.js';
import { normalizeHealthcareWorkers } from './healthcareWorkers.js';
import {
  CampOpsCamp,
  CampOpsClient,
  CampOpsClientMaster,
  CampOpsCampaign,
  CampOpsImportTemplate,
  CampOpsExportTemplate,
  CampOpsExecutionInvite,
} from './campOps.model.js';
import { LogisticsProduct, LogisticsUom } from '../logistics/logistics.model.js';
import { FormMaster } from '../forms/form.model.js';
import { Contact } from '../contacts/contact.model.js';
import { getHcwFinanceBlockers } from '../contacts/hcwFinanceReadiness.js';
import { campAmountForAssignedHcw, resolveCampPayoutPayeeContact } from '../contacts/campPayoutPayee.js';
import { formatTextValue, getDoctorNameFormatError } from '../../utils/textFormat.js';
import { resolveCampFinanceExpenseMaster } from './campFinanceExpense.js';
import {
  trimStr,
  formatCampTextPayload,
  escapeRegex,
  resolveCampSchedule,
  parseLocalDateInput,
  withCampSchedule,
  isCampOverdue,
  buildCampFilter,
  generateCampId,
  captureSubmissionTracking,
  preserveOrCaptureSubmissionTracking,
  buildClientCode,
  groupCount,
  mapImportRows,
  validateMappedImportRows,
} from './campOps.helpers.js';
import { parseBookingNoticeHours } from './campAdvanceBooking.js';
import {
  restoreCampById,
  createRestoreBatch,
  rollbackRestoreBatch,
} from './campLifecycle.js';
import {
  buildCampRecoveryInventory,
  buildCampRecoveryPanelInventory,
  recoveryInventoryToCsv,
} from './campRecoveryInventory.js';
import { rehydrateHistoricalCamps } from './campHistoricalRehydrate.js';
import { healCampSelfieRefs } from './healCampSelfie.js';
import { matchesExecutionFilter } from './campStageFilters.js';
import {
  enrichCampList,
  compareCampListOrder,
  cheapRequestReviewStatus,
  cheapIsOverdue,
  cheapEffectiveCamp,
} from './campOps.listDto.js';
import {
  createOperationsBoardState,
  addCampToOperationsBoard,
  finalizeOperationsBoard,
} from './campOps.operationsBoard.js';
import {
  campDashboardStatsPipeline,
  formatCampDashboardStats,
  campOperationsBoardPipeline,
  formatOperationsBoardFromGroups,
} from './campOps.dashboardAggregations.js';
import { resolveContactPersonFields } from './campContactPersons.js';
import {
  extractManualPastePreview,
  processManualPaste,
} from './manualPaste.service.js';
import {
  extractPasteImportPreview,
  extractPasteImportPreviewFromRows,
  parsePasteImportFile,
} from './pasteImport.service.js';
import { matchImportColumns, CAMP_PASTE_TABULAR_FIELD_KEYS } from './import/importColumnMatcher.js';
import {
  enrichMappedImportRowsFromPin,
  normalizeImportSource,
} from './import/importRowEnrichment.js';
import { validateMappedImportRowsWithClientMaster } from './import/importClientMasterValidation.js';
import { findImportDuplicateToSkip } from './import/importSkipDuplicates.js';
import {
  parseCampRequestWithValidation,
  parsedFieldsToCampRow,
  listClientParserConfigs,
} from './campRequestParser.service.js';
import {
  lifecyclePayloadFromBody,
  financePatchFromPaymentActionBody,
  applyCampBusinessLogic,
  withCampLifecycle,
  canEditLifecycleStage,
  canSaveCancelledOtherPayouts,
  applyAssignmentStageOutcome,
  assertExecutionStageSave,
  assertCanMarkCampExecuted,
  isExecutionCancellationForFinance,
  isExecutionReadyForFinance,
  isPaymentConfirmedCamp,
  normalizeLifecycleStage,
  normalizeExecutionStatus,
  promoteDueAssignedCampsToExecution,
  promoteAssignedCampToExecutionIfDue,
  repairCancelledClosureCampsToFinancial,
  resolveCancelledClosureExecutionStatus,
  EXECUTION_DOC_TYPES,
  EXECUTION_STATUS,
  isGpsSelfieDocType,
  isCampExecutedForPayout,
  resolveInTimeSelfieUrl,
  resolveOutTimeSelfieUrl,
  normalizePaymentSubmitStatus,
  PAYMENT_SUBMIT_STATUSES,
} from './campOps.lifecycle.js';
import {
  WORKFLOW_ACTIONS,
  assertWorkflowAction,
  applyAutoPlannedToExecuted,
  applyConfirmTransition,
  applyMarkCompleteTransition,
  applyConfirmPaymentTransition,
  applyHoldTransition,
  applyReleaseHoldTransition,
  getMarkCompleteBlockers,
} from './campOps.workflow.js';
import { buildCampOpsMeta } from './campOps.meta.js';
import {
  normalizeMappedConsumables,
  resolveMappedConsumablesForCamp,
} from './clientMasterConsumables.js';
import {
  parseCampDurationToHours,
  resolveClientMasterPricingForCamp,
} from './campOps.clientMasterPricing.js';
import {
  assertCampSubmittedToFinance,
  buildCampFinanceExportRow,
  campFinanceExportFilename,
  campFinanceExportHeaders,
} from './campFinanceExport.js';
import {
  campFullExportHeaders,
  campFullExportRows,
  campFullExportSampleRow,
  resolveExportColumns,
} from './campFullExport.js';
import { CAMP_EXPORT_SECTIONS } from './campExportFieldSchema.js';
import {
  applyExportProgramScope,
  fetchCampsForExport,
  parseExportColumnKeys,
  parseExportFormat,
  serializeExportTemplate,
} from './campOps.export.js';
import {
  financialSaveChanged,
  financialSaveSnapshot,
  isConfirmedFinancialCamp,
} from './campOps.persistFinancialPayouts.js';
import { enrichCampsAssignedHcwForExport } from './campAssignedHcwExport.js';
import { getRequestStageBlockers, assertRequestStageComplete } from './campOps.requestValidation.js';
import { assertHistoricalCampDatesAllowed, assertRequestDateNotFuture, localTodayIso } from './campDatePolicy.js';
import { istTodayIso } from './istTime.js';
import { attachClientCodesToMonitoringCamps, buildMonitoringPayload } from './campOps.monitoring.js';
import { MONITORING_EXPORT_HEADERS, monitoringExportRow } from './campOps.monitoringExport.js';
import { MAX_CAMP_EXPORT_ROWS, MAX_EXPORT_ROWS } from '../../utils/spreadsheetLimits.js';
import {
  buildCampMonitoringDigest,
  runCampMonitoringDigest,
} from './campOps.monitoringDigest.js';
import { assertHcwAssignmentGap, HCW_ASSIGNMENT_FIELDS } from './hcwAssignmentGap.js';
import {
  createCampEnsuringNoDuplicate,
  assertNoDuplicateOnCampSave,
  attachDuplicateKey,
  campIdentityFingerprint,
  isMongoDuplicateKeyError,
  CampDuplicateError,
  DUPLICATE_CAMP_MESSAGE,
  DUPLICATE_IDENTITY_FIELDS,
  REQUEST_STAGE_PRESERVE_FIELDS,
} from './campDuplicate.js';
import {
  resolveCampClientScope,
  applyClientScopeToIdField,
  assertCampClientAccess,
  assertClientIdAccess,
  assertClientMasterAccess,
  isClientIdInScope,
  isClientMasterInScope,
  filterRowsByCampClientScope,
  parseAssignedUserEmails,
} from './campOps.clientAccess.js';
import {
  enrichRowsWithLiveClientNames,
  normalizeClientId,
} from './clientMaster.liveResolve.js';
import { applyTextSearch } from '../../utils/textSearch.js';
import {
  assertClientNameFree,
  assertProgramMayChangeClient,
  linkedUpdateSummary,
  saveClientWithLinks,
  saveProgramWithLinks,
} from './clientRename.js';
import {
  campMatchesProgramAssignment,
  syncAssignedUserEmailsForProgramScope,
  applyAssignedUserCampFilter,
  applyAssignedUserAssignmentsToFilter,
  buildOpsBoardFilterCatalog,
} from './clientMaster.programScope.js';
import {
  withRequestReview,
  applyRequestReviewTransition,
  persistRequestReviewOverdue,
} from './campOps.requestReview.js';
import {
  applyCampClosure,
  canCloseCampStatus,
  canCloseCampRecord,
  clearCampHcwAssignment,
  resolveClosureSelection,
  normalizeClosureType,
} from './campOps.closure.js';
import {
  recordHcwAssignment,
  recordSelfieReceipt,
} from './campAccountability.js';
import { isBackoutOpen, settleBackout } from './campHcwBackout.js';
import { evaluateRating, feedbackExport, feedbackForCamp, feedbackResults, lowRatingsForDoctors } from './campFeedback.js';
import { isMessagedCamp } from './campOnePilot.js';
import { isFeedbackCheckOpen, saveFeedbackCheck, unclearReason } from './campFeedbackMessages.js';
import { env } from '../../config/env.js';
import { campDateFacts, isCampDateUnconfirmed, isStartTimeMissing, isStartTimeStillMissing } from './campBookingFacts.js';
import {
  notifyCampWorkflow,
  notifyCampCreates,
  notifyCampBulkSummary,
  notifyCampHcwGapApproval,
  notifyCampHcwGapDecision,
} from './campOps.notifications.js';
import { markMatchingNotificationsActioned } from '../notifications/notificationActioned.js';
import { createOrRefreshProgramRequestLink } from './campRequestForm.service.js';
import { computeClientMasterPoBalanceMap } from '../finance/poUtilization.service.js';
import {
  handleEmailArchive,
  handleEmailConfigGet,
  handleEmailConfigPut,
  handleEmailExtract,
  handleEmailMessageGet,
  handleEmailMessagesList,
  handleEmailPreviewSave,
  handleEmailProcess,
  handleEmailRestore,
  handleEmailStatus,
  handleEmailSync,
} from './communications.handlers.js';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { uploadDir } from '../../config/paths.js';
import { toSignedUploadUrl } from '../files/file.routes.js';
import { buildExecutionDocumentFileName, executionDocumentDisplayName } from './executionDocumentName.js';
import { requireSafeUploads, UPLOAD_RULES } from '../../utils/rejectUnsafeUpload.js';
import { createUploadStorage } from '../../storage/createUploadStorage.js';
import { multerStoredUploadFileNameWithPurpose } from '../../storage/uploadKeys.js';
import { renameLocalUpload, deleteLocalUpload } from '../../storage/persistUpload.js';
import { pipeUploadToResponse } from '../../storage/serveUpload.js';
import { ensureUploadCommit } from '../../storage/uploadLifecycle.js';
import { finalizeExecutionDocumentUploads } from '../../storage/finalizeExecutionDocs.js';
import {
  presignExecutionDocumentUploads,
  confirmExecutionDocumentUploads,
} from '../../storage/executionDocDirectUpload.js';
import { EXEC_DOC_MAX_FILES_PER_REQUEST } from '../../storage/media/uploadLimits.js';
import { logMemory } from '../../utils/memory.js';
import {
  canMintExecutionActivityLink,
  createOrRefreshExecutionInvite,
  isExecutionInviteExpiredForCamp,
  resolveExecutionInviteExpiresAt,
} from './campExecute.service.js';
import { reopenActivityForm } from './campFormReopen.js';
import { staffConsentSummary, staffPatientList, staffStopYearlyConsent } from './campConsent.service.js';
import { patientExport } from './campPatientExport.js';
import { doctorConsentExport, doctorConsentList } from './campDoctorConsents.js';
import { requireCampAuth } from './campOps.auth.js';
import { campMatchesProgramme, readTestReportRule } from './campPatientForm.js';

const campUploadRoot = uploadDir('camp-ops');
const CAMP_DOC_MAX_BYTES = 10 * 1024 * 1024;

const campDocUpload = multer({
  storage: createUploadStorage({
    destination: (_req, _file, cb) => cb(null, campUploadRoot),
  }),
  limits: { fileSize: CAMP_DOC_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    const allowed = mime.startsWith('image/') || mime === 'application/pdf';
    cb(allowed ? null : new Error('Execution documents must be PDF or image (max 10 MB)'), allowed);
  },
});

function attachCampUploadLimit(req, _res, next) {
  req.uploadMaxBytes = CAMP_DOC_MAX_BYTES;
  next();
}

function signStoredUploadUrl(url) {
  return toSignedUploadUrl(url);
}

function withSignedCampFiles(camp) {
  const obj = { ...camp };
  if (Array.isArray(obj.executionDocuments)) {
    obj.executionDocuments = obj.executionDocuments.map((doc) => {
      const displayName = executionDocumentDisplayName(doc);
      return {
        ...doc,
        fileName: displayName || doc.fileName,
        url: signStoredUploadUrl(doc.url),
      };
    });
  }
  if (obj.inTimeSelfieUrl) {
    obj.inTimeSelfieUrl = signStoredUploadUrl(obj.inTimeSelfieUrl);
  }
  if (obj.outTimeSelfieUrl) {
    obj.outTimeSelfieUrl = signStoredUploadUrl(obj.outTimeSelfieUrl);
  }
  return obj;
}

async function enrichCamp(camp) {
  const row = camp?.toObject ? camp.toObject() : camp;
  let pricing = null;
  try {
    pricing = await resolveClientMasterPricingForCamp(row?.clientId, {
      campaignType: row?.campaignType,
      campaignName: row?.campaignName,
      clientName: row?.clientName,
    });
  } catch {
    pricing = null;
  }
  const obj = withRequestReview(withCampLifecycle(withCampSchedule(camp), { pricing }));
  // Live Client Master brand name by permanent clientId (legacy name-only rows unchanged).
  await enrichRowsWithLiveClientNames([obj]);
  await healCampSelfieRefs(obj);
  obj.inTimeSelfieUrl = resolveInTimeSelfieUrl(obj);
  obj.outTimeSelfieUrl = resolveOutTimeSelfieUrl(obj);
  const approvalBlockers = getRequestStageBlockers(obj);
  if (obj.requestIncomplete) {
    approvalBlockers.unshift('Request data is incomplete — complete all required fields before approval');
  }
  obj.approvalBlockers = approvalBlockers;
  obj.hcwBackoutOpen = isBackoutOpen(obj);
  obj.feedbackCheckReason = env.campOneMessagesEnabled && isMessagedCamp(obj) && isFeedbackCheckOpen(obj) ? unclearReason(obj) : '';
  obj.doctorLowRating = (await lowRatingsForDoctors([obj])).get(String(obj._id)) || null;
  obj.requestStageComplete = approvalBlockers.length === 0;
  const pendingReview = obj.status === 'pending_review';
  obj.canApprove = pendingReview && approvalBlockers.length === 0;
  obj.canRequestInformation = pendingReview;
  return withSignedCampFiles(obj);
}

/** Extra hours, Client Master snapshot, empty revenue/payout seeds — same for new and existing camps. */
async function applyCampBusinessLogicToDocument(camp, pricing, previous = null) {
  let payeeAmount = null;
  if (
    isCampExecutedForPayout(camp)
    && !(Number(camp.campAmount) > 0)
    && trimStr(camp.hcwContactId)
  ) {
    try {
      const payeeResolved = await resolveCampPayoutPayeeContact(camp.hcwContactId);
      payeeAmount = campAmountForAssignedHcw({
        assignmentId: camp.hcwContactId,
        assignedContact: payeeResolved.assignedContact,
        payeeContact: payeeResolved.payeeContact,
      }) || Number(payeeResolved.payeeContact?.campAmount) || null;
    } catch {
      // Contact lookup is best-effort for Camp Payout defaults.
    }
  }
  return applyCampBusinessLogic(camp, { pricing, payeeAmount, previous });
}

/**
 * Same materialization as Financial → Save Changes (without a browser form body):
 * seed empty Camp Amount / revenue from masters, recompute totals, leave payment status alone.
 */
async function saveFinancialChangesLikeForm(camp) {
  const beforeSnap = financialSaveSnapshot(camp);
  const pricing = await resolveClientMasterPricingForCamp(camp.clientId, {
    campaignType: camp.campaignType,
    campaignName: camp.campaignName,
    clientName: camp.clientName,
  });
  await applyCampBusinessLogicToDocument(camp, pricing);
  return financialSaveChanged(beforeSnap, financialSaveSnapshot(camp));
}

/**
 * Persist Financial-tab amounts on Confirm/Hold/Unhold so Excel export matches the UI.
 * Confirm Payment previously only flipped paymentSubmitStatus and left unsaved amounts in the browser.
 */
async function applyFinanceAmountsForPaymentAction(camp, body = {}) {
  const pricing = await resolveClientMasterPricingForCamp(camp.clientId, {
    campaignType: body?.campaignType ?? camp.campaignType,
    campaignName: body?.campaignName ?? camp.campaignName,
    clientName: camp.clientName,
  });
  const previous = camp.toObject ? camp.toObject() : { ...camp };
  const patch = financePatchFromPaymentActionBody(body, camp, { pricing });
  if (Object.keys(patch).length) {
    assignPreservingExisting(camp, patch);
  }
  await applyCampBusinessLogicToDocument(camp, pricing, previous);
}

/** Projection for list queries — exclude heavy blobs.
 * Keep contactPersons: copy-details / assignment text needs name+phone when
 * legacy fieldPerson* columns are empty.
 */
const CAMP_LIST_PROJECTION = {
  executionDocuments: 0,
  executionCaptured: 0,
  consumablesUsed: 0,
  whatsappRaw: 0,
  emailRaw: 0,
  emailBody: 0,
  campTermsFiles: 0,
  purchaseOrders: 0,
};

/** Sort + page camps; enrich only the page; never sign file URLs on list. */
/** One page of camps, with a mark where the doctor's latest feedback was low. */
async function campListRows(camps) {
  const low = await lowRatingsForDoctors(camps);
  return camps.map((camp) => {
    const row = enrichCampList(camp);
    return low.has(String(camp._id)) ? { ...row, doctorLowRating: low.get(String(camp._id)) } : row;
  });
}

async function paginateCampsInMemory(filter, { page, limit, skip }, predicate = null) {
  const { queryCollection, aggregateCollection, getPersistenceMode } = await import(
    '../../store/persistence.js'
  );
  const today = localTodayIso();

  // Mongo + no JS predicate: true skip/limit with upcoming-first sort.
  if (!predicate && getPersistenceMode() === 'mongo') {
    const facet = await aggregateCollection('camp_ops_camps', [
      { $match: filter },
      {
        $project: {
          executionDocuments: 0,
          executionCaptured: 0,
          consumablesUsed: 0,
          whatsappRaw: 0,
          emailRaw: 0,
          emailBody: 0,
          campTermsFiles: 0,
          purchaseOrders: 0,
        },
      },
      {
        $addFields: {
          _listUpcoming: {
            $cond: [{ $gte: ['$campDate', today] }, 0, 1],
          },
        },
      },
      { $sort: { _listUpcoming: 1, campDate: 1, startTime: 1, createdAt: 1 } },
      {
        $facet: {
          data: [{ $skip: skip }, { $limit: limit }],
          total: [{ $count: 'n' }],
        },
      },
    ]);
    const bucket = Array.isArray(facet) && facet[0] ? facet[0] : { data: [], total: [] };
    const total = Number(bucket.total?.[0]?.n) || 0;
    const rawRows = bucket.data || [];
    await enrichRowsWithLiveClientNames(rawRows);
    const pageRows = await campListRows(rawRows);
    return paginated(pageRows, total, page, limit);
  }

  const { data: matched } = await queryCollection('camp_ops_camps', {
    filter,
    projection: CAMP_LIST_PROJECTION,
  });
  matched.sort((a, b) => compareCampListOrder(a, b));

  if (!predicate) {
    const total = matched.length;
    const slice = matched.slice(skip, skip + limit);
    await enrichRowsWithLiveClientNames(slice);
    const pageRows = await campListRows(slice);
    return paginated(pageRows, total, page, limit);
  }

  const filtered = [];
  for (const camp of matched) {
    if (predicate(camp)) filtered.push(camp);
  }
  const total = filtered.length;
  const slice = filtered.slice(skip, skip + limit);
  await enrichRowsWithLiveClientNames(slice);
  const pageRows = await campListRows(slice);
  return paginated(pageRows, total, page, limit);
}

async function loadCampForUser(req, campId, { allowDeleted = false } = {}) {
  const filter = allowDeleted
    ? { _id: campId }
    : { _id: campId, isDeleted: false };
  const camp = await CampOpsCamp.findOne(filter);
  if (!camp) throw new AppError('Camp not found', 404, 'NOT_FOUND');
  if (camp.isDeleted === true && !allowDeleted) {
    throw new AppError('Camp not found', 404, 'NOT_FOUND');
  }
  if (camp.isDeleted === true && !canRecoverCamps(req.user)) {
    throw new AppError('Camp not found', 404, 'NOT_FOUND');
  }
  await assertCampClientAccess(req.user, camp);
  return camp;
}

async function scopeCampFilter(req, filter) {
  let next = filter;
  const scoped = await resolveCampClientScope(req.user);
  // Programme-level $or (client + division + method), not clientId alone.
  if (scoped) next = applyAssignedUserAssignmentsToFilter(next, scoped);
  return applyAssignedUserCampFilter(next, req.query);
}

async function resolveScopedCampPredicate(req) {
  const scoped = await resolveCampClientScope(req.user);
  if (scoped === null || scoped === undefined) return null;
  if (!scoped.length) return () => false;
  return (camp) => scoped.some((assignment) => campMatchesProgramAssignment(camp, assignment));
}

function combinePredicates(...predicates) {
  const fns = predicates.filter(Boolean);
  if (!fns.length) return null;
  return (row) => fns.every((fn) => fn(row));
}

async function scopeEntityIdFilter(req, filter, field = '_id') {
  const scoped = await resolveCampClientScope(req.user);
  if (!scoped) return filter;
  return applyClientScopeToIdField(filter, scoped, field);
}

async function sendCampExportResponse(res, camps, columnKeys, format, meta = {}) {
  const columns = resolveExportColumns(columnKeys);
  const headers = campFullExportHeaders(columns);
  const enriched = await enrichCampsAssignedHcwForExport(camps);
  await enrichRowsWithLiveClientNames(enriched);
  const rows = campFullExportRows(enriched, columns);
  const filename = format === 'csv' ? 'Camps_Export.csv' : 'Camps_Export.xlsx';
  if (meta.matchedCount != null) {
    res.setHeader('X-Tylo-Export-Matched', String(meta.matchedCount));
  }
  if (meta.returnedCount != null) {
    res.setHeader('X-Tylo-Export-Returned', String(meta.returnedCount));
  }
  if (meta.truncated) {
    res.setHeader('X-Tylo-Export-Truncated', '1');
  }
  if (format === 'csv') {
    sendCsv(res, filename, headers, rows);
    return;
  }
  sendExcel(res, filename, headers, rows, { sheetName: 'Camps' });
}


const router = Router();
router.use(authenticate);

/** Camp One actions follow the Camp One ticks in Access Control (campOps.auth.js). */
const canRead = requireCampRead;
/**
 * Client Master (brands + programs) — anyone with Camp One, or Request/Finance One
 * association readers (cross-module; not a Camp One action bypass).
 */
const canReadClientMaster = (req, res, next) => {
  if (!req.user) return next(new AppError('Authentication required', 401, 'UNAUTHORIZED'));
  if (canAccessCampModule(req.user)) return next();
  return requirePermission(
    PERMISSIONS.ASSET_REQUESTS_READ,
    ...RAISE_REQUEST_PERMISSIONS,
    PERMISSIONS.ASSET_REQUESTS_APPROVE,
    PERMISSIONS.FINANCE_READ,
    PERMISSIONS.FINANCE_WRITE,
  )(req, res, next);
};
const canRequest = requireCampRequest;
const canApprove = requireCampApprove;
const canBulkCampAction = requireCampBulk;

function actor(req) {
  return {
    id: req.user?._id || null,
    email: req.user?.email || '',
  };
}

/** System Role Admin / Super Admin — Payment Confirmed / stage override (no RBAC *). */
function isCampAdmin(req) {
  return isCampAdminUser(req.user);
}

function assertAdminIfPaymentConfirmed(camp, req) {
  if (isPaymentConfirmedCamp(camp) && !isCampAdmin(req)) {
    throw new AppError(
      'Only Admin or Super Admin can modify a Payment Confirmed camp',
      403,
      'FORBIDDEN',
    );
  }
}

async function audit(req, action, entityType, entityId, before = null, after = null, extras = {}) {
  const a = actor(req);
  const programmeId = extras.programmeId
    ?? after?.programName
    ?? before?.programName
    ?? after?.drugTherapyName
    ?? before?.drugTherapyName
    ?? null;
  await writeAudit({
    actorId: a.id,
    actorEmail: a.email,
    action,
    entityType,
    entityId,
    before,
    after,
    ip: req.ip,
    requestId: req.requestId || req.correlationId || null,
    source: extras.source || 'UI',
    reason: extras.reason || null,
    programmeId,
    relatedEventId: extras.relatedEventId || null,
  });
}

/** Slim camp snapshot for bulk create audits (paste / Excel import). */
function slimCampCreateAfter(camp) {
  const o = camp?.toObject ? camp.toObject() : (camp || {});
  return {
    _id: o._id,
    campId: o.campId,
    clientId: o.clientId,
    clientName: o.clientName,
    campaignName: o.campaignName,
    campaignType: o.campaignType,
    campDate: o.campDate,
    requestDate: o.requestDate,
    status: o.status,
    lifecycleStage: o.lifecycleStage,
    source: o.source,
    programName: o.programName,
    drugTherapyName: o.drugTherapyName,
    city: o.city,
    state: o.state,
  };
}

async function auditCampCreates(req, camps = [], extras = {}) {
  for (const camp of camps) {
    if (!camp?._id) continue;
    await audit(
      req,
      'camp_ops.create',
      'camp_ops_camp',
      camp._id,
      null,
      slimCampCreateAfter(camp),
      extras,
    );
  }
}

const EXECUTION_CAPTURE_FIELDS = [
  'chargeableStatus',
  'anyEscalation',
  'inTime',
  'outTime',
  'kmRoundTrip',
  'actualPatients',
  'rxCount',
  'attire',
  'labCoat',
];

function cloneExecutionDocuments(docs = []) {
  return (Array.isArray(docs) ? docs : []).map((doc) => ({ ...doc }));
}

function snapshotExecutionCapture(camp = {}, actorInfo = {}) {
  return {
    chargeableStatus: trimStr(camp.chargeableStatus),
    anyEscalation: trimStr(camp.anyEscalation),
    inTime: trimStr(camp.inTime),
    outTime: trimStr(camp.outTime),
    kmRoundTrip: camp.kmRoundTrip === '' || camp.kmRoundTrip == null ? null : Number(camp.kmRoundTrip),
    actualPatients: camp.actualPatients === '' || camp.actualPatients == null ? null : Number(camp.actualPatients),
    rxCount: camp.rxCount === '' || camp.rxCount == null ? null : Number(camp.rxCount),
    attire: trimStr(camp.attire),
    labCoat: trimStr(camp.labCoat),
    executionDocuments: cloneExecutionDocuments(camp.executionDocuments),
    capturedAt: new Date().toISOString(),
    capturedById: actorInfo.id || null,
    capturedByEmail: actorInfo.email || '',
  };
}

function hasExecutionCaptureValue(capture = {}) {
  if (!capture || typeof capture !== 'object') return false;
  return EXECUTION_CAPTURE_FIELDS.some((field) => {
    const value = capture[field];
    return value !== '' && value != null;
  }) || (Array.isArray(capture.executionDocuments) && capture.executionDocuments.length > 0);
}

function executionCaptureDiff(before = {}, after = {}) {
  const changes = {};
  for (const field of EXECUTION_CAPTURE_FIELDS) {
    const prev = before?.[field] ?? null;
    const next = after?.[field] ?? null;
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      changes[field] = { before: prev, after: next };
    }
  }
  const prevDocs = cloneExecutionDocuments(before?.executionDocuments);
  const nextDocs = cloneExecutionDocuments(after?.executionDocuments);
  if (JSON.stringify(prevDocs) !== JSON.stringify(nextDocs)) {
    changes.executionDocuments = { before: prevDocs, after: nextDocs };
  }
  return changes;
}

function syncExecutionCaptureProvenance(camp, before, actorInfo = {}) {
  const previousCapture = before?.executionCaptured || {};
  if (!hasExecutionCaptureValue(previousCapture)) {
    const seeded = snapshotExecutionCapture(camp, actorInfo);
    if (hasExecutionCaptureValue(seeded)) {
      camp.executionCaptured = seeded;
    }
    return;
  }

  camp.executionCaptured = previousCapture;
  const currentSnapshot = snapshotExecutionCapture(camp, actorInfo);
  const changes = executionCaptureDiff(previousCapture, currentSnapshot);
  if (!Object.keys(changes).length) return;
  const history = Array.isArray(before?.executionCorrections) ? before.executionCorrections.slice() : [];
  history.push({
    correctedAt: new Date().toISOString(),
    correctedById: actorInfo.id || null,
    correctedByEmail: actorInfo.email || '',
    changes,
  });
  camp.executionCorrections = history;
}

async function ensureUniqueClientCode(baseCode) {
  let code = baseCode;
  let suffix = 1;
  while (await CampOpsClient.findOne({ isDeleted: false, code })) {
    code = `${baseCode}${suffix}`;
    suffix += 1;
  }
  return code;
}

function extractClientBilling(body = {}) {
  const billing = body.billing && typeof body.billing === 'object' ? body.billing : body;
  return {
    address: trimStr(billing.address ?? billing.billingAddress),
    gstin: trimStr(billing.gstin ?? billing.GSTIN).toUpperCase(),
    pan: trimStr(billing.pan ?? billing.panNumber).toUpperCase(),
    stateName: trimStr(billing.stateName ?? billing.state),
    stateCode: trimStr(billing.stateCode),
    contactPerson: trimStr(billing.contactPerson ?? billing.billingContact),
    email: trimStr(billing.email ?? billing.billingEmail).toLowerCase(),
    phone: trimStr(billing.phone ?? billing.billingPhone ?? billing.mobile),
  };
}

function hasClientBillingPayload(body = {}) {
  if (body.billing != null && typeof body.billing === 'object') return true;
  return [
    'address',
    'billingAddress',
    'gstin',
    'GSTIN',
    'pan',
    'panNumber',
    'stateName',
    'state',
    'stateCode',
    'contactPerson',
    'billingContact',
    'email',
    'billingEmail',
    'phone',
    'billingPhone',
    'mobile',
  ].some((key) => body[key] !== undefined);
}

function applyClientBilling(client, body = {}) {
  if (!client || !hasClientBillingPayload(body)) return false;
  const next = extractClientBilling(body);
  let changed = false;
  // Never treat blank payload fields as permission to erase existing billing data.
  for (const [key, value] of Object.entries(next)) {
    const current = String(client[key] || '');
    const incoming = String(value || '');
    if (!incoming && current) continue;
    if (current !== incoming) {
      client[key] = incoming;
      changed = true;
    }
  }
  return changed;
}

function clientBillingView(client) {
  if (!client) {
    return {
      address: '',
      gstin: '',
      pan: '',
      stateName: '',
      stateCode: '',
      contactPerson: '',
      email: '',
      phone: '',
    };
  }
  const row = client.toObject ? client.toObject() : client;
  return {
    address: trimStr(row.address),
    gstin: trimStr(row.gstin),
    pan: trimStr(row.pan),
    stateName: trimStr(row.stateName),
    stateCode: trimStr(row.stateCode),
    contactPerson: trimStr(row.contactPerson),
    email: trimStr(row.email),
    phone: trimStr(row.phone),
  };
}

/** Reject Dr./Doctor prefixes before formatting strips them. */
function assertRawDoctorName(body = {}) {
  if (body.doctorName === undefined || body.doctorName === null) return;
  const error = getDoctorNameFormatError(trimStr(body.doctorName));
  if (error) throw new AppError(error, 400, 'VALIDATION_ERROR');
}

async function resolveClientFromBody(body, { allowCreate = false, syncBilling = true } = {}) {
  const clientId = body.clientId || body.client;
  if (clientId) {
    const byId = await CampOpsClient.findOne({ _id: String(clientId), isDeleted: false });
    if (byId) {
      if (syncBilling && applyClientBilling(byId, body)) await byId.save();
      return byId;
    }
  }
  const name = formatTextValue(body.clientName, 'clientName');
  if (!name) return null;
  let existing = await CampOpsClient.findOne({ isDeleted: false, name });
  // Legacy / post-rename: match previous names without creating a duplicate client.
  if (!existing) {
    const { resolveClientIdFromLegacyName } = await import('./clientMaster.liveResolve.js');
    const clients = await CampOpsClient.find({ isDeleted: false });
    const legacyId = resolveClientIdFromLegacyName(name, clients);
    if (legacyId) {
      existing = clients.find((row) => String(row._id) === String(legacyId)) || null;
    }
  }
  if (existing) {
    if (syncBilling && applyClientBilling(existing, body)) await existing.save();
    return existing;
  }
  if (!allowCreate) return null;
  const requestedCode = trimStr(body.clientCode).toUpperCase();
  const code = requestedCode || (await ensureUniqueClientCode(buildClientCode(name)));
  return CampOpsClient.create({
    name,
    code,
    isActive: true,
    ...(syncBilling ? extractClientBilling(body) : {}),
  });
}

/** Refusing or cancelling through an ordinary save needs Approve, like the Refuse and Cancel buttons. */
function assertMayCloseCamp(req, before) {
  if (['rejected', 'cancelled'].includes(before.status) || canRejectCamps(req.user)) return;
  throw new AppError('You need Approve access in Camp One to refuse or cancel a camp', 403, 'FORBIDDEN');
}

function campPayloadFromBody(body, existing = null, client = null, options = {}) {
  const allowPartial = options.allowPartial === true;
  const clientMasterDurationHours = parseCampDurationToHours(options.pricing?.campDuration);
  const schedule = resolveCampSchedule({
    startTime: body.startTime ?? existing?.startTime ?? '09:00',
    endTime: body.endTime ?? existing?.endTime ?? '',
    durationHours: body.durationHours ?? existing?.durationHours ?? (clientMasterDurationHours || 4),
  });

  const campDateRaw = body.campDate ?? existing?.campDate;
  const campDate = parseLocalDateInput(campDateRaw) || trimStr(campDateRaw);
  if (!campDate && !existing && !allowPartial) {
    throw new AppError('Camp date is required', 400, 'VALIDATION_ERROR');
  }

  const hospitalName = trimStr(
    body.hospitalName ?? body.clinicName ?? existing?.hospitalName ?? ''
  );
  const campAddress = trimStr(body.campAddress ?? existing?.campAddress) || hospitalName;

  return formatCampTextPayload({
    clientId: client?._id ?? existing?.clientId ?? null,
    clientName:
      client?.name || trimStr(body.clientName) || existing?.clientName || '',
    campaignId:
      body.campaignId !== undefined
        ? body.campaignId || null
        : existing?.campaignId ?? null,
    campaignName: normalizeCampName(
      body.campaignName ?? existing?.campaignName ?? 'BMD'
    ),
    campaignType: trimStr(body.campaignType ?? existing?.campaignType) || 'Screening',
    doctorName: trimStr(body.doctorName ?? existing?.doctorName),
    doctorCode: trimStr(body.doctorCode ?? existing?.doctorCode),
    scCode: trimStr(body.scCode ?? existing?.scCode),
    mslNo: trimStr(body.mslNo ?? existing?.mslNo),
    speciality: trimStr(body.speciality ?? existing?.speciality) || 'General Practitioner',
    hospitalName: campAddress ? '' : hospitalName,
    clinicName: '',
    campAddress,
    googlePlaceId: trimStr(body.googlePlaceId ?? existing?.googlePlaceId),
    addressManualEntry: body.addressManualEntry === true
      || (body.addressManualEntry === undefined && existing?.addressManualEntry === true),
    city: trimStr(body.city ?? existing?.city),
    state: trimStr(body.state ?? existing?.state),
    district: trimStr(body.district ?? existing?.district),
    pincode: trimStr(body.pincode ?? existing?.pincode),
    latitude:
      body.latitude !== undefined && body.latitude !== ''
        ? Number(body.latitude)
        : existing?.latitude ?? null,
    longitude:
      body.longitude !== undefined && body.longitude !== ''
        ? Number(body.longitude)
        : existing?.longitude ?? null,
    campDate: campDate || existing?.campDate || '',
    ...schedule,
    ...(existing ? campDateFacts(existing, body) : { campDateUnconfirmed: isCampDateUnconfirmed(body) }),
    startTimeMissing: existing ? isStartTimeStillMissing(existing, body) : isStartTimeMissing(body),
    expectedPatients: Math.max(
      0,
      Number(body.expectedPatients ?? existing?.expectedPatients ?? 0) || 0
    ),
    actualPatients: Math.max(
      0,
      Number(body.actualPatients ?? existing?.actualPatients ?? 0) || 0
    ),
    ...resolveContactPersonFields(body, existing),
    source: CAMP_OPS_SOURCES.includes(trimStr(body.source))
      ? trimStr(body.source)
      : existing?.source || 'dashboard',
    remarks: trimStr(body.remarks ?? existing?.remarks),
    assignmentNote: trimStr(body.assignmentNote ?? existing?.assignmentNote).slice(0, 280),
    ...lifecyclePayloadFromBody(body, existing, {
      pricing: options.pricing || null,
      allowExplicitExecutionStatus: options.allowExplicitExecutionStatus === true,
    }),
  });
}

/* -------------------------------------------------------------------------- */
/* Camp One workflow meta (W1 — read-only SSOT for stages/closure/calendars)  */
/* -------------------------------------------------------------------------- */

router.get(
  '/meta',
  canRead,
  asyncHandler(async (_req, res) => {
    res.json({ data: buildCampOpsMeta() });
  }),
);

/* -------------------------------------------------------------------------- */
/* Consumables options (Product Master → Consumable)                          */
/* -------------------------------------------------------------------------- */

router.get(
  '/consumables/options',
  canRead,
  asyncHandler(async (_req, res) => {
    const [products, uoms] = await Promise.all([
      LogisticsProduct.find({ isDeleted: false, isActive: true, productType: 'Consumable' }).sort('name'),
      LogisticsUom.find({ isDeleted: false, isActive: true }).sort('name'),
    ]);
    const uomById = Object.fromEntries(
      uoms.map((uom) => [String(uom._id), trimStr(uom.name) || trimStr(uom.code)]),
    );
    res.json({
      data: products.map((product) => ({
        id: product._id,
        name: product.name,
        code: product.code,
        uomId: product.uomId || '',
        unit: uomById[String(product.uomId)] || '',
      })),
    });
  }),
);

router.get(
  '/consumables/for-camp',
  canRead,
  asyncHandler(async (req, res) => {
    const clientId = trimStr(req.query.clientId);
    const clientName = trimStr(req.query.clientName);
    if (!clientId && !clientName) throw new AppError('Client is required', 400, 'VALIDATION_ERROR');
    const data = await resolveMappedConsumablesForCamp(clientId, {
      campaignType: trimStr(req.query.campaignType),
      campaignName: trimStr(req.query.campaignName),
      clientName,
    });
    res.json({ data });
  }),
);

/* -------------------------------------------------------------------------- */
/* Dashboard                                                                  */
/* -------------------------------------------------------------------------- */

router.get(
  '/dashboard/stats',
  canRead,
  asyncHandler(async (req, res) => {
    const filter = await scopeCampFilter(req, buildCampFilter(req.query));
    const { getPersistenceMode, aggregateCollection } = await import('../../store/persistence.js');

    const [clients, campaigns] = await Promise.all([
      CampOpsClient.find({ isDeleted: false }).select('name').sort('name').limit(500),
      CampOpsCampaign.find({ isDeleted: false }).select('name clientName division').sort('name').limit(500),
    ]);

    let statsPayload;
    if (getPersistenceMode() === 'mongo') {
      const facetRows = await aggregateCollection(
        'camp_ops_camps',
        campDashboardStatsPipeline(filter, { todayIso: localTodayIso() }),
      );
      const bucket = Array.isArray(facetRows) && facetRows[0] ? facetRows[0] : {};
      statsPayload = formatCampDashboardStats(bucket, { clients, campaigns });
    } else {
      const { scanCollection } = await import('../../store/filedb.js');
      const byStatus = Object.fromEntries(CAMP_OPS_STATUSES.map((s) => [s, 0]));
      let overdueNotExecuted = 0;
      let offHoursPending = 0;
      let weekendAttentionPending = 0;
      let total = 0;
      const brandCounts = new Map();
      const campaignCounts = new Map();
      const campaignNameCounts = new Map();
      const clientNameCounts = new Map();
      const stateCounts = new Map();
      const campaignTypeCounts = new Map();
      const monthlyMap = new Map();
      const bump = (map, key) => {
        if (key == null || key === '') return;
        map.set(String(key), (map.get(String(key)) || 0) + 1);
      };
      await scanCollection('camp_ops_camps', {
        filter,
        projection: {
          status: 1,
          clientId: 1,
          campaignId: 1,
          campaignName: 1,
          clientName: 1,
          state: 1,
          campaignType: 1,
          campDate: 1,
          submittedOffHours: 1,
          submittedWeekendAttention: 1,
          startTime: 1,
          endTime: 1,
          lifecycleStage: 1,
          assignmentDecision: 1,
          executionCompletedAt: 1,
          isDeleted: 1,
        },
        forEach: (camp) => {
          total += 1;
          byStatus[camp.status] = (byStatus[camp.status] || 0) + 1;
          if (camp.status === 'approved' && isCampOverdue(camp)) overdueNotExecuted += 1;
          if (camp.status === 'pending_review' && camp.submittedOffHours) offHoursPending += 1;
          if (camp.status === 'pending_review' && camp.submittedWeekendAttention) {
            weekendAttentionPending += 1;
          }
          bump(brandCounts, camp.clientId);
          bump(campaignCounts, camp.campaignId);
          bump(campaignNameCounts, camp.campaignName);
          bump(clientNameCounts, camp.clientName);
          if (trimStr(camp.state)) bump(stateCounts, camp.state);
          bump(campaignTypeCounts, camp.campaignType);
          const d = parseLocalDateInput(camp.campDate) || String(camp.campDate || '').slice(0, 10);
          if (d && d.length >= 7) bump(monthlyMap, d.slice(0, 7));
        },
      });
      statsPayload = formatCampDashboardStats(
        {
          total: [{ n: total }],
          byStatus: Object.entries(byStatus).map(([_id, count]) => ({ _id, count })),
          byClientId: [...brandCounts.entries()].map(([_id, count]) => ({ _id, count })),
          byCampaignId: [...campaignCounts.entries()].map(([_id, count]) => ({ _id, count })),
          byCampaignName: [...campaignNameCounts.entries()].map(([_id, count]) => ({ _id, count })),
          byClientName: [...clientNameCounts.entries()].map(([_id, count]) => ({ _id, count })),
          byState: [...stateCounts.entries()].map(([_id, count]) => ({ _id, count })),
          byCampaignType: [...campaignTypeCounts.entries()].map(([_id, count]) => ({ _id, count })),
          monthly: [...monthlyMap.entries()].map(([_id, count]) => ({ _id, count })),
          offHoursPending: [{ n: offHoursPending }],
          weekendAttentionPending: [{ n: weekendAttentionPending }],
          overdueApproved: [{ n: overdueNotExecuted }],
        },
        { clients, campaigns },
      );
    }

    res.json({
      dateRange: {
        from: req.query.dateFrom || null,
        to: req.query.dateTo || null,
      },
      ...statsPayload,
      meta: {
        statuses: CAMP_OPS_STATUSES,
        campNames: CAMP_NAME_OPTIONS,
        durationOptions: CAMP_OPS_DURATION_OPTIONS,
      },
    });
  })
);

router.get(
  '/dashboard/operations',
  canRead,
  asyncHandler(async (req, res) => {
    const filter = await scopeCampFilter(req, buildCampFilter(req.query));
    const { getPersistenceMode, aggregateCollection } = await import('../../store/persistence.js');
    let board;
    if (getPersistenceMode() === 'mongo') {
      const now = new Date();
      const groups = await aggregateCollection('camp_ops_camps', campOperationsBoardPipeline(filter, { now }));
      board = formatOperationsBoardFromGroups(groups || [], now);
    } else {
      const { scanCollection } = await import('../../store/filedb.js');
      const state = createOperationsBoardState();
      await scanCollection('camp_ops_camps', {
        filter,
        projection: {
          _id: 1,
          campId: 1,
          status: 1,
          lifecycleStage: 1,
          assignmentStatus: 1,
          assignmentDecision: 1,
          executionStatus: 1,
          effectiveExecutionStatus: 1,
          financePaymentStatus: 1,
          paymentSubmitStatus: 1,
          cancellationSource: 1,
          cancelledBy: 1,
          assignmentRefusalReason: 1,
          campDate: 1,
          startTime: 1,
          endTime: 1,
          submittedAt: 1,
          requestReviewStatus: 1,
          requestIncomplete: 1,
          isDeleted: 1,
        },
        forEach: (camp) => {
          addCampToOperationsBoard(state, camp);
        },
      });
      board = finalizeOperationsBoard(state);
    }
    res.json({
      dateRange: {
        from: req.query.dateFrom || null,
        to: req.query.dateTo || null,
      },
      scope: {
        designation: String(req.user?.designation || '').trim() || null,
      },
      ...board,
    });
  })
);

router.get(
  '/dashboard/clients',
  canRead,
  asyncHandler(async (req, res) => {
    const filter = await scopeEntityIdFilter(req, { isDeleted: false }, '_id');
    const { page, limit, skip } = parsePagination(req.query);
    const [clients, total] = await Promise.all([
      CampOpsClient.find(filter)
        .select('name clientCode isActive displayName')
        .sort('name')
        .skip(skip)
        .limit(limit),
      CampOpsClient.countDocuments(filter),
    ]);
    res.set('Cache-Control', 'private, max-age=60');
    res.json(paginated(clients, total, page, limit));
  })
);

const MONITORING_MAX_RANGE_DAYS = 31;
const MONITORING_MAX_CAMPS = 2000;
const MONITORING_EXPORT_MAX_RANGE_DAYS = 366;

/**
 * Camps of the requested IST dates that this person may see, filtered as on the Sab Theek page.
 * The page and its Excel export both use this, so they always agree.
 * Read-only; reuses existing camp fields (no duplicate records).
 */
async function loadMonitoring(req, { maxDays, maxCamps, maxTimeMs }) {
  const today = istTodayIso();
  // Optional IST date range (YYYY-MM-DD); defaults to today. Capped so one poll stays light.
  const isoDay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(trimStr(v)) ? trimStr(v) : '');
  let dateFrom = isoDay(req.query.dateFrom) || today;
  let dateTo = isoDay(req.query.dateTo) || dateFrom;
  if (dateTo < dateFrom) [dateFrom, dateTo] = [dateTo, dateFrom];
  const spanDays = Math.round((Date.parse(`${dateTo}T00:00:00Z`) - Date.parse(`${dateFrom}T00:00:00Z`)) / 86400000) + 1;
  if (spanDays > maxDays) {
    throw new AppError(
      `Pick a date range of up to ${maxDays} days`,
      400,
      'VALIDATION_ERROR',
    );
  }
  const baseFilter = await scopeCampFilter(req, {
    isDeleted: false,
    campDate: dateFrom === dateTo ? dateFrom : { $gte: dateFrom, $lte: dateTo },
  });
  // Lean select — skip executionDocuments (large) and skip per-camp selfie heal
  // (heal does disk/registry scans and was timing out this poll endpoint).
  const camps = await CampOpsCamp.find(baseFilter)
    .select([
      '_id',
      'campId',
      'campDate',
      'startTime',
      'clientId',
      'clientName',
      'programName',
      'division',
      'campaignType',
      'campaignName',
      'campName',
      'city',
      'state',
      'hcwContactId',
      'hcwName',
      'hcwCategory',
      'doctorName',
      'assignmentStatus',
      'assignmentDecision',
      'status',
      'executionStatus',
      'latitude',
      'longitude',
      'inTime',
      'inTimeSelfieUrl',
      'executorGps',
      'isDeleted',
    ].join(' '))
    .limit(maxCamps + 1)
    .maxTime(maxTimeMs);

  if (req.destroyed) return null;
  const truncated = (camps || []).length > maxCamps;

  const raw = (camps || []).slice(0, maxCamps).map((row) => (row?.toObject ? row.toObject() : row));
  const clientIds = [
    ...new Set(raw.map((camp) => normalizeClientId(camp.clientId)).filter(Boolean)),
  ];
  let clients = [];
  if (clientIds.length) {
    clients = await CampOpsClient.find({
      isDeleted: false,
      _id: { $in: clientIds },
    }).select('_id name code clientCode');
  }
  attachClientCodesToMonitoringCamps(raw, clients);
  const missingNames = [
    ...new Set(
      raw
        .filter((camp) => !trimStr(camp.clientCode) && trimStr(camp.clientName))
        .map((camp) => trimStr(camp.clientName)),
    ),
  ];
  if (missingNames.length) {
    const byName = await CampOpsClient.find({
      isDeleted: false,
      name: { $in: missingNames },
    }).select('_id name code clientCode');
    if (byName?.length) attachClientCodesToMonitoringCamps(raw, byName);
  }
  return {
    truncated,
    ...buildMonitoringPayload(raw, {
      now: new Date(),
      dateFrom,
      dateTo,
      filters: {
        client: trimStr(req.query.client || req.query.clientName || req.query.clientId),
        programme: trimStr(req.query.programme || req.query.programName || req.query.campaignType),
        city: trimStr(req.query.city),
        hcw: trimStr(req.query.hcw || req.query.hcwName || req.query.hcwContactId),
        attendance: trimStr(req.query.attendance || req.query.attendanceStatus),
        selfie: trimStr(req.query.selfie || req.query.selfieStatus),
        location: trimStr(req.query.location || req.query.locationStatus),
      },
    }),
  };
}

/** Camp Monitoring (Sab Theek?) — register with GPS/selfie/punctuality projection; today by default. */
router.get(
  '/monitoring/today',
  canRead,
  asyncHandler(async (req, res) => {
    const payload = await loadMonitoring(req, {
      maxDays: MONITORING_MAX_RANGE_DAYS,
      maxCamps: MONITORING_MAX_CAMPS,
      maxTimeMs: 8000,
    });
    if (!payload || res.writableEnded) return;

    const rows = payload.rows.map((row) => ({
      ...row,
      inTimeSelfieUrl: row.inTimeSelfieUrl ? signStoredUploadUrl(row.inTimeSelfieUrl) : '',
    }));

    res.set('Cache-Control', 'private, max-age=20');
    res.json({
      data: {
        date: payload.date,
        dateFrom: payload.dateFrom,
        dateTo: payload.dateTo,
        truncated: payload.truncated,
        summary: payload.summary,
        rows,
      },
    });
  }),
);

/** The same register as an Excel file, for up to a year of camps. */
router.get(
  '/monitoring/export',
  canRead,
  asyncHandler(async (req, res) => {
    const payload = await loadMonitoring(req, {
      maxDays: MONITORING_EXPORT_MAX_RANGE_DAYS,
      maxCamps: MAX_CAMP_EXPORT_ROWS,
      maxTimeMs: 20000,
    });
    if (!payload || res.writableEnded) return;
    // Never hand over a file that silently misses camps.
    if (payload.truncated) {
      throw new AppError(
        `These dates have more than ${MAX_CAMP_EXPORT_ROWS.toLocaleString('en-IN')} camps. Pick a shorter date range.`,
        400,
        'VALIDATION_ERROR',
      );
    }
    if (!payload.rows.length) {
      throw new AppError('No camps found for these dates and filters', 404, 'NOT_FOUND');
    }
    sendExcel(
      res,
      `Sab_Theek_${payload.dateFrom}_to_${payload.dateTo}.xlsx`,
      MONITORING_EXPORT_HEADERS,
      payload.rows.map(monitoringExportRow),
      { sheetName: 'Sab Theek' },
    );
  }),
);

/** Preview today's camp monitoring digest body for the camps this user may see (no send). */
router.get(
  '/monitoring/digest/preview',
  canRead,
  asyncHandler(async (req, res) => {
    const digest = await buildCampMonitoringDigest({
      now: new Date(),
      assignments: await resolveCampClientScope(req.user),
    });
    res.json({
      data: {
        date: digest.date,
        subject: digest.subject,
        title: digest.title,
        analysis: digest.analysis,
        summary: digest.summary,
        total: digest.total,
        attentionCount: digest.attentionCount,
        digestText: digest.digestText,
        clientIds: digest.clientIds,
      },
    });
  }),
);

/** Manually queue today's camp monitoring digest emails (force, bypasses 18:00 IST gate). */
router.post(
  '/monitoring/digest/run',
  canRead,
  asyncHandler(async (req, res) => {
    if (!isCampAdmin(req)) {
      throw new AppError('Only camp admins can send the monitoring digest', 403, 'FORBIDDEN');
    }
    const result = await runCampMonitoringDigest({
      now: new Date(),
      force: true,
      actor: req.user,
    });
    await audit(req, 'CAMP_MONITORING.DIGEST_RUN', 'camp_ops_monitoring', null, null, result);
    res.json({ data: result });
  }),
);

/* -------------------------------------------------------------------------- */
/* Camps                                                                      */
/* -------------------------------------------------------------------------- */

router.get(
  '/camps',
  canRead,
  asyncHandler(async (req, res) => {
    // Promote/repair moved off the list hot path (boot + GET /camps/:id).
    const deletedQuery = String(req.query.deleted || '').trim().toLowerCase();
    if (
      (deletedQuery === '1' || deletedQuery === 'true' || deletedQuery === 'all')
      && !canRecoverCamps(req.user)
    ) {
      throw new AppError('Only Super Admin can view deleted camps', 403, 'FORBIDDEN');
    }
    const { page, limit, skip } = parsePagination(req.query);
    const overdueOnly = req.query.overdue === '1' || req.query.overdue === 'true';
    const reactionRequired = req.query.reactionRequired === '1' || req.query.reactionRequired === 'true';
    const requestReviewStatus = trimStr(req.query.requestReviewStatus);
    const executionFilter = trimStr(req.query.executionFilter);
    const filter = await scopeCampFilter(req, buildCampFilter(req.query));
    const scopePredicate = await resolveScopedCampPredicate(req);

    if (reactionRequired) {
      return res.json(
        await paginateCampsInMemory(
          filter,
          { page, limit, skip },
          combinePredicates(scopePredicate, (row) =>
            cheapRequestReviewStatus(row, 'information_requested'),
          ),
        ),
      );
    }

    if (requestReviewStatus) {
      return res.json(
        await paginateCampsInMemory(
          filter,
          { page, limit, skip },
          combinePredicates(scopePredicate, (row) =>
            cheapRequestReviewStatus(row, requestReviewStatus),
          ),
        ),
      );
    }

    if (executionFilter) {
      return res.json(
        await paginateCampsInMemory(
          filter,
          { page, limit, skip },
          combinePredicates(scopePredicate, (row) =>
            matchesExecutionFilter(cheapEffectiveCamp(row), executionFilter),
          ),
        ),
      );
    }

    if (overdueOnly) {
      filter.status = 'approved';
      return res.json(
        await paginateCampsInMemory(
          filter,
          { page, limit, skip },
          combinePredicates(scopePredicate, (row) => cheapIsOverdue(row)),
        ),
      );
    }

    if (scopePredicate) {
      return res.json(
        await paginateCampsInMemory(filter, { page, limit, skip }, scopePredicate),
      );
    }

    return res.json(await paginateCampsInMemory(filter, { page, limit, skip }, null));
  })
);

router.get(
  '/camps/export/fields',
  canRead,
  asyncHandler(async (_req, res) => {
    res.json({ data: { sections: CAMP_EXPORT_SECTIONS } });
  }),
);

router.get(
  '/camps/export/sample',
  canRead,
  asyncHandler(async (req, res) => {
    const columns = resolveExportColumns(parseExportColumnKeys(req.query.columns));
    const headers = campFullExportHeaders(columns);
    const rows = [campFullExportSampleRow(columns)];
    sendCsv(res, 'Camp_Download_Sample.csv', headers, rows);
  }),
);

router.get(
  '/camps/export/templates',
  canRead,
  asyncHandler(async (req, res) => {
    const a = actor(req);
    if (!a.id) {
      res.json({ data: [] });
      return;
    }
    // Creator-scoped: Advanced Export templates are private to the user who saved them.
    const rows = await CampOpsExportTemplate.find({
      isDeleted: false,
      createdById: a.id,
    }).sort('-updatedAt');
    res.json({ data: rows.map(serializeExportTemplate) });
  }),
);

router.post(
  '/camps/export/templates',
  canRequest,
  asyncHandler(async (req, res) => {
    const name = trimStr(req.body?.name);
    const columns = Array.isArray(req.body?.columns)
      ? req.body.columns.map((key) => String(key || '').trim()).filter(Boolean)
      : [];
    const filters = req.body?.filters && typeof req.body.filters === 'object' ? req.body.filters : {};
    const format = parseExportFormat(req.body?.format);
    if (!name) throw new AppError('Template name is required', 400, 'VALIDATION_ERROR');
    if (!columns.length) throw new AppError('Select at least one column', 400, 'VALIDATION_ERROR');
    const a = actor(req);
    const row = await CampOpsExportTemplate.create({
      name,
      columns,
      filters,
      format,
      createdById: a.id,
      createdByEmail: a.email,
    });
    res.status(201).json({ data: serializeExportTemplate(row) });
  }),
);

router.delete(
  '/camps/export/templates/:id',
  canRequest,
  asyncHandler(async (req, res) => {
    const id = trimStr(req.params.id);
    if (!id) throw new AppError('Template not found', 404, 'NOT_FOUND');
    const a = actor(req);
    const row = await CampOpsExportTemplate.findOne({ _id: id, isDeleted: false });
    // Hide other users' templates (404, not 403) and block cross-user delete.
    if (!row || !idsEqual(row.createdById, a.id)) {
      throw new AppError('Template not found', 404, 'NOT_FOUND');
    }
    const before = row.toObject ? row.toObject() : { ...row };
    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'camp_ops_export_templates',
      doc: row,
      before,
      module: 'camp_ops',
      entityType: 'CampOpsExportTemplate',
      action: 'camp_ops.export_template_delete',
    });
    res.json({ data: { ok: true } });
  }),
);

router.post(
  '/camps/export',
  canRead,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const dateFrom = trimStr(body.dateFrom);
    const dateTo = trimStr(body.dateTo);
    if (!dateFrom && !dateTo) {
      throw new AppError('Select a camp date range before exporting', 400, 'VALIDATION_ERROR');
    }
    const filters = body.filters && typeof body.filters === 'object' ? body.filters : {};
    const query = { ...filters, dateFrom, dateTo };
    const columns = parseExportColumnKeys(body.columns);
    if (!columns.length) {
      throw new AppError('Select at least one export column', 400, 'VALIDATION_ERROR');
    }
    const format = parseExportFormat(body.format);
    const result = await fetchCampsForExport(req, query, { scopeCampFilter });
    await sendCampExportResponse(res, result.camps, columns, format, result);
  }),
);

router.get(
  '/camps/export',
  canRead,
  asyncHandler(async (req, res) => {
    // Keep lifecycle / stage filters so export matches the Manage table view.
    const query = { ...req.query };
    delete query.columns;
    delete query.format;
    const result = await fetchCampsForExport(req, query, { scopeCampFilter });
    const columns = parseExportColumnKeys(req.query.columns);
    const format = parseExportFormat(req.query.format);
    await sendCampExportResponse(res, result.camps, columns, format, result);
  }),
);

router.post(
  '/camps/bulk-action',
  canBulkCampAction,
  asyncHandler(async (req, res) => {
    const { ids, action: rawAction } = req.body || {};
    const action = rawAction === 'releaseHold' ? 'unhold' : rawAction;
    if (!Array.isArray(ids) || !ids.length) {
      throw new AppError('Select at least one camp', 400, 'VALIDATION_ERROR');
    }

    const configs = {
      approve: { action: 'approve' },
      reject: { action: 'reject' },
      execute: { action: 'execute' },
      delete: { archive: true, action: 'delete' },
      confirmPayment: { action: 'confirmPayment' },
      hold: { action: 'hold', needRemark: true },
      unhold: { action: 'unhold', needRemark: true },
      submitToFinance: { action: 'submitToFinance' },
      // Financial → Save Changes for Confirmed Payment — Admin / Super Admin only.
      saveFinancialChanges: { action: 'saveFinancialChanges' },
    };
    const config = configs[action];
    if (!config) throw new AppError('Invalid bulk action', 400, 'VALIDATION_ERROR');
    if (!canPerformCampAction(req.user, config.action || action)) {
      if (config.action === 'delete') {
        throw new AppError('Only Super Admin can delete camps', 403, 'FORBIDDEN');
      }
      if (config.action === 'hold' || config.action === 'unhold') {
        throw new AppError('Only Admin or Super Admin can Hold or Unhold payments', 403, 'FORBIDDEN');
      }
      if (config.action === 'saveFinancialChanges') {
        throw new AppError(
          'Only Admin or Super Admin can Save Changes on Payment Confirmed camps',
          403,
          'FORBIDDEN',
        );
      }
      throw new AppError('Insufficient permissions for this bulk action', 403, 'FORBIDDEN');
    }

    const paymentRemark = trimStr(
      req.body?.paymentRemark || req.body?.holdRemark || req.body?.unholdRemark || req.body?.remarks,
    );
    if (config.needRemark && !paymentRemark) {
      throw new AppError(
        action === 'unhold' ? 'Unhold Remark is required' : 'Hold Remark is required',
        400,
        'VALIDATION_ERROR',
      );
    }

    const results = { success: [], failed: [] };
    const a = actor(req);

    let bulkDeletionReason = null;
    if (config.archive) {
      // Map legacy camp reason/remarks into deletionReason, then enforce standard field.
      const legacy = trimStr(req.body?.reason || req.body?.remarks || req.query?.reason);
      if (!trimStr(req.body?.deletionReason) && legacy) {
        req.body = { ...(req.body || {}), deletionReason: legacy };
      }
      const { requireDeletionReason } = await import('../deletion/deletionRemark.js');
      bulkDeletionReason = requireDeletionReason(req);
    }

    for (const id of ids) {
      try {
        const camp = await loadCampForUser(req, String(id));

        const before = camp.toObject();

        if (config.archive) {
          const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
          await commitUserSoftDeletion({
            req,
            collection: 'camp_ops_camps',
            doc: camp,
            before,
            module: 'camp_ops',
            entityType: 'camp_ops_camp',
            action: 'camp_ops.camp_delete',
            deletionReason: bulkDeletionReason,
          });
          results.success.push({ id: camp._id, campId: camp.campId });
          continue;
        }

        camp.lifecycleStage = normalizeLifecycleStage(camp.lifecycleStage, 'request');
        if (config.action === 'approve') {
          const blockers = getRequestStageBlockers(camp);
          if (blockers.length) throw new Error(blockers[0]);
          const { assertCampApproveDeviceReady } = await import('../deviceSchedule/campDeviceCoordinator.js');
          await assertCampApproveDeviceReady(camp);
          camp.approvedById = a.id;
          camp.approvedByEmail = a.email;
          applyConfirmTransition(camp);
        }
        if (config.action === 'reject') {
          assertWorkflowAction(camp, WORKFLOW_ACTIONS.REFUSE);
          const rejectionReason = trimStr(req.body?.rejectionReason || req.body?.remarks);
          if (!rejectionReason) throw new Error('Refusal reason is required');
          camp.status = 'rejected';
          applyRequestReviewTransition(camp, 'reject', { reason: rejectionReason });
          clearCampHcwAssignment(camp);
          recordHcwAssignment(camp, { before, actor: a });
          camp.lifecycleStage = 'request';
          const { finalizeCampTerminalWithDeviceRelease } = await import('../deviceSchedule/campDeviceCoordinator.js');
          await finalizeCampTerminalWithDeviceRelease({
            campPlain: camp.toObject(),
            reason: 'camp_rejected',
            terminalStatus: 'released',
            actor: req.user,
            requestId: req.id,
          });
          const reloaded = await CampOpsCamp.findOne({ _id: camp._id, isDeleted: false });
          if (reloaded) Object.assign(camp, reloaded.toObject());
          results.success.push({ id: camp._id, campId: camp.campId });
          continue;
        }
        if (config.action === 'execute') {
          const { assertCampOperationalDeviceReady } = await import('../deviceSchedule/campDeviceCoordinator.js');
          await assertCampOperationalDeviceReady(camp);
          applyAutoPlannedToExecuted(camp);
          const mappedConsumables = await resolveMappedConsumablesForCamp(camp.clientId, {
            campaignType: camp.campaignType,
            campaignName: camp.campaignName,
          });
          const blockers = getMarkCompleteBlockers(camp, mappedConsumables);
          if (blockers.length) {
            try {
              assertCanMarkCampExecuted(camp);
            } catch (err) {
              throw new Error(err.message || 'Cannot mark camp executed');
            }
            camp.executionStatus = EXECUTION_STATUS.MARKED_EXECUTED;
            camp.status = 'approved';
          } else {
            applyMarkCompleteTransition(camp, mappedConsumables);
            camp.executedById = a.id;
            camp.executedByEmail = a.email;
            camp.executedAt = new Date().toISOString();
            const pricing = await resolveClientMasterPricingForCamp(camp.clientId, {
              campaignType: camp.campaignType,
              campaignName: camp.campaignName,
              clientName: camp.clientName,
            });
            await applyCampBusinessLogicToDocument(camp, pricing);
          }
        }
        if (config.action === 'confirmPayment') {
          await applyFinanceAmountsForPaymentAction(camp, req.body || {});
          applyConfirmPaymentTransition(camp);
        }
        if (config.action === 'hold') {
          assertAdminIfPaymentConfirmed(camp, req);
          await applyFinanceAmountsForPaymentAction(camp, req.body || {});
          applyHoldTransition(camp, paymentRemark);
        }
        if (config.action === 'unhold') {
          await applyFinanceAmountsForPaymentAction(camp, req.body || {});
          applyReleaseHoldTransition(camp, paymentRemark);
        }
        if (config.action === 'saveFinancialChanges') {
          if (!isCampAdmin(req)) {
            throw new Error('Only Admin or Super Admin can Save Changes on Payment Confirmed camps');
          }
          if (!isConfirmedFinancialCamp(camp)) {
            throw new Error('Save Changes bulk only for Financial camps with Confirmed Payment');
          }
          const changed = await saveFinancialChangesLikeForm(camp);
          if (!changed) {
            results.success.push({ id: camp._id, campId: camp.campId, unchanged: true });
            continue;
          }
          await camp.save();
          await audit(req, 'camp_ops.bulk_save_financial', 'camp_ops_camp', camp._id, before, camp.toObject());
          results.success.push({ id: camp._id, campId: camp.campId, unchanged: false });
          continue;
        }
        if (config.action === 'submitToFinance') {
          if (camp.lifecycleStage !== 'financial') {
            throw new Error('Submit to Finance One is only allowed in Financial');
          }
          if (camp.submittedToFinanceAt) {
            throw new Error('This camp payout was already submitted to Finance One');
          }
          const paymentSubmitStatus = normalizePaymentSubmitStatus(camp.paymentSubmitStatus);
          if (paymentSubmitStatus !== 'payment_confirmed') {
            throw new Error('Confirm Payment before submitting to Finance One');
          }
          const hcwContactId = camp.hcwContactId;
          const skipHcwFinanceChecks = camp.status === 'cancelled'
            && isExecutionCancellationForFinance(camp);
          if (!skipHcwFinanceChecks) {
            if (!hcwContactId) {
              throw new Error('Assign a healthcare worker before submitting to Finance');
            }
            const payeeResolved = await resolveCampPayoutPayeeContact(hcwContactId);
            if (!payeeResolved.assignedContact && !String(hcwContactId).startsWith('spe:')) {
              throw new Error('Assigned healthcare worker was not found in Contact Directory');
            }
            if (payeeResolved.payeeIsServiceProvider && !payeeResolved.payeeContact) {
              throw new Error(
                'Service Provider profile is missing in Contact Directory for this assignment',
              );
            }
            const payeeContact = payeeResolved.payeeContact || payeeResolved.assignedContact;
            const payeeLabel = payeeResolved.payeeIsServiceProvider ? 'Service Provider' : 'HCW';
            const hcwBlockers = getHcwFinanceBlockers(payeeContact, { label: payeeLabel });
            if (hcwBlockers.length) {
              throw new Error(
                `Complete ${payeeLabel} profile before Finance submit: ${hcwBlockers.join('; ')}`,
              );
            }
          }
          const now = new Date().toISOString();
          camp.paymentSubmitStatus = paymentSubmitStatus;
          camp.financePaymentStatus = 'under_review';
          camp.submittedToFinanceAt = now;
          camp.submittedToFinanceById = a.id;
          camp.submittedToFinanceByEmail = a.email;
          camp.lifecycleStage = 'financial';
          const expenseResolved = await resolveCampFinanceExpenseMaster();
          camp.expenseCategory = expenseResolved.expenseCategory;
          camp.expenseSubCategory = expenseResolved.expenseSubCategory;
          camp.expenseSubCategoryId = expenseResolved.expenseSubCategoryId;
        }
        syncExecutionCaptureProvenance(camp, before, a);
        await camp.save();
        await audit(req, `camp_ops.bulk_${action}`, 'camp_ops_camp', camp._id, before, camp.toObject());
        results.success.push({ id: camp._id, campId: camp.campId });
      } catch (err) {
        results.failed.push({ id, reason: err.message });
      }
    }

    // One inbox summary for the bulk run — per-camp detail stays in Audit Trail.
    if (action === 'approve' || action === 'reject') {
      await notifyCampBulkSummary({
        action,
        actorId: a.id,
        success: results.success,
        failed: results.failed,
      });
    }

    res.json({
      message: `Bulk ${action} finished`,
      summary: {
        requested: ids.length,
        success: results.success.length,
        failed: results.failed.length,
      },
      results,
    });
  })
);

/**
 * Bulk Financial → Save Changes for all Confirmed Payment camps in scope
 * (optional camp-date range). Same server materialization as opening Edit and saving.
 */
router.post(
  '/camps/bulk-save-confirmed-financial',
  canBulkCampAction,
  asyncHandler(async (req, res) => {
    if (!canSaveFinancialChanges(req.user)) {
      throw new AppError(
        'Only Admin or Super Admin can Save Changes on Payment Confirmed camps',
        403,
        'FORBIDDEN',
      );
    }

    const body = req.body || {};
    const dateFrom = trimStr(body.dateFrom);
    const dateTo = trimStr(body.dateTo);
    const query = {
      lifecycleStage: 'financial',
      ...(dateFrom ? { dateFrom } : {}),
      ...(dateTo ? { dateTo } : {}),
    };
    const filter = await scopeCampFilter(req, buildCampFilter(query));
    filter.paymentSubmitStatus = 'payment_confirmed';
    const scoped = await resolveCampClientScope(req.user);
    if (Array.isArray(scoped) && scoped.length === 0) {
      res.json({
        message: 'No camps in scope',
        summary: { scanned: 0, updated: 0, unchanged: 0, failed: 0 },
        results: { success: [], failed: [] },
      });
      return;
    }

    const MAX_ROWS = 5000;
    const rows = await CampOpsCamp.find(filter).sort('-campDate -createdAt').limit(MAX_ROWS);
    const camps = applyExportProgramScope(rows, scoped);
    const results = { success: [], failed: [] };
    let updated = 0;
    let unchanged = 0;
    const a = actor(req);

    for (const plain of camps) {
      const id = String(plain?._id || plain?.id || '').trim();
      if (!id) continue;
      try {
        const camp = await loadCampForUser(req, id);
        if (!isConfirmedFinancialCamp(camp)) {
          unchanged += 1;
          results.success.push({ id: camp._id, campId: camp.campId, unchanged: true });
          continue;
        }
        const before = camp.toObject();
        const changed = await saveFinancialChangesLikeForm(camp);
        if (!changed) {
          unchanged += 1;
          results.success.push({ id: camp._id, campId: camp.campId, unchanged: true });
          continue;
        }
        await camp.save();
        await audit(
          req,
          'camp_ops.bulk_save_confirmed_financial',
          'camp_ops_camp',
          camp._id,
          before,
          camp.toObject(),
        );
        updated += 1;
        results.success.push({ id: camp._id, campId: camp.campId, unchanged: false });
      } catch (err) {
        results.failed.push({ id, reason: err.message || 'Failed to Save Changes' });
      }
    }

    res.json({
      message: 'Bulk Save Changes finished for Confirmed Payment camps',
      summary: {
        scanned: camps.length,
        updated,
        unchanged,
        failed: results.failed.length,
        actorId: a.id,
      },
      results,
    });
  }),
);

/** What the one-time repairs changed and left, for the admin's own camps. */
router.get(
  '/camps/repairs',
  requireCampAdmin,
  asyncHandler(async (req, res) => {
    const { listCampRepairs } = await import('./campRepairs.js');
    res.set('Cache-Control', 'no-store');
    res.json({ data: await listCampRepairs(req.user) });
  }),
);

router.get(
  '/camps/recovery/inventory',
  requireCampRecover,
  asyncHandler(async (req, res) => {
    const format = String(req.query.format || '').toLowerCase();
    const mode = String(req.query.mode || '').toLowerCase();
    // Manage panel defaults to slim soft-delete inventory. Full forensic scan is
    // reserved for CSV export or explicit mode=full (avoids proxy timeouts).
    const useFull = format === 'csv' || mode === 'full' || mode === 'forensic';
    const inventory = useFull
      ? await buildCampRecoveryInventory()
      : await buildCampRecoveryPanelInventory();
    if (format === 'csv') {
      const csv = recoveryInventoryToCsv(inventory);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="camp-recovery-inventory.csv"');
      return res.send(csv);
    }
    res.json({ data: inventory });
  }),
);

router.post(
  '/camps/restore-batch',
  requireCampRecover,
  asyncHandler(async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const reason = trimStr(req.body?.reason || req.body?.restoreReason);
    const dryRun = req.body?.dryRun === true || req.body?.dryRun === '1';
    if (!reason) {
      throw new AppError('Restore reason is required', 400, 'RESTORE_REASON_REQUIRED');
    }
    const a = actor(req);
    const result = await createRestoreBatch({
      ids,
      reason,
      actorId: a.id,
      dryRun,
    });
    if (!dryRun) {
      for (const row of result.results || []) {
        if (!row.ok || !row.restored || !row.after) continue;
        await audit(
          req,
          'camp_ops.camp_restore',
          'camp_ops_camp',
          row.id,
          row.before || null,
          row.after,
          { reason },
        );
      }
    }
    res.json({
      data: {
        batchId: result.batchId,
        dryRun: result.dryRun,
        results: result.results,
        restoredIds: result.restoredIds,
      },
    });
  }),
);

router.post(
  '/camps/restore-batch/:batchId/rollback',
  requireCampRecover,
  asyncHandler(async (req, res) => {
    const a = actor(req);
    const reason = trimStr(req.body?.reason) || `rollback:${req.params.batchId}`;
    const result = await rollbackRestoreBatch(req.params.batchId, {
      actorId: a.id,
      reason,
    });
    res.json({ data: result });
  }),
);

router.post(
  '/camps/recovery/rehydrate',
  requireCampRecover,
  asyncHandler(async (req, res) => {
    const apply = req.body?.apply === true || req.body?.apply === '1';
    const dryRun = !apply || req.body?.dryRun === true;
    if (apply && String(process.env.TYLO_CAMP_REHYDRATE || '') !== '1') {
      throw new AppError(
        'Rehydrate apply is gated. Set TYLO_CAMP_REHYDRATE=1 on the server after dry-run review.',
        403,
        'REHYDRATE_GATED',
      );
    }
    const campIds = Array.isArray(req.body?.campIds) ? req.body.campIds : null;
    const a = actor(req);
    const result = await rehydrateHistoricalCamps({
      dryRun,
      apply,
      actorId: a.id,
      campIds,
    });
    res.json({ data: result });
  }),
);

/**
 * Reconnect stale In/Out selfie URLs to existing camp-ops GS masters (disk/R2).
 * Super Admin only. Default dry-run; pass { apply: true } to persist.
 * Saves in parallel batches; one summary audit (not per-camp) for speed at scale.
 */
router.post(
  '/camps/recovery/heal-selfies',
  requireCampRecover,
  asyncHandler(async (req, res) => {
    const apply = req.body?.apply === true || req.body?.apply === '1';
    const limitRaw = Number(req.body?.limit ?? req.query?.limit ?? 5000);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.floor(limitRaw)), 10000) : 5000;
    const skipRaw = Number(req.body?.skip ?? req.query?.skip ?? 0);
    const skip = Number.isFinite(skipRaw) ? Math.max(0, Math.floor(skipRaw)) : 0;
    const campIdFilter = Array.isArray(req.body?.campIds)
      ? req.body.campIds.map((id) => trimStr(id)).filter(Boolean)
      : [];

    const filter = { isDeleted: false };
    if (campIdFilter.length) filter.campId = { $in: campIdFilter };

    const camps = await CampOpsCamp.find(filter)
      .select([
        '_id',
        'campId',
        'inTimeSelfieUrl',
        'outTimeSelfieUrl',
        'executionDocuments',
        'isDeleted',
      ].join(' '))
      .skip(skip)
      .limit(limit);

    const healed = [];
    const toPersist = [];
    let unchangedCount = 0;
    for (const camp of camps || []) {
      const beforeIn = String(camp.inTimeSelfieUrl || '').trim();
      const beforeOut = String(camp.outTimeSelfieUrl || '').trim();
      const plain = camp?.toObject ? camp.toObject() : { ...camp };
      const result = await healCampSelfieRefs(plain);
      if (!result.changed) {
        unchangedCount += 1;
        continue;
      }
      healed.push({
        campId: plain.campId || String(plain._id),
        before: { inTimeSelfieUrl: beforeIn, outTimeSelfieUrl: beforeOut },
        after: {
          inTimeSelfieUrl: result.inTimeSelfieUrl,
          outTimeSelfieUrl: result.outTimeSelfieUrl,
        },
      });
      if (apply) {
        toPersist.push({
          id: plain._id,
          patch: {
            inTimeSelfieUrl: result.inTimeSelfieUrl,
            outTimeSelfieUrl: result.outTimeSelfieUrl,
            ...(Array.isArray(plain.executionDocuments)
              ? { executionDocuments: plain.executionDocuments }
              : {}),
          },
        });
      }
    }

    if (apply && toPersist.length) {
      const batchSize = 25;
      for (let i = 0; i < toPersist.length; i += batchSize) {
        const batch = toPersist.slice(i, i + batchSize);
        await Promise.all(
          batch.map((row) => CampOpsCamp.updateOne({ _id: row.id }, { $set: row.patch })),
        );
      }
      await audit(req, 'camp_ops.selfie_heal', 'camp_ops_camp', 'bulk', null, {
        healedCount: healed.length,
        skip,
        limit,
        sampleCampIds: healed.slice(0, 20).map((h) => h.campId),
      });
    }

    res.json({
      data: {
        apply,
        skip,
        scanned: (camps || []).length,
        healedCount: healed.length,
        unchangedCount,
        healed: healed.slice(0, 50),
      },
    });
  }),
);

router.post(
  '/camps/:id/restore',
  requireCampRecover,
  asyncHandler(async (req, res) => {
    const reason = trimStr(req.body?.reason || req.body?.restoreReason);
    if (!reason) {
      throw new AppError('Restore reason is required', 400, 'RESTORE_REASON_REQUIRED');
    }
    const a = actor(req);
    let result;
    try {
      result = await restoreCampById(req.params.id, { actorId: a.id, reason });
    } catch (err) {
      if (err.code === 'NOT_FOUND') throw new AppError('Camp not found', 404, 'NOT_FOUND');
      if (err.code === 'RESTORE_REASON_REQUIRED') {
        throw new AppError(err.message, 400, err.code);
      }
      throw err;
    }
    if (result.restored) {
      await audit(
        req,
        'camp_ops.camp_restore',
        'camp_ops_camp',
        result.camp._id,
        result.before,
        result.after,
        { reason },
      );
    }
    res.json({
      data: await enrichCamp(result.camp),
      meta: { restored: result.restored, alreadyLive: result.alreadyLive },
    });
  }),
);

router.get(
  '/camps/:id',
  canRead,
  asyncHandler(async (req, res) => {
    const allowDeleted =
      canRecoverCamps(req.user) &&
      (req.query.deleted === '1' ||
        req.query.deleted === 'true' ||
        req.query.includeDeleted === '1' ||
        req.query.includeDeleted === 'true');
    const camp = await loadCampForUser(req, req.params.id, { allowDeleted });
    if (camp.isDeleted === true) {
      // Trash inspect: Super Admin only (gated via allowDeleted / canRecoverCamps).
      return res.json({ data: await enrichCamp(camp) });
    }
    let campChanged = false;
    if (promoteAssignedCampToExecutionIfDue(camp)) {
      campChanged = true;
    }
    if (
      camp.status === 'cancelled'
      && isExecutionCancellationForFinance(camp)
      && normalizeLifecycleStage(camp.lifecycleStage, 'request') !== 'financial'
    ) {
      const closureStatus = resolveCancelledClosureExecutionStatus(camp);
      if (closureStatus && camp.executionStatus !== closureStatus) {
        camp.executionStatus = closureStatus;
        campChanged = true;
      }
      camp.lifecycleStage = 'financial';
      campChanged = true;
    }
    if (campChanged) {
      await camp.save();
    }
    const overdue = await persistRequestReviewOverdue(camp);
    if (overdue.becameOverdue) {
      await notifyCampWorkflow({ camp, action: 'review_overdue', actorId: null });
    }
    const enriched = await enrichCamp(camp);
    if (enriched.isOverdue && camp.status === 'approved' && !camp.executionOverdueNotifiedAt) {
      camp.executionOverdueNotifiedAt = new Date().toISOString();
      await camp.save();
      // Without this, the first save from this page is refused as "changed elsewhere".
      enriched.updatedAt = camp.updatedAt;
      await notifyCampWorkflow({ camp, action: 'execution_overdue', actorId: null });
    }
    res.json({ data: enriched });
  })
);

router.post(
  '/camps/:id/execution-documents/presign',
  canRequest,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    if (!canEditLifecycleStage(camp, 'execution', { isAdmin: isCampAdmin(req) })) {
      throw new AppError('Cannot upload execution documents for this camp', 400, 'VALIDATION_ERROR');
    }
    const docType = trimStr(req.body?.docType) || 'other';
    if (!EXECUTION_DOC_TYPES.includes(docType)) {
      throw new AppError('Invalid execution document type', 400, 'VALIDATION_ERROR');
    }
    const files = Array.isArray(req.body?.files) ? req.body.files : [];
    const result = await presignExecutionDocumentUploads({ camp, docType, files });
    res.json({ data: result });
  }),
);

router.post(
  '/camps/:id/execution-documents/confirm',
  canRequest,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    if (!canEditLifecycleStage(camp, 'execution', { isAdmin: isCampAdmin(req) })) {
      throw new AppError('Cannot upload execution documents for this camp', 400, 'VALIDATION_ERROR');
    }
    const docType = trimStr(req.body?.docType) || 'other';
    const docNote = trimStr(req.body?.docNote);
    if (!EXECUTION_DOC_TYPES.includes(docType)) {
      throw new AppError('Invalid execution document type', 400, 'VALIDATION_ERROR');
    }
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    logMemory('route:exec-doc-confirm:start', { docType, count: items.length });

    const before = camp.toObject();
    const { added } = await confirmExecutionDocumentUploads({
      camp,
      docType,
      docNote,
      items,
    });

    const existing = Array.isArray(camp.executionDocuments) ? camp.executionDocuments : [];
    camp.executionDocuments = [...existing, ...added];
    if (isGpsSelfieDocType(docType)) {
      const selfie = added[added.length - 1];
      if (selfie?.url) {
        if (docType === 'gps_selfie_out') camp.outTimeSelfieUrl = selfie.url;
        else camp.inTimeSelfieUrl = selfie.url;
        camp.lifecycleStage = camp.lifecycleStage || 'execution';
        recordSelfieReceipt(camp, { docType, source: 'staff', actor: actor(req) });
      }
    }
    await camp.save();
    await audit(req, 'camp_ops.execution_docs', 'camp_ops_camp', camp._id, before, camp.toObject());
    logMemory('route:exec-doc-confirm:done', { docType, count: added.length });
    res.json({ data: await enrichCamp(camp) });
  }),
);

router.post(
  '/camps/:id/execution-documents',
  canRequest,
  attachCampUploadLimit,
  campDocUpload.array('documents', EXEC_DOC_MAX_FILES_PER_REQUEST),
  requireSafeUploads(UPLOAD_RULES.anySafe),
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    if (!canEditLifecycleStage(camp, 'execution', { isAdmin: isCampAdmin(req) })) {
      throw new AppError('Cannot upload execution documents for this camp', 400, 'VALIDATION_ERROR');
    }

    const docType = trimStr(req.body?.docType) || 'other';
    const docNote = trimStr(req.body?.docNote);
    if (!EXECUTION_DOC_TYPES.includes(docType)) {
      throw new AppError('Invalid execution document type', 400, 'VALIDATION_ERROR');
    }
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) throw new AppError('Select at least one file', 400, 'VALIDATION_ERROR');
    if (isGpsSelfieDocType(docType)) {
      const invalid = files.find((file) => !String(file.mimetype || '').startsWith('image/'));
      if (invalid) {
        throw new AppError('GPS Selfie must be an image file', 400, 'VALIDATION_ERROR');
      }
    }

    logMemory('route:exec-doc-multipart:start', { docType, count: files.length });
    try {
      await finalizeExecutionDocumentUploads(req, { docType });
    } catch (err) {
      if (err instanceof AppError) throw err;
      const code = err?.code || 'UPLOAD_OPTIMIZE_FAILED';
      const status = err?.status || 500;
      throw new AppError(
        err?.message || 'Could not process the uploaded file. Try a smaller image.',
        status,
        code,
      );
    }

    const before = camp.toObject();
    const existing = Array.isArray(camp.executionDocuments) ? camp.executionDocuments : [];
    const uploadedAt = new Date().toISOString();
    const usedNames = existing.flatMap((doc) => [doc.fileName, doc.storedName]).filter(Boolean);
    const added = [];

    for (const [index, file] of files.entries()) {
      // Use post-optimize filename so display/stored names get .webp / .pdf
      const { fileName: displayName, storedName } = buildExecutionDocumentFileName({
        doctorName: camp.doctorName,
        docType,
        originalName: file.filename || file.originalname,
        existingNames: usedNames,
        index,
        campScope: camp.campId || camp._id,
        isTaken: ({ storedName: candidate }) => {
          const finalPath = path.join(campUploadRoot, candidate);
          if (!fs.existsSync(finalPath)) return false;
          const owned = existing.some(
            (doc) => doc.storedName === candidate || doc.fileName === candidate,
          );
          // Owned → replace below. Orphaned/foreign → bump name.
          return !owned;
        },
      });
      usedNames.push(displayName, storedName);

      const tempPath = path.join(campUploadRoot, file.filename);
      const finalPath = path.join(campUploadRoot, storedName);
      try {
        if (tempPath !== finalPath) {
          if (fs.existsSync(finalPath)) {
            // Only replace a file already owned by this camp's document set.
            const owned = existing.some((doc) => doc.storedName === storedName || doc.fileName === storedName);
            if (!owned) {
              throw new AppError(
                `Execution document name conflict for ${displayName}`,
                409,
                'UPLOAD_NAME_CONFLICT',
              );
            }
            fs.unlinkSync(finalPath);
          }
        }
        // Await PutObject + HeadObject verify so HTTP success means the file is in R2
        // (not merely local). Retries live inside renameLocalUpload / putLocalMasterToR2.
        await renameLocalUpload(tempPath, finalPath, {
          contentType: file.mimetype,
          deferR2: false,
          originalName: displayName,
        });
      } catch (err) {
        if (err instanceof AppError) throw err;
        console.error(
          `[camp-ops] execution-doc R2 persist failed camp=${camp.campId || camp._id} file=${storedName}:`,
          err?.message || err,
        );
        throw new AppError(
          `Could not store execution document “${displayName}” in cloud storage. Please try again.`,
          502,
          'UPLOAD_R2_FAILED',
        );
      }

      added.push({
        id: storedName,
        fileName: displayName,
        storedName,
        originalFileName: file.originalname,
        docType,
        ...(docNote ? { docNote } : {}),
        mimeType: file.mimetype,
        fileSize: file.size,
        url: `/uploads/camp-ops/${storedName}`,
        uploadedAt,
        storageStatus: 'ready',
      });
    }

    camp.executionDocuments = [...existing, ...added];

    if (isGpsSelfieDocType(docType)) {
      const selfie = added[added.length - 1];
      if (selfie?.url) {
        if (docType === 'gps_selfie_out') camp.outTimeSelfieUrl = selfie.url;
        else camp.inTimeSelfieUrl = selfie.url;
        camp.lifecycleStage = camp.lifecycleStage || 'execution';
        recordSelfieReceipt(camp, { docType, source: 'staff', actor: actor(req) });
      }
    }

    await camp.save();
    await audit(req, 'camp_ops.execution_docs', 'camp_ops_camp', camp._id, before, camp.toObject());
    res.json({ data: await enrichCamp(camp) });
  })
);

router.delete(
  '/camps/:id/execution-documents/:fileId',
  canRequest,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    if (!canEditLifecycleStage(camp, 'execution', { isAdmin: isCampAdmin(req) })) {
      throw new AppError('Cannot remove execution documents for this camp', 400, 'VALIDATION_ERROR');
    }

    const fileId = String(req.params.fileId || '').trim();
    if (!fileId) throw new AppError('Document id required', 400, 'VALIDATION_ERROR');

    const existing = Array.isArray(camp.executionDocuments) ? camp.executionDocuments : [];
    const idx = existing.findIndex(
      (doc) =>
        String(doc.id || '') === fileId
        || String(doc.storedName || '') === fileId
        || String(doc.fileName || '') === fileId,
    );
    if (idx < 0) throw new AppError('Execution document not found', 404, 'NOT_FOUND');

    const before = camp.toObject();
    const [removed] = existing.splice(idx, 1);
    camp.executionDocuments = existing;

    const removedType = String(removed?.docType || '').toLowerCase();
    if (removedType === 'gps_selfie' || removedType === 'gps_selfie_out') {
      const remainingSelfie = existing.find(
        (doc) => String(doc.docType || '').toLowerCase() === removedType,
      );
      const urlKey = removedType === 'gps_selfie_out' ? 'outTimeSelfieUrl' : 'inTimeSelfieUrl';
      if (remainingSelfie?.url) {
        camp[urlKey] = remainingSelfie.url;
      } else if (
        !camp[urlKey]
        || camp[urlKey] === removed?.url
        || (removed?.storedName && String(camp[urlKey]).includes(String(removed.storedName)))
      ) {
        camp[urlKey] = '';
      }
    }

    await camp.save();
    if (removed?.storedName) {
      await deleteLocalUpload(path.join(campUploadRoot, removed.storedName));
    }
    await audit(req, 'camp_ops.execution_docs_delete', 'camp_ops_camp', camp._id, before, camp.toObject());
    res.json({ data: await enrichCamp(camp) });
  })
);

/** Mint a camp-specific secure link for the mobile executor form (does not Mark Complete). */
router.post(
  '/camps/:id/execution-link',
  canRequest,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    if (!canMintExecutionActivityLink(camp)) {
      if (String(camp.executorFormStatus || '') === 'submitted') {
        throw new AppError('Executor form already submitted for this camp', 409, 'LINK_SUBMITTED');
      }
      throw new AppError(
        'Activity form link is available once the camp is assigned',
        400,
        'VALIDATION_ERROR',
      );
    }
    const a = actor(req);
    const { url, path: linkPath, expiresAt, token, reused } = await createOrRefreshExecutionInvite(camp, a);
    await audit(req, 'camp_ops.execution_link_mint', 'camp_ops_camp', camp._id, null, {
      campId: camp.campId,
      expiresAt,
      reusedExistingLink: Boolean(reused),
    });
    res.json({
      data: {
        url,
        path: linkPath,
        expiresAt,
        // Same token is handed back on re-copy while the link is live.
        token,
        reused: Boolean(reused),
        executorFormStatus: camp.executorFormStatus || '',
      },
    });
  }),
);

/** Unlock an Activity Form the HCW already submitted, with a reason. */
router.post(
  '/camps/:id/execution-form/reopen',
  canRequest,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    if (!canEditLifecycleStage(camp, 'execution', { isAdmin: isCampAdmin(req) })) {
      throw new AppError('The Activity Form of this camp cannot be reopened', 400, 'VALIDATION_ERROR');
    }
    const before = camp.toObject();
    const { sameLink } = await reopenActivityForm(camp, { reason: req.body?.reason, actor: actor(req) });
    await audit(req, 'camp_ops.execution_form_reopen', 'camp_ops_camp', camp._id, before, camp.toObject());
    res.json({ data: { camp: await enrichCamp(camp), sameLink } });
  }),
);

/** Consent and patient counts from the HCW link. No patient details. */
router.get(
  '/camps/:id/consent-summary',
  canRead,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    res.json({ data: await staffConsentSummary(camp) });
  }),
);

/** Each Admin gets the doctors of the camps they may see. */
const requireDoctorConsents = requireCampAuth(
  isCampAdminWithAccess,
  'Only Admin or Super Admin can see doctor consents',
);

/** Doctor name, contact number, state and date of consent. Every view and download is logged. */
router.get('/doctor-consents', requireDoctorConsents, asyncHandler(async (req, res) => {
  const rows = await doctorConsentList(await resolveScopedCampPredicate(req));
  await audit(req, 'camp_ops.doctor_consents_view', 'camp_ops_consent', null, null, { consents: rows.length });
  res.set('Cache-Control', 'no-store');
  res.json({ data: rows });
}));

/** The rows ticked or found on screen, sent as a POST; null for everything. */
function exportIds(req) {
  const ids = req.body?.ids;
  if (ids == null) return null;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_EXPORT_ROWS || ids.some((id) => typeof id !== 'string')) {
    throw new AppError('Choose the rows to export', 400, 'VALIDATION_ERROR');
  }
  return ids;
}

const exportDoctorConsents = asyncHandler(async (req, res) => {
  const { headers, rows } = await doctorConsentExport(exportIds(req), await resolveScopedCampPredicate(req));
  await audit(req, 'camp_ops.doctor_consents_export', 'camp_ops_consent', null, null, { consents: rows.length });
  res.set('Cache-Control', 'no-store');
  sendExcel(res, 'Doctor_Consents.xlsx', headers, rows, { sheetName: 'Doctor Consents' });
});
router.get('/doctor-consents/export', requireDoctorConsents, exportDoctorConsents);
router.post('/doctor-consents/export', requireDoctorConsents, exportDoctorConsents);

/** The doctor told the camp team to stop their yearly consent. */
router.post(
  '/camps/:id/yearly-consent/stop',
  requireCampAdmin,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    await staffStopYearlyConsent(camp);
    await audit(req, 'camp_ops.consent_withdrawn', 'camp_ops_camp', camp._id, null, { campId: camp.campId, role: 'doctor' });
    res.json({ data: await staffConsentSummary(camp) });
  }),
);

/** Patient-level health data: Admin and Super Admin only, and every view is logged. */
router.get(
  '/camps/:id/patients',
  requireCampAdmin,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    const patients = await staffPatientList(camp);
    await audit(req, 'camp_ops.patients_view', 'camp_ops_camp', camp._id, null, { campId: camp.campId, patients: patients.length });
    res.set('Cache-Control', 'no-store');
    res.json({ data: patients });
  }),
);

/** One camp's tested patients as Excel. Same access as the list, and every download is logged. */
router.get(
  '/camps/:id/patients/export',
  requireCampAdmin,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    const { headers, rows } = await patientExport([camp]);
    await audit(req, 'camp_ops.patients_export', 'camp_ops_camp', camp._id, null, { campId: camp.campId, patients: rows.length });
    res.set('Cache-Control', 'no-store');
    sendExcel(res, `Patients_${camp.campId || 'Camp'}.xlsx`, headers, rows, { sheetName: 'Patients' });
  }),
);

router.get(
  '/camps/:id/execution-link',
  canRequest,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    const invite = await CampOpsExecutionInvite.findOne({
      campRefId: camp._id,
      status: { $in: ['PENDING', 'SUBMITTED'] },
    });
    const campExpiresAt = resolveExecutionInviteExpiresAt(camp);
    const effectiveExpiresAt = campExpiresAt?.toISOString?.() || invite?.expiresAt || null;
    res.json({
      data: {
        executorFormStatus: camp.executorFormStatus || '',
        executorSubmittedAt: camp.executorSubmittedAt || null,
        invite: invite
          ? {
            status: invite.status,
            expiresAt: effectiveExpiresAt,
            submittedAt: invite.submittedAt,
            // Raw token is not recoverable after mint.
            hasActiveLink: invite.status === 'PENDING'
              && !isExecutionInviteExpiredForCamp(camp),
          }
          : null,
      },
    });
  }),
);

router.post(
  '/camps',
  canRequest,
  asyncHandler(async (req, res) => {
    const client = await resolveClientFromBody(req.body, { allowCreate: false });
    if (!client && !trimStr(req.body.clientName)) {
      throw new AppError('Client is required', 400, 'VALIDATION_ERROR');
    }
    let resolved = client;
    if (!resolved) {
      resolved = await resolveClientFromBody(req.body, { allowCreate: true });
    }
    if (!resolved) throw new AppError('Client not found', 404, 'NOT_FOUND');

    assertRawDoctorName(req.body);
    let pricing = null;
    try {
      pricing = await resolveClientMasterPricingForCamp(resolved._id, {
        campaignType: req.body.campaignType,
        campaignName: req.body.campaignName,
        clientName: resolved.name,
      });
    } catch {
      pricing = null;
    }
    const payload = campPayloadFromBody(req.body, null, resolved, { pricing });
    try {
      assertRequestStageComplete({ ...payload, clientId: resolved._id, clientName: resolved.name });
    } catch (err) {
      throw new AppError(err.message || 'Complete all request stage fields', 400, 'VALIDATION_ERROR');
    }

    assertHistoricalCampDatesAllowed(req.user, req.permissions, {
      campDate: payload.campDate,
      requestDate: payload.requestDate,
    });
    assertRequestDateNotFuture(payload.requestDate);
    await assertClientIdAccess(req.user, resolved._id);

    const tracking = captureSubmissionTracking();
    const a = actor(req);
    let camp;
    try {
      camp = await createCampEnsuringNoDuplicate(CampOpsCamp, {
        ...payload,
        campId: await generateCampId(payload.campDate),
        status: 'pending_review',
        lifecycleStage: 'request',
        requestDate: payload.requestDate || localTodayIso(),
        createdById: a.id,
        createdByEmail: a.email,
        requestReviewStatus: 'review_pending',
        ...tracking,
      }, {
        client: resolved,
        row: {
          clientName: resolved.name,
          doctorName: req.body.doctorName,
          campaignType: req.body.campaignType,
          campDate: req.body.campDate,
          startTime: req.body.startTime,
        },
      });
    } catch (err) {
      if (err instanceof CampDuplicateError) {
        throw new AppError(err.message, 409, 'DUPLICATE_CAMP');
      }
      throw err;
    }

    await audit(req, 'camp_ops.create', 'camp_ops_camp', camp._id, null, camp.toObject());
    await notifyCampWorkflow({ camp, action: 'create', actorId: a.id });
    res.status(201).json({ data: await enrichCamp(camp) });
  })
);

router.put(
  '/camps/:id',
  canRequest,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);

    // Optimistic concurrency — reject stale tabs before any merge.
    try {
      assertEntityNotStale(camp, req.body, 'Camp');
    } catch (err) {
      if (err?.code === 'STALE_UPDATE' || err?.status === 409) {
        throw new AppError(err.message || 'Camp was changed elsewhere', 409, 'STALE_UPDATE');
      }
      throw err;
    }

    // Normalize dirty title-cased stages from older saves before edit checks.
    camp.lifecycleStage = normalizeLifecycleStage(camp.lifecycleStage, 'request');
    assertAdminIfPaymentConfirmed(camp, req);
    const stage = normalizeLifecycleStage(
      trimStr(req.body.editingStage)
      || trimStr(req.body.lifecycleStage)
        || camp.lifecycleStage,
      'request',
    );
    const admin = isCampAdmin(req);
    const fullStageEdit = canEditLifecycleStage(camp, stage, { isAdmin: admin });
    // Cancelled by Tylo/Client: any Tylo One user may save Other Payouts until Payment Confirmed.
    // Full-record edit stays Admin / Super Admin only via canEditCampRecord.
    const cancelledOtherPayoutsOnly = !fullStageEdit
      && canSaveCancelledOtherPayouts(camp, stage);
    if (!canEditCampRecord(req.user, camp) && !cancelledOtherPayoutsOnly) {
      throw new AppError(
        'Cancelled camps are locked. Only Admin or Super Admin can override full edit; Users may still update Other Payouts until Payment Confirmed.',
        403,
        'FORBIDDEN',
      );
    }
    if (!fullStageEdit && !cancelledOtherPayoutsOnly) {
      throw new AppError(`Cannot edit ${stage} stage for this camp`, 400, 'VALIDATION_ERROR');
    }

    // Other Payouts-only path: update otherExpenses on Cancelled by Tylo/Client.
    // Narrow the body so assignment/execution/revenue fields cannot ride along.
    const requestBody = cancelledOtherPayoutsOnly
      ? {
        otherExpenses: req.body?.otherExpenses,
        editingStage: 'financial',
        lifecycleOnly: true,
        expectedUpdatedAt: req.body?.expectedUpdatedAt,
      }
      : req.body;
    const lifecycleOnly = requestBody.lifecycleOnly === true;

    const before = camp.toObject();
    let client = null;
    if (!lifecycleOnly && (requestBody.clientId !== undefined || requestBody.client !== undefined || requestBody.clientName)) {
      client = await resolveClientFromBody(requestBody, { allowCreate: false });
      if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
      await assertClientIdAccess(req.user, client._id);
    }

    if (!lifecycleOnly && stage === 'request') {
      assertRawDoctorName(requestBody);
    }
    const pricingClientId = client?._id || camp.clientId;
    const pricing = await resolveClientMasterPricingForCamp(pricingClientId, {
      campaignType: requestBody.campaignType ?? camp.campaignType,
      campaignName: requestBody.campaignName ?? camp.campaignName,
      clientName: client?.name || camp.clientName,
    });
    const payload = campPayloadFromBody(requestBody, camp, client, {
      pricing,
      allowExplicitExecutionStatus: admin && fullStageEdit,
    });
    const executionOnlyKeys = [
      'executionStatus', 'chargeableStatus', 'anyEscalation', 'inTime', 'outTime', 'kmRoundTrip',
      'kmRoundTripSource', 'kmRoundTripManualReason', 'kmRoundTripEstimateStatus', 'kmRoundTripEstimateKey',
      'punctuality',
      'attire', 'labCoat', 'patientsCount', 'rxCount', 'cancellationReason', 'actualPatients',
    ];
    if (stage === 'request' || stage === 'assignment') {
      executionOnlyKeys.forEach((key) => { delete payload[key]; });
    }
    // Non-request stages must never rewrite duplicate identity fields.
    // The full form may still post request fields with defaulted start time / shifted dates
    // and false-positive the duplicate check (c9b9993 + follow-up).
    // Admin super-access may persist camp date / request date / expected patients from any stage.
    if (!admin && (lifecycleOnly || stage !== 'request')) {
      DUPLICATE_IDENTITY_FIELDS.forEach((key) => { delete payload[key]; });
      REQUEST_STAGE_PRESERVE_FIELDS.forEach((key) => { delete payload[key]; });
      ['startTimeMissing', 'campDateUnconfirmed', 'campDateConfirmedAt'].forEach((key) => { delete payload[key]; });
    }
    // paymentSubmitStatus / financePaymentStatus are never free-select via Camp PUT:
    // Confirm Payment / Hold / Release Hold endpoints + Finance One Payment Done only.
    delete payload.paymentSubmitStatus;
    delete payload.financePaymentStatus;
    delete payload.submittedToFinanceAt;
    delete payload.submittedToFinanceById;
    delete payload.submittedToFinanceByEmail;
    delete payload.paidAmount;
    delete payload.transactionId;
    delete payload.financeProcessedAt;
    delete payload.financeProcessedById;
    delete payload.financeProcessedByEmail;
    delete payload.financePaymentIdempotencyKey;
    if (stage !== 'financial') {
      delete payload.paymentRemark;
      // Execution / assignment saves must not overwrite finance amounts with form zeros.
      [
        'campRevenue', 'travelRevenue', 'overtimeRevenue', 'otherRevenue',
        'campAmount', 'travelling', 'overtimeExpense', 'otherExpenses',
        'totalRevenue', 'totalPayout', 'netContribution', 'balance',
      ].forEach((key) => { delete payload[key]; });
    }

    const clearKeys = resolveClearKeys(requestBody, {
      clearExecutionDocuments: 'executionDocuments',
      clearConsumablesUsed: 'consumablesUsed',
    });
    // Accidental empty arrays from full-form Save must not wipe — omit unless explicit clear.
    if (Array.isArray(payload.executionDocuments) && payload.executionDocuments.length === 0
      && !clearKeys.includes('executionDocuments')) {
      delete payload.executionDocuments;
    }
    if (Array.isArray(payload.consumablesUsed) && payload.consumablesUsed.length === 0
      && !clearKeys.includes('consumablesUsed')) {
      delete payload.consumablesUsed;
    }
    if (clearKeys.includes('executionDocuments')) {
      payload.executionDocuments = [];
    }
    if (clearKeys.includes('consumablesUsed')) {
      payload.consumablesUsed = [];
    }

    if (stage === 'request' || !lifecycleOnly) {
      assertHistoricalCampDatesAllowed(
        req.user,
        req.permissions,
        {
          campDate: payload.campDate ?? camp.campDate,
          requestDate: payload.requestDate ?? camp.requestDate,
        },
        { existing: camp },
      );
      assertRequestDateNotFuture(payload.requestDate ?? camp.requestDate);
    }

    // Client may still send markComplete; Financial advance is decided after field checks.
    const markCompleteIntent = stage === 'execution' && (
      requestBody?.markComplete === true
      || requestBody?.markComplete === 'true'
    );
    if (stage === 'execution') {
      // Do not trust client lifecycle/status to jump to Financial — server auto-advances when ready.
      // Admin may keep Camp Completed / Planned / Cancelled when correcting a later-stage camp.
      if (
        !admin
        && normalizeExecutionStatus(payload.executionStatus) === EXECUTION_STATUS.CAMP_COMPLETED
      ) {
        payload.executionStatus = EXECUTION_STATUS.MARKED_EXECUTED;
      }
      if (normalizeLifecycleStage(payload.lifecycleStage, '') === 'financial') {
        delete payload.lifecycleStage;
      }
    }

    assignPreservingExisting(camp, payload, clearKeys.length ? { clearKeys } : undefined);

    if (!lifecycleOnly || stage === 'request') {
      try {
        assertRequestStageComplete(camp);
        camp.requestIncomplete = false;
      } catch (err) {
        if (camp.requestIncomplete) {
          camp.requestIncomplete = true;
        } else {
          throw new AppError(err.message || 'Complete all request stage fields', 400, 'VALIDATION_ERROR');
        }
      }
      if (camp.requestReviewStatus === 'information_requested' && camp.status === 'pending_review') {
        applyRequestReviewTransition(camp, 'submit');
        // Do not restart the 6-working-hour review timer.
        Object.assign(camp, preserveOrCaptureSubmissionTracking(camp));
      }
    }

    if (
      stage === 'assignment'
      && (
        camp.status === 'approved'
        || camp.status === 'executed'
        || (admin && camp.status === 'cancelled')
      )
    ) {
      try {
        // Prefer requestBody so Change HCW denormalized fields always sync for exports.
        applyAssignmentStageOutcome(camp, requestBody);
      } catch (err) {
        throw new AppError(err.message || 'Invalid assignment', 400, 'VALIDATION_ERROR');
      }
      if (camp.status === 'rejected') {
        assertMayCloseCamp(req, before);
        recordHcwAssignment(camp, { before, actor: actor(req) });
        const { finalizeCampTerminalWithDeviceRelease } = await import('../deviceSchedule/campDeviceCoordinator.js');
        await finalizeCampTerminalWithDeviceRelease({
          campPlain: camp.toObject(),
          reason: 'camp_assignment_refused',
          terminalStatus: 'released',
          actor: req.user,
          requestId: req.id,
        });
        const reloaded = await CampOpsCamp.findOne({ _id: camp._id, isDeleted: false });
        if (reloaded) Object.assign(camp, reloaded.toObject());
        await audit(req, 'camp_ops.update', 'camp_ops_camp', camp._id, before, camp.toObject());
        return res.json({ data: await enrichCamp(camp) });
      }
      if (
        normalizeLifecycleStage(before.lifecycleStage, 'request') !== 'execution'
        && normalizeLifecycleStage(camp.lifecycleStage, 'request') === 'execution'
      ) {
        const { assertCampOperationalDeviceReady } = await import('../deviceSchedule/campDeviceCoordinator.js');
        await assertCampOperationalDeviceReady(camp);
      }
    }

    // A new date or time keeps the HCW; this check catches a clash with their other camps.
    // Same HCW, same date: recommend ≥ 30m after previous camp ends (soft warning).
    const gapOverrideWasPending = Boolean(before.hcwGapOverridePendingApproval);
    let gapOverrideJustRaised = false;
    if (
      camp.assignmentDecision === 'assign'
      && trimStr(camp.hcwContactId)
      && !['cancelled', 'rejected'].includes(trimStr(camp.status))
    ) {
      const allowGapOverride = req.body?.hcwGapOverrideAcknowledged === true
        || req.body?.hcwGapOverrideAcknowledged === 'true'
        || req.body?.hcwGapOverrideAcknowledged === 1
        || req.body?.hcwGapOverrideAcknowledged === '1';
      try {
        const gapResult = await assertHcwAssignmentGap(camp, { allowOverride: allowGapOverride });
        if (gapResult?.overridden) {
          camp.hcwGapOverridePendingApproval = true;
          camp.hcwGapOverrideAcknowledgedAt = new Date().toISOString();
          gapOverrideJustRaised = !gapOverrideWasPending;
        } else {
          camp.hcwGapOverridePendingApproval = false;
          camp.hcwGapOverrideAcknowledgedAt = null;
        }
      } catch (err) {
        throw new AppError(
          err.message || 'HCW schedule gap validation failed',
          409,
          err.code || 'HCW_ASSIGNMENT_GAP',
        );
      }
    } else if (camp.assignmentDecision !== 'assign' || !trimStr(camp.hcwContactId)) {
      camp.hcwGapOverridePendingApproval = false;
      camp.hcwGapOverrideAcknowledgedAt = null;
    }

    if (stage === 'execution') {
      const mappedConsumables = await resolveMappedConsumablesForCamp(camp.clientId, {
        campaignType: camp.campaignType,
        campaignName: camp.campaignName,
      });
      const alreadyFinancial = normalizeLifecycleStage(before.lifecycleStage, 'request') === 'financial';
      try {
        assertExecutionStageSave(camp);
        // An Admin can choose the status; only that choice stays as it is.
        const statusChosen = admin && normalizeExecutionStatus(before.executionStatus) !== normalizeExecutionStatus(camp.executionStatus);
        if (!statusChosen) applyAutoPlannedToExecuted(camp);
      } catch (err) {
        throw new AppError(err.message || 'Invalid execution stage', 400, 'VALIDATION_ERROR');
      }

      if (alreadyFinancial) {
        // Admin (or a financial camp) is correcting execution details — do not re-run Mark Complete.
      } else if (isExecutionCancellationForFinance(camp)) {
        assertMayCloseCamp(req, before);
        camp.lifecycleStage = 'financial';
        camp.paymentSubmitStatus = camp.paymentSubmitStatus || 'payment_not_checked';
      } else {
        // Auto-advance Execution → Financial when every required field (incl. consumables) is complete on Save.
        const readyForFinance = isExecutionReadyForFinance(camp, mappedConsumables);
        if (readyForFinance || markCompleteIntent) {
        try {
          const { assertCampOperationalDeviceReady } = await import('../deviceSchedule/campDeviceCoordinator.js');
          await assertCampOperationalDeviceReady(camp);
          applyMarkCompleteTransition(camp, mappedConsumables);
        } catch (err) {
            if (err?.code === 'MANDATORY_ALLOCATION_INCOMPLETE' || err?.code === 'CONFIG_REQUIRED') {
              throw err instanceof AppError
                ? err
                : new AppError(err.message, 400, err.code);
            }
            // Incomplete ordinary saves stay on Execution. Explicit markComplete still returns blockers.
            if (markCompleteIntent || readyForFinance) {
          const blockers = getMarkCompleteBlockers(camp, mappedConsumables);
              throw new AppError(
                blockers[0] || err.message || 'Cannot move camp to Finance & Settlement',
                400,
                'VALIDATION_ERROR',
              );
            }
          }
        }
      }
    }

    if (camp.status === 'approved' && normalizeLifecycleStage(camp.lifecycleStage, 'request') === 'request') {
      camp.lifecycleStage = 'assignment';
    }
    if (
      camp.status === 'executed'
      && ['request', 'assignment', 'execution'].includes(normalizeLifecycleStage(camp.lifecycleStage, 'request'))
    ) {
      camp.lifecycleStage = 'financial';
    }

    await applyCampBusinessLogicToDocument(camp, pricing, before);

    // Need-basis device snapshot — no-op unless client/programme mapping is configured.
    try {
      const { syncCampDeviceRequirementSnapshot } = await import('../deviceSchedule/clientMapping.js');
      await syncCampDeviceRequirementSnapshot(camp);
    } catch (snapErr) {
      console.warn('[device-schedule] camp update snapshot skipped:', snapErr?.message || snapErr);
    }

    syncExecutionCaptureProvenance(camp, before, actor(req));
    recordHcwAssignment(camp, { before, actor: actor(req) });
    // Duplicate check only when the duplicate identity fingerprint actually changes.
    // Cosmetic re-posts (9:00 vs 09:00) and locked non-request stages share the same fingerprint.
    const resolvedClient = client || { _id: camp.clientId, name: camp.clientName };
    const beforeFp = campIdentityFingerprint(before, resolvedClient);
    const afterFp = campIdentityFingerprint(camp, resolvedClient);
    const identityChanged = beforeFp !== afterFp;
    if (identityChanged) {
      try {
        await assertNoDuplicateOnCampSave(camp, { client: resolvedClient });
      } catch (err) {
        if (err instanceof CampDuplicateError) {
          throw new AppError(err.message, 409, 'DUPLICATE_CAMP');
        }
        throw err;
      }
    } else {
      attachDuplicateKey(camp, { client: resolvedClient });
    }
    const scheduleKeys = ['campDate', 'startTime', 'endTime', 'hqId', 'cityId'];
    const scheduleChanged = scheduleKeys.some(
      (key) => String(before[key] ?? '') !== String(camp[key] ?? ''),
    );
    try {
      if (scheduleChanged) {
        const { applyCampScheduleChangeAtomically } = await import('../deviceSchedule/campDeviceCoordinator.js');
        const outcome = await applyCampScheduleChangeAtomically({
          beforeCamp: before,
          afterCampPlain: camp.toObject(),
          actor: req.user,
          requestId: req.id,
        });
        if (outcome.changed && outcome.camp) {
          Object.assign(camp, outcome.camp);
        } else {
          await camp.save();
        }
      } else {
        await camp.save();
      }
    } catch (err) {
      if (err?.code === 'DEVICE_RESCHEDULE_FAILED' || err?.code === 'SCHEDULE_TX_REQUIRED') {
        throw err instanceof AppError
          ? err
          : new AppError(err.message || 'Device reschedule failed', 409, err.code);
      }
      if (isMongoDuplicateKeyError(err)) {
        throw new AppError(DUPLICATE_CAMP_MESSAGE, 409, 'DUPLICATE_CAMP');
      }
      throw err;
    }
    if (gapOverrideJustRaised) {
      try {
        await notifyCampHcwGapApproval({ camp, actorId: req.user?._id || req.user?.id });
      } catch (notifyErr) {
        console.warn('[camp-ops] HCW gap approval notify failed:', notifyErr?.message || notifyErr);
      }
    }
    await audit(req, 'camp_ops.update', 'camp_ops_camp', camp._id, before, camp.toObject());
    res.json({ data: await enrichCamp(camp) });
  })
);

router.post(
  '/camps/:id/submit-to-finance',
  requireCampSubmitToFinance,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    camp.lifecycleStage = normalizeLifecycleStage(camp.lifecycleStage, 'request');
    // Submit to Finance One needs Approve, after Confirm Payment.
    // Payment Confirmed still locks ordinary Financial edits for Users.
    if (normalizeLifecycleStage(camp.lifecycleStage, 'request') !== 'financial') {
      throw new AppError('Submit to Finance One is only allowed in Financial', 400, 'VALIDATION_ERROR');
    }
    if (camp.submittedToFinanceAt) {
      throw new AppError('This camp payout was already submitted to Finance One', 400, 'ALREADY_SUBMITTED');
    }

    const before = camp.toObject();
    const pricing = await resolveClientMasterPricingForCamp(camp.clientId, {
      campaignType: req.body.campaignType ?? camp.campaignType,
      campaignName: req.body.campaignName ?? camp.campaignName,
      clientName: camp.clientName,
    });
    const payload = lifecyclePayloadFromBody(req.body, camp, { pricing });
    assignPreservingExisting(camp, payload);
    await applyCampBusinessLogicToDocument(camp, pricing, before);

    const paymentSubmitStatus = normalizePaymentSubmitStatus(camp.paymentSubmitStatus);
    if (paymentSubmitStatus !== 'payment_confirmed') {
      throw new AppError(
        'Confirm Payment before submitting to Finance One',
        400,
        'VALIDATION_ERROR',
      );
    }

    const hcwContactId = camp.hcwContactId || payload.hcwContactId;
    const skipHcwFinanceChecks = camp.status === 'cancelled' && isExecutionCancellationForFinance(camp);
    if (!skipHcwFinanceChecks) {
      if (!hcwContactId) {
        throw new AppError('Assign a healthcare worker before submitting to Finance', 400, 'VALIDATION_ERROR');
      }
      const payeeResolved = await resolveCampPayoutPayeeContact(hcwContactId);
      if (!payeeResolved.assignedContact && !String(hcwContactId).startsWith('spe:')) {
        throw new AppError('Assigned healthcare worker was not found in Contact Directory', 400, 'VALIDATION_ERROR');
      }
      if (payeeResolved.payeeIsServiceProvider && !payeeResolved.payeeContact) {
        throw new AppError(
          'Service Provider profile is missing in Contact Directory for this assignment',
          400,
          'VALIDATION_ERROR',
        );
      }
      const payeeContact = payeeResolved.payeeContact || payeeResolved.assignedContact;
      const payeeLabel = payeeResolved.payeeIsServiceProvider ? 'Service Provider' : 'HCW';
      const hcwBlockers = getHcwFinanceBlockers(payeeContact, { label: payeeLabel });
      if (hcwBlockers.length) {
        throw new AppError(
          `Complete ${payeeLabel} profile before Finance submit: ${hcwBlockers.join('; ')}`,
          400,
          'VALIDATION_ERROR',
        );
      }
    }

    const a = actor(req);
    const now = new Date().toISOString();
    camp.paymentSubmitStatus = paymentSubmitStatus;
    camp.financePaymentStatus = 'under_review';
    camp.submittedToFinanceAt = now;
    camp.submittedToFinanceById = a.id;
    camp.submittedToFinanceByEmail = a.email;
    recordHcwAssignment(camp, { before, actor: a });
    camp.lifecycleStage = 'financial';

    const expenseResolved = await resolveCampFinanceExpenseMaster();
    camp.expenseCategory = expenseResolved.expenseCategory;
    camp.expenseSubCategory = expenseResolved.expenseSubCategory;
    camp.expenseSubCategoryId = expenseResolved.expenseSubCategoryId;

    await camp.save();
    await audit(req, 'camp_ops.submit_to_finance', 'camp_ops_camp', camp._id, before, camp.toObject());
    res.json({ data: await enrichCamp(camp) });
  })
);

router.get(
  '/camps/:id/finance-export',
  canRead,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    assertCampSubmittedToFinance(camp);
    const [enriched] = await enrichCampsAssignedHcwForExport([camp]);
    sendExcel(
      res,
      campFinanceExportFilename(enriched || camp),
      campFinanceExportHeaders(),
      [buildCampFinanceExportRow(enriched || camp)],
      { sheetName: 'Camp Payout' },
    );
  })
);

async function transitionCamp(req, res, nextStatus, action) {
  const camp = await loadCampForUser(req, req.params.id);
  camp.lifecycleStage = normalizeLifecycleStage(camp.lifecycleStage, 'request');

  const before = camp.toObject();
  const a = actor(req);

  if (nextStatus === 'pending_review') {
    assertWorkflowAction(camp, WORKFLOW_ACTIONS.REOPEN);
    camp.status = 'pending_review';
    applyRequestReviewTransition(camp, 'submit');
    // Refused → Review Pending must not restart the review timer.
    Object.assign(camp, preserveOrCaptureSubmissionTracking(before));
    camp.lifecycleStage = 'request';
  }
  if (nextStatus === 'approved') {
    assertWorkflowAction(camp, WORKFLOW_ACTIONS.CONFIRM);
    const blockers = getRequestStageBlockers(camp);
    if (blockers.length) {
      throw new AppError(blockers[0], 400, 'VALIDATION_ERROR');
    }
    const { assertCampApproveDeviceReady } = await import('../deviceSchedule/campDeviceCoordinator.js');
    await assertCampApproveDeviceReady(camp);
    camp.approvedById = a.id;
    camp.approvedByEmail = a.email;
    applyConfirmTransition(camp);
  }
  if (nextStatus === 'rejected') {
    assertWorkflowAction(camp, WORKFLOW_ACTIONS.REFUSE);
    const rejectionReason = trimStr(req.body?.rejectionReason || req.body?.remarks);
    if (!rejectionReason) {
      throw new AppError('Refusal reason is required', 400, 'VALIDATION_ERROR');
    }
    camp.status = 'rejected';
    applyRequestReviewTransition(camp, 'reject', { reason: rejectionReason });
    clearCampHcwAssignment(camp);
    recordHcwAssignment(camp, { before, actor: a });
    camp.lifecycleStage = 'request';
    const { finalizeCampTerminalWithDeviceRelease } = await import('../deviceSchedule/campDeviceCoordinator.js');
    await finalizeCampTerminalWithDeviceRelease({
      campPlain: camp.toObject(),
      reason: 'camp_rejected',
      terminalStatus: 'released',
      actor: req.user,
      requestId: req.id,
    });
    const reloadedReject = await CampOpsCamp.findOne({ _id: camp._id, isDeleted: false });
    if (reloadedReject) Object.assign(camp, reloadedReject.toObject());
    await audit(req, `camp_ops.${action}`, 'camp_ops_camp', camp._id, before, camp.toObject());
    await notifyCampWorkflow({ camp, action: 'reject', actorId: a.id });
    return res.json({ data: await enrichCamp(camp) });
  }
  if (nextStatus === 'executed') {
    // Compat: POST /execute performs Mark Complete when ready; otherwise Planned→Executed.
    const { assertCampOperationalDeviceReady } = await import('../deviceSchedule/campDeviceCoordinator.js');
    await assertCampOperationalDeviceReady(camp);
    applyAutoPlannedToExecuted(camp);
    const mappedConsumables = await resolveMappedConsumablesForCamp(camp.clientId, {
      campaignType: camp.campaignType,
      campaignName: camp.campaignName,
    });
    const blockers = getMarkCompleteBlockers(camp, mappedConsumables);
    if (blockers.length) {
      // Allow partial execute = move to Executed (3 fields) without Financial yet.
      try {
        assertCanMarkCampExecuted(camp);
      } catch (err) {
        throw new AppError(err.message || blockers[0], 400, 'VALIDATION_ERROR');
      }
      camp.executionStatus = EXECUTION_STATUS.MARKED_EXECUTED;
      camp.status = 'approved';
      syncExecutionCaptureProvenance(camp, before, a);
      await camp.save();
      await audit(req, 'camp_ops.execute', 'camp_ops_camp', camp._id, before, camp.toObject());
      return res.json({ data: await enrichCamp(camp) });
    }
    applyMarkCompleteTransition(camp, mappedConsumables);
    camp.executedById = a.id;
    camp.executedByEmail = a.email;
    camp.executedAt = new Date().toISOString();
    if (req.body?.actualPatients != null) {
      camp.actualPatients = Math.max(0, Number(req.body.actualPatients) || 0);
    }
    const pricing = await resolveClientMasterPricingForCamp(camp.clientId, {
      campaignType: camp.campaignType,
      campaignName: camp.campaignName,
      clientName: camp.clientName,
    });
    await applyCampBusinessLogicToDocument(camp, pricing);
  }
  if (nextStatus === 'cancelled') {
    throw new AppError(
      'Use close with Cancelled by Tylo / Cancelled by Client during Execution',
      400,
      'INVALID_TRANSITION',
    );
  } else if (req.body?.remarks) {
    camp.remarks = trimStr(req.body.remarks);
  }

  syncExecutionCaptureProvenance(camp, before, a);
  await camp.save();
  await audit(req, `camp_ops.${action}`, 'camp_ops_camp', camp._id, before, camp.toObject());
  if (nextStatus === 'pending_review') {
    await notifyCampWorkflow({ camp, action: 'submit_review', actorId: a.id });
  } else if (nextStatus === 'approved') {
    await markMatchingNotificationsActioned({
      type: 'CAMP_T2_APPROVAL',
      entityId: camp._id,
      decision: 'approve',
      actorId: a.id,
    });
    await notifyCampWorkflow({ camp, action: 'approve', actorId: a.id });
  } else if (nextStatus === 'rejected') {
    await markMatchingNotificationsActioned({
      type: 'CAMP_T2_APPROVAL',
      entityId: camp._id,
      decision: 'refuse',
      actorId: a.id,
    });
    await notifyCampWorkflow({
      camp,
      action: 'reject',
      actorId: a.id,
      note: trimStr(req.body?.rejectionReason || req.body?.remarks),
    });
  }
  res.json({ data: await enrichCamp(camp) });
}

router.post(
  '/camps/:id/submit-review',
  canRequest,
  asyncHandler(async (req, res) => transitionCamp(req, res, 'pending_review', 'submit_review'))
);
/** The HCW said on WhatsApp that they cannot attend; the coordinator spoke to them and they are still coming. */
router.post(
  '/camps/:id/hcw-backout/still-coming',
  canRequest,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    if (!isBackoutOpen(camp)) {
      throw new AppError('This is already settled. Reload the camp to see its current Health Care Worker.', 400, 'VALIDATION_ERROR');
    }
    const before = camp.toObject();
    await settleBackout(before, { actor: actor(req) });
    const saved = await loadCampForUser(req, req.params.id);
    await audit(req, 'camp_ops.hcw_still_coming', 'camp_ops_camp', camp._id, before, saved.toObject());
    res.json({ data: await enrichCamp(saved) });
  })
);
/** A completed camp where it is unclear how it went: the answer decides the client's feedback message. */
router.post(
  '/camps/:id/feedback-check',
  canRequest,
  asyncHandler(async (req, res) => {
    const { result } = req.body || {};
    if (!['ok', 'problem'].includes(result)) throw new AppError('Choose No problem or Had a problem', 400, 'VALIDATION_ERROR');
    const camp = await loadCampForUser(req, req.params.id);
    if (!isFeedbackCheckOpen(camp)) {
      throw new AppError('This is already settled. The feedback message no longer waits for an answer.', 400, 'VALIDATION_ERROR');
    }
    const before = camp.toObject();
    await saveFeedbackCheck(before, { result, actor: actor(req) });
    const saved = await loadCampForUser(req, req.params.id);
    await audit(req, 'camp_ops.feedback_check', 'camp_ops_camp', camp._id, before, saved.toObject());
    res.json({ data: await enrichCamp(saved) });
  })
);

/** What clients answered is for Admin and Super Admin only. */
const requireFeedback = requireCampAuth(isCampAdminWithAccess, 'Only Admin or Super Admin can see client feedback');

router.get('/camps/:id/feedback', requireFeedback, asyncHandler(async (req, res) => {
  const camp = await loadCampForUser(req, req.params.id);
  res.json({ data: await feedbackForCamp(String(camp._id)) });
}));

/** Whether a rating below 4 was fair. The client's stars stay as given. */
router.post('/camps/:id/feedback/evaluation', requireFeedback, asyncHandler(async (req, res) => {
  const camp = await loadCampForUser(req, req.params.id);
  const { rating, result, note } = req.body || {};
  const { before, feedback } = await evaluateRating(String(camp._id), { rating, result, note }, { id: actor(req).id, name: trimStr(req.user?.fullName) || actor(req).email });
  await audit(req, 'camp_ops.feedback_evaluate', 'camp_ops_camp', camp._id, { rating, evaluation: before }, { rating, evaluation: feedback.evaluations[rating] || null });
  res.json({ data: feedback });
}));

/** The filters on Client Feedback, for the camps this person may see. */
function feedbackInput(req) {
  const [dateFrom, dateTo, client, search] = ['dateFrom', 'dateTo', 'client', 'search'].map((key) => trimStr(req.query[key]));
  if ([dateFrom, dateTo].some((day) => day && !/^\d{4}-\d{2}-\d{2}$/.test(day))) throw new AppError('Choose a valid date', 400, 'VALIDATION_ERROR');
  const visible = async (ids) => {
    const filter = await scopeCampFilter(req, { isDeleted: false, _id: { $in: ids } });
    return new Map((await CampOpsCamp.find(filter).select('_id doctorName startTime startTimeMissing inTime').limit(ids.length)).map((camp) => [String(camp._id), camp]));
  };
  return { dateFrom, dateTo, client, search, visible, liveNames: enrichRowsWithLiveClientNames };
}

/** Averages by HCW, client and programme, with every answer. */
router.get('/feedback', requireFeedback, asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ data: await feedbackResults(feedbackInput(req)) });
}));

const exportFeedback = asyncHandler(async (req, res) => {
  const input = { ...feedbackInput(req), ids: exportIds(req) };
  const { headers, rows } = await feedbackExport(input);
  await audit(req, 'camp_ops.feedback_export', 'camp_ops_camp', null, null, {
    rows: rows.length, dateFrom: input.dateFrom, dateTo: input.dateTo, client: input.client,
  });
  res.set('Cache-Control', 'no-store');
  sendExcel(res, 'Client_Feedback.xlsx', headers, rows, { sheetName: 'Client Feedback' });
});
router.get('/feedback/export', requireFeedback, exportFeedback);
router.post('/feedback/export', requireFeedback, exportFeedback);

router.post(
  '/camps/:id/hcw-gap/approve',
  canApprove,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    if (!camp.hcwGapOverridePendingApproval) {
      throw new AppError('This assignment is not waiting for a gap approval', 400, 'VALIDATION_ERROR');
    }
    const before = camp.toObject();
    camp.hcwGapOverridePendingApproval = false;
    camp.hcwGapApprovedAt = new Date().toISOString();
    await camp.save();
    await audit(req, 'camp_ops.hcw_gap_approve', 'camp_ops_camp', camp._id, before, camp.toObject());
    await markMatchingNotificationsActioned({
      type: 'CAMP_HCW_GAP_APPROVAL',
      entityId: camp._id,
      decision: 'approve',
      actorId: actor(req).id,
    });
    await notifyCampHcwGapDecision({
      camp,
      actorId: actor(req).id,
      approved: true,
    });
    res.json({ data: await enrichCamp(camp) });
  })
);
router.post(
  '/camps/:id/hcw-gap/reject',
  canApprove,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    if (!camp.hcwGapOverridePendingApproval) {
      throw new AppError('This assignment is not waiting for a gap approval', 400, 'VALIDATION_ERROR');
    }
    const before = camp.toObject();
    const note = trimStr(req.body?.reason || req.body?.note || req.body?.remarks);
    clearCampHcwAssignment(camp);
    recordHcwAssignment(camp, { before, actor: actor(req), endReason: 'gap_rejected' });
    // Blank fields are otherwise kept on save, which would leave the refused worker on the camp.
    await camp.save({ clearKeys: HCW_ASSIGNMENT_FIELDS });
    await audit(req, 'camp_ops.hcw_gap_reject', 'camp_ops_camp', camp._id, before, camp.toObject());
    await markMatchingNotificationsActioned({
      type: 'CAMP_HCW_GAP_APPROVAL',
      entityId: camp._id,
      decision: 'refuse',
      actorId: actor(req).id,
    });
    await notifyCampHcwGapDecision({
      camp,
      actorId: actor(req).id,
      approved: false,
      note,
    });
    res.json({ data: await enrichCamp(camp) });
  })
);
router.post(
  '/camps/:id/approve',
  canApprove,
  asyncHandler(async (req, res) => transitionCamp(req, res, 'approved', 'approve'))
);
router.post(
  '/camps/:id/reject',
  canApprove,
  asyncHandler(async (req, res) => transitionCamp(req, res, 'rejected', 'reject'))
);
router.post(
  '/camps/:id/request-information',
  canApprove,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    if (camp.status !== 'pending_review') {
      throw new AppError('Only pending review camps can receive an information request', 400, 'VALIDATION_ERROR');
    }
    const note = trimStr(req.body?.informationRequestNote || req.body?.note || req.body?.remarks);
    if (!note) {
      throw new AppError('Information request note is required', 400, 'VALIDATION_ERROR');
    }
    const before = camp.toObject();
    applyRequestReviewTransition(camp, 'request_information', { actor: actor(req), reason: note });
    await camp.save();
    await audit(req, 'camp_ops.request_information', 'camp_ops_camp', camp._id, before, camp.toObject());
    await notifyCampWorkflow({
      camp,
      action: 'request_information',
      actorId: actor(req).id,
      note,
    });
    res.json({ data: await enrichCamp(camp) });
  })
);
router.post(
  '/camps/:id/cancel',
  canApprove,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    assertAdminIfPaymentConfirmed(camp, req);
    return transitionCamp(req, res, 'cancelled', 'cancel');
  })
);
router.post(
  '/camps/:id/close',
  canApprove,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    assertAdminIfPaymentConfirmed(camp, req);
    if (!canCloseCampRecord(camp)) {
      throw new AppError(
        camp.lifecycleStage === 'financial'
          ? 'Camps in Finance & Settlement cannot be cancelled or refused'
          : 'Camp is already closed',
        400,
        'VALIDATION_ERROR',
      );
    }

    const closureType = trimStr(req.body?.closureType || req.body?.assignmentRefusalReason);
    const reasonCategory = trimStr(req.body?.reasonCategory || req.body?.closureReasonCategory);
    const subReason = trimStr(
      req.body?.subReason || req.body?.reasonCode || req.body?.closureReasonCode,
    );
    const closureRemarks = trimStr(req.body?.closureRemarks || req.body?.remarks);

    try {
      resolveClosureSelection({
        closureType,
        reasonCategory,
        subReason,
        camp,
      });
    } catch (err) {
      throw new AppError(err.message || 'Invalid closure details', 400, 'VALIDATION_ERROR');
    }

    const before = camp.toObject();
    try {
      if (trimStr(req.body?.closureType || req.body?.assignmentRefusalReason) === 'Refused'
        || normalizeClosureType(trimStr(req.body?.closureType || req.body?.assignmentRefusalReason)) === 'Refused') {
        assertWorkflowAction(camp, WORKFLOW_ACTIONS.REFUSE);
      } else {
        assertWorkflowAction(camp, WORKFLOW_ACTIONS.CANCEL);
      }
      applyCampClosure(camp, {
        closureType,
        reasonCategory,
        subReason,
        closureRemarks,
        chargeableStatus: trimStr(req.body?.chargeableStatus) || trimStr(camp.chargeableStatus),
        cancelledAt: trimStr(req.body?.cancelledAt),
        cancellationSource: trimStr(req.body?.cancellationSource),
        cancellationSourceOther: trimStr(req.body?.cancellationSourceOther),
        actor: actor(req),
      });
    } catch (err) {
      throw new AppError(err.message || 'Invalid closure details', 400, err.code || 'VALIDATION_ERROR');
    }
    recordHcwAssignment(camp, { before, actor: actor(req) });
    if (normalizeLifecycleStage(camp.lifecycleStage, 'request') === 'financial') {
      const pricing = await resolveClientMasterPricingForCamp(camp.clientId, {
        campaignType: camp.campaignType,
        campaignName: camp.campaignName,
        clientName: camp.clientName,
      });
      await applyCampBusinessLogicToDocument(camp, pricing);
    }
    {
      const { finalizeCampTerminalWithDeviceRelease } = await import('../deviceSchedule/campDeviceCoordinator.js');
      await finalizeCampTerminalWithDeviceRelease({
        campPlain: camp.toObject(),
        reason: 'camp_closed',
        terminalStatus: 'cancelled',
        actor: req.user,
        requestId: req.id,
      });
      const reloadedClose = await CampOpsCamp.findOne({ _id: camp._id, isDeleted: false });
      if (reloadedClose) Object.assign(camp, reloadedClose.toObject());
    }
    await audit(req, 'camp_ops.close', 'camp_ops_camp', camp._id, before, camp.toObject());
    const closedAs = normalizeClosureType(closureType);
    if (closedAs === 'Refused' || camp.status === 'rejected') {
      await notifyCampWorkflow({
        camp,
        action: 'reject',
        actorId: actor(req).id,
        note: closureRemarks,
      });
    } else if (closedAs === 'Cancelled by Tylo') {
      await notifyCampWorkflow({
        camp,
        action: 'cancel_tylo',
        actorId: actor(req).id,
        note: closureRemarks,
      });
    }
    res.json({ data: await enrichCamp(camp) });
  })
);
router.post(
  '/camps/:id/execute',
  canApprove,
  asyncHandler(async (req, res) => transitionCamp(req, res, 'executed', 'execute'))
);

router.post(
  '/camps/:id/confirm-payment',
  requireCampConfirmPayment,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    const before = camp.toObject();
    try {
      await applyFinanceAmountsForPaymentAction(camp, req.body || {});
      applyConfirmPaymentTransition(camp);
    } catch (err) {
      throw new AppError(err.message || 'Cannot confirm payment', 400, err.code || 'VALIDATION_ERROR');
    }
    await camp.save();
    await audit(req, 'camp_ops.confirm_payment', 'camp_ops_camp', camp._id, before, camp.toObject());
    res.json({ data: await enrichCamp(camp) });
  })
);

router.post(
  '/camps/:id/hold',
  requireCampHold,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    assertAdminIfPaymentConfirmed(camp, req);
    const remark = trimStr(req.body?.paymentRemark || req.body?.holdRemark || req.body?.remarks);
    const before = camp.toObject();
    try {
      await applyFinanceAmountsForPaymentAction(camp, req.body || {});
      applyHoldTransition(camp, remark);
    } catch (err) {
      throw new AppError(err.message || 'Cannot put payment on hold', 400, err.code || 'VALIDATION_ERROR');
    }
    await camp.save();
    await audit(req, 'camp_ops.payment_hold', 'camp_ops_camp', camp._id, before, camp.toObject());
    res.json({ data: await enrichCamp(camp) });
  })
);

router.post(
  '/camps/:id/release-hold',
  requireCampUnhold,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    const remark = trimStr(
      req.body?.paymentRemark || req.body?.unholdRemark || req.body?.holdRemark || req.body?.remarks,
    );
    const before = camp.toObject();
    try {
      await applyFinanceAmountsForPaymentAction(camp, req.body || {});
      applyReleaseHoldTransition(camp, remark);
    } catch (err) {
      throw new AppError(err.message || 'Cannot release hold', 400, err.code || 'VALIDATION_ERROR');
    }
    await camp.save();
    await audit(req, 'camp_ops.release_hold', 'camp_ops_camp', camp._id, before, camp.toObject());
    res.json({ data: await enrichCamp(camp) });
  })
);

router.delete(
  '/camps/:id',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const camp = await loadCampForUser(req, req.params.id);
    const before = camp.toObject();
    const legacy = trimStr(req.body?.reason || req.query?.reason);
    if (!trimStr(req.body?.deletionReason) && legacy) {
      req.body = { ...(req.body || {}), deletionReason: legacy };
    }
    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'camp_ops_camps',
      doc: camp,
      before,
      module: 'camp_ops',
      entityType: 'camp_ops_camp',
      action: 'camp_ops.camp_delete',
    });
    res.json({ message: 'Camp archived successfully', data: { ok: true } });
  }),
);

/* -------------------------------------------------------------------------- */
/* Clients                                                                    */
/* -------------------------------------------------------------------------- */

router.get(
  '/clients',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = await scopeEntityIdFilter(req, { isDeleted: false }, '_id');
    const search = trimStr(req.query.search || req.query.q);
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ name: regex }, { code: regex }];
    }
    const billerOrgProfileId = trimStr(req.query.billerOrgProfileId);
    if (billerOrgProfileId) filter.billerOrgProfileId = billerOrgProfileId;
    const [data, total] = await Promise.all([
      CampOpsClient.find(filter).sort('name').skip(skip).limit(limit),
      CampOpsClient.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  })
);

router.get(
  '/clients/:id',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    await assertClientIdAccess(req.user, req.params.id);
    const client = await CampOpsClient.findOne({ _id: req.params.id, isDeleted: false });
    if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
    const plain = client.toObject ? client.toObject() : { ...client };
    plain.portalBrandImage = signPortalBrandImage(plain.portalBrandImage);
    plain.billing = clientBillingView(client);
    res.json({ data: plain });
  })
);

router.post(
  '/clients',
  canRequest,
  asyncHandler(async (req, res) => {
    const name = trimStr(req.body.name);
    if (!name) throw new AppError('Client name is required', 400, 'VALIDATION_ERROR');
    const code =
      trimStr(req.body.code).toUpperCase() ||
      (await ensureUniqueClientCode(buildClientCode(name)));

    const existing = await CampOpsClient.findOne({ isDeleted: false, code });
    if (existing) {
      throw new AppError('Client with this code already exists', 409, 'CONFLICT');
    }
    await assertClientNameFree(name);

    const billerOrgProfileId = await assertBillerOrgProfileId(req.body.billerOrgProfileId);
    const client = await CampOpsClient.create({
      name,
      code,
      isActive: req.body.isActive !== false,
      billerOrgProfileId,
      ...extractClientBilling(req.body),
    });
    await audit(req, 'camp_ops.client_create', 'camp_ops_client', client._id, null, client.toObject());
    const plain = client.toObject ? client.toObject() : { ...client };
    plain.portalBrandImage = signPortalBrandImage(plain.portalBrandImage);
    plain.billing = clientBillingView(client);
    res.status(201).json({ data: plain });
  })
);

router.put(
  '/clients/:id',
  canRequest,
  asyncHandler(async (req, res) => {
    const client = await CampOpsClient.findOne({ _id: req.params.id, isDeleted: false });
    if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
    const before = client.toObject();
    const previousName = trimStr(before.name);
    const name = req.body.name !== undefined ? trimStr(req.body.name) : client.name;
    const code =
      req.body.code !== undefined ? trimStr(req.body.code).toUpperCase() : client.code;
    if (!name || !code) {
      throw new AppError('Client name and code are required', 400, 'VALIDATION_ERROR');
    }
    const duplicate = await CampOpsClient.findOne({ isDeleted: false, code });
    if (duplicate && String(duplicate._id) !== String(client._id)) {
      throw new AppError('Another client already uses this code', 409, 'CONFLICT');
    }
    await assertClientNameFree(name, client._id);
    const renamed = previousName && name && previousName !== name;
    client.name = name;
    client.code = code;
    if (req.body.isActive !== undefined) client.isActive = req.body.isActive !== false;
    if (req.body.billerOrgProfileId !== undefined) {
      client.billerOrgProfileId = await assertBillerOrgProfileId(req.body.billerOrgProfileId);
    }
    applyClientBilling(client, req.body);
    // Operational copies only — signed agreements / issued finance snapshots stay frozen.
    const renameResult = await saveClientWithLinks(client, { previousName, req, actor: actor(req) });
    await mirrorClientFixedFieldsToPrograms(client);
    const renamePropagation = linkedUpdateSummary(renameResult);
    if (renamed) {
      await audit(
        req,
        'camp_ops.client_rename',
        'camp_ops_client',
        client._id,
        { name: previousName },
        {
          name,
          previousName,
          nextName: name,
          renamedByEmail: actor(req).email,
          renamedAt: new Date().toISOString(),
          propagated: renamePropagation,
        },
      );
    }
    await audit(req, 'camp_ops.client_update', 'camp_ops_client', client._id, before, client.toObject());
    const plain = client.toObject ? client.toObject() : { ...client };
    plain.portalBrandImage = signPortalBrandImage(plain.portalBrandImage);
    plain.billing = clientBillingView(client);
    if (renamePropagation) plain.renamePropagation = renamePropagation;
    res.json({ data: plain });
  })
);

/** Fix old records — preview what would be corrected for this client (changes nothing). */
router.get(
  '/clients/:id/fix-old-records',
  canRequest,
  asyncHandler(async (req, res) => {
    await assertClientIdAccess(req.user, req.params.id);
    const { repairClientRecords } = await import('./clientRepair.js');
    res.json({ data: await repairClientRecords(req.params.id, { dryRun: true, req, actor: actor(req) }) });
  })
);

/**
 * Fix old records — apply. Optional joinClientIds joins other copies of the same client
 * into this one (their records move here and the empty copy is archived): delete access needed.
 * Optional mappings [{ key, programId }] connect groups of camps that match no programme.
 */
router.post(
  '/clients/:id/fix-old-records',
  canRequest,
  asyncHandler(async (req, res) => {
    await assertClientIdAccess(req.user, req.params.id);
    const joinClientIds = Array.isArray(req.body?.joinClientIds) ? req.body.joinClientIds : [];
    const mappings = Array.isArray(req.body?.mappings) ? req.body.mappings : [];
    const { userCanDeleteRecords } = await import('../../middleware/auth.js');
    const canMoveClients = userCanDeleteRecords(req.user, req.permissions);
    if (joinClientIds.length && !canMoveClients) {
      throw new AppError('Only users who can archive records may join two copies of a client', 403, 'FORBIDDEN');
    }
    const { repairClientRecords } = await import('./clientRepair.js');
    const summary = await repairClientRecords(req.params.id, {
      dryRun: false,
      joinClientIds,
      mappings,
      canMoveClients,
      req,
      actor: actor(req),
    });
    res.json({ data: summary });
  })
);

router.delete(
  '/clients/:id',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const client = await CampOpsClient.findOne({ _id: req.params.id, isDeleted: false });
    if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
    const before = client.toObject();
    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'camp_ops_clients',
      doc: client,
      before,
      module: 'camp_ops',
      entityType: 'camp_ops_client',
      action: 'camp_ops.client_delete',
    });
    res.json({ message: 'Client archived successfully', data: { ok: true } });
  })
);

router.post(
  '/clients/:id/portal-brand-image',
  canRequest,
  attachCampUploadLimit,
  campDocUpload.single('file'),
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.images),
  asyncHandler(async (req, res) => {
    await assertClientIdAccess(req.user, req.params.id);
    const client = await CampOpsClient.findOne({ _id: req.params.id, isDeleted: false });
    if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
    const file = req.file;
    if (!file) throw new AppError('Image file is required', 400, 'VALIDATION_ERROR');
    const previous = client.portalBrandImage;
    client.portalBrandImage = {
      id: newCampTermsFileId(),
      fileName: file.originalname || file.filename,
      storedName: file.filename,
      mimeType: file.mimetype || 'application/octet-stream',
      fileSize: file.size || 0,
      url: `/uploads/camp-ops/${file.filename}`,
      uploadedAt: new Date().toISOString(),
    };
    await client.save();
    await mirrorClientFixedFieldsToPrograms(client);
    if (previous?.storedName && previous.storedName !== client.portalBrandImage.storedName) {
      unlinkPoFile(previous.storedName);
    }
    await audit(req, 'camp_ops.client_portal_brand_image', 'camp_ops_client', client._id, null, {
      fileName: client.portalBrandImage.fileName,
    });
    const plain = client.toObject ? client.toObject() : { ...client };
    plain.portalBrandImage = signPortalBrandImage(plain.portalBrandImage);
    plain.billing = clientBillingView(client);
    res.json({ data: plain });
  })
);

router.delete(
  '/clients/:id/portal-brand-image',
  canRequest,
  asyncHandler(async (req, res) => {
    await assertClientIdAccess(req.user, req.params.id);
    const client = await CampOpsClient.findOne({ _id: req.params.id, isDeleted: false });
    if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
    const previous = client.portalBrandImage;
    client.portalBrandImage = null;
    await client.save();
    await mirrorClientFixedFieldsToPrograms(client);
    unlinkPoFile(previous?.storedName);
    await audit(req, 'camp_ops.client_portal_brand_image_delete', 'camp_ops_client', client._id, null, {});
    const plain = client.toObject ? client.toObject() : { ...client };
    plain.portalBrandImage = null;
    plain.billing = clientBillingView(client);
    res.json({ data: plain });
  })
);

/* -------------------------------------------------------------------------- */
/* Client masters                                                             */
/* -------------------------------------------------------------------------- */

const MASTER_STRING_FIELDS = [
  'programName',
  'displayName',
  'campName',
  'campType',
  'coordinatorName',
  'campDuration',
  'billingAddress',
  'billingGstin',
  'billingPan',
  'billingStateName',
  'billingStateCode',
  'spocName',
  'spocNumber',
  'spocEmail',
  'requestTimeline',
  'campTerms',
  'poNumber',
  'poIssueDate',
  'poExpiryDate',
  'agreementStartDate',
  'agreementEffectiveDate',
  'agreementEndDate',
];
const MASTER_NUMERIC_FIELDS = [
  'executedCampUnit',
  'cancelledCampUnit',
  'otUnit',
  'minimumPatientCovered',
  'minimumKmsCovered',
  'extPatientUnit',
  'kmsUnit',
];

/**
 * Billing for a Client Master response. Company (Client) is canonical;
 * mirrored program fields are fallback for pre-migration rows only.
 */
function masterBillingView(row = {}, client = null) {
  const company = clientBillingView(client);
  return {
    address: company.address || trimStr(row.billingAddress),
    gstin: company.gstin || normalizeMasterBillingGstin(row.billingGstin),
    pan: company.pan || trimStr(row.billingPan).toUpperCase(),
    stateName: company.stateName || trimStr(row.billingStateName),
    stateCode: company.stateCode || trimStr(row.billingStateCode),
    contactPerson: trimStr(row.spocName) || company.contactPerson,
    email: trimStr(row.spocEmail).split(',')[0]?.trim().toLowerCase() || company.email,
    phone: trimStr(row.spocNumber) || company.phone,
  };
}

function signPortalBrandImage(brand) {
  if (!brand?.url) return brand || null;
  return {
    ...brand,
    url: signStoredUploadUrl(brand.url),
  };
}

/** Serialize a program row with Client-canonical billing + brand (same API shape as before). */
function serializeClientMaster(row, client = null) {
  const plain = withSignedPoFile(row);
  const billing = masterBillingView(plain, client);
  plain.billingAddress = billing.address;
  plain.billingGstin = billing.gstin;
  plain.billingPan = billing.pan;
  plain.billingStateName = billing.stateName;
  plain.billingStateCode = billing.stateCode;
  const rawBrand = resolvePortalBrandImage(client, row?.toObject ? row.toObject() : row);
  plain.portalBrandImage = signPortalBrandImage(rawBrand);
  const clientObj = client?.toObject ? client.toObject() : client;
  // Prefer live Client.name over denormalized master.clientName.
  if (clientObj?.name) {
    plain.clientName = String(clientObj.name).trim();
  }
  const billerOrgProfileId = String(
    plain.billerOrgProfileId || clientObj?.billerOrgProfileId || '',
  ).trim();
  plain.billerOrgProfileId = billerOrgProfileId;
  return {
    ...plain,
    clientCode: clientObj?.code || '',
    billerOrgProfileId,
    billing,
    client: clientObj
      ? {
          _id: clientObj._id,
          name: clientObj.name,
          code: clientObj.code,
          billerOrgProfileId: String(clientObj.billerOrgProfileId || '').trim(),
          ...clientBillingView(clientObj),
          portalBrandImage: signPortalBrandImage(clientObj.portalBrandImage),
        }
      : null,
  };
}

async function assertBillerOrgProfileId(rawId) {
  const id = trimStr(rawId);
  if (!id) return '';
  const { FinanceOrgProfile } = await import('../finance/finance.model.js');
  const org = await FinanceOrgProfile.findOne({ _id: id });
  if (!org) throw new AppError('Biller organisation not found', 400, 'VALIDATION_ERROR');
  return String(org._id);
}

async function applyBillerOrgToClientAndPrograms(client, billerOrgProfileId) {
  if (!client?.save) return;
  const next = String(billerOrgProfileId || '').trim();
  if (String(client.billerOrgProfileId || '').trim() !== next) {
    client.billerOrgProfileId = next;
    await client.save();
  }
  await CampOpsClientMaster.updateMany(
    { clientId: String(client._id), isDeleted: false },
    { $set: { billerOrgProfileId: next } },
  );
}

/** Persist Client billing/brand/name onto every program under that Client. */
async function mirrorClientFixedFieldsToPrograms(client) {
  if (!client?._id) return 0;
  const programs = await CampOpsClientMaster.find({
    clientId: String(client._id),
    isDeleted: false,
  });
  let updated = 0;
  const brand = client.portalBrandImage || null;
  const liveName = String(client.name || '').trim();
  const billerOrgProfileId = String(client.billerOrgProfileId || '').trim();
  for (const program of programs) {
    let changed = mirrorClientBillingOntoMaster(program, client);
    if (liveName && String(program.clientName || '').trim() !== liveName) {
      program.clientName = liveName;
      changed = true;
    }
    if (String(program.billerOrgProfileId || '').trim() !== billerOrgProfileId) {
      program.billerOrgProfileId = billerOrgProfileId;
      changed = true;
    }
    const prevBrand = JSON.stringify(program.portalBrandImage || null);
    const nextBrand = JSON.stringify(brand);
    if (prevBrand !== nextBrand) {
      program.portalBrandImage = brand ? { ...brand } : null;
      changed = true;
    }
    if (changed) {
      await program.save();
      updated += 1;
    }
  }
  return updated;
}

async function ensureClientFixedFieldsHydrated(client, row) {
  if (!client || !row) return client;
  if (promoteMasterFixedFieldsToClient(client, row)) {
    await client.save();
  }
  return client;
}


/**
 * Backend uniqueness: Client + GSTIN + Division + Method must not repeat.
 */
async function assertClientMasterBusinessKeyUnique({
  clientId,
  billingGstin,
  programName,
  campName,
  excludeId = null,
} = {}) {
  const clash = await CampOpsClientMaster.findOne(
    buildClientMasterBusinessKeyFilter({
      clientId,
      billingGstin,
      programName,
      campName,
      excludeId,
    })
  );
  if (clash) {
    throw new AppError(
      'A Client Master record already exists for this Client + GSTIN + Division + Method combination',
      409,
      'DUPLICATE_CLIENT_MASTER_KEY'
    );
  }
}

const CAMP_TERMS_VALUES = new Set(['none', 'po_based', 'agreement_based', 'approval_based']);

function normalizeCampTermsValue(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/\s+/g, '_');
  if (raw === 'po' || raw === 'po_based' || raw === 'pobased') return 'po_based';
  if (raw === 'agreement' || raw === 'agreement_based' || raw === 'agreementbased') {
    return 'agreement_based';
  }
  if (raw === 'approval' || raw === 'approval_based' || raw === 'approvalbased') {
    return 'approval_based';
  }
  if (CAMP_TERMS_VALUES.has(raw)) return raw;
  return 'none';
}

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function computePoTaxFields(enteredAmount, applyGst18) {
  const entered = roundMoney(enteredAmount);
  // When GST is on, entered amount is GST-inclusive (gross).
  // Example: 5500 → Net 4661.02, GST 838.98.
  if (!applyGst18) {
    return { poNetValue: entered, poApplyGst18: false, poGstAmount: 0, poGrossValue: entered };
  }
  const gross = entered;
  const net = roundMoney(gross / 1.18);
  const gst = roundMoney(gross - net);
  return {
    poNetValue: net,
    poApplyGst18: true,
    poGstAmount: gst,
    poGrossValue: gross,
  };
}

function newPoId() {
  return `po-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function newCampTermsFileId() {
  return `ctf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeCampTermsFile(doc, fallbackId) {
  if (!doc?.storedName && !doc?.fileName) return null;
  return {
    id: trimStr(doc.id || doc._id) || fallbackId || newCampTermsFileId(),
    fileName: doc.fileName || doc.originalFileName || 'Attachment',
    storedName: doc.storedName || '',
    mimeType: doc.mimeType || 'application/octet-stream',
    fileSize: doc.fileSize || 0,
    url: doc.url || (doc.storedName ? `/uploads/camp-ops/${doc.storedName}` : ''),
    uploadedAt: doc.uploadedAt || null,
  };
}

/** Dedicated Agreement/Approval uploads only — never fold PO attachments in. */
function collectDedicatedCampTermsFiles(rowLike, bodyFiles) {
  if (Array.isArray(bodyFiles)) {
    return bodyFiles.map((doc, i) => normalizeCampTermsFile(doc, `ctf-${i + 1}`)).filter(Boolean);
  }
  const plain = rowLike?.toObject ? rowLike.toObject() : { ...rowLike };
  if (!Array.isArray(plain.campTermsFiles)) return [];
  return plain.campTermsFiles.map((doc, i) => normalizeCampTermsFile(doc, `ctf-${i + 1}`)).filter(Boolean);
}

/**
 * Legacy helper used by older download paths. Prefer collectDedicatedCampTermsFiles
 * for Agreement data; PO files live on purchaseOrders[].files.
 */
function collectCampTermsFiles(rowLike, bodyFiles) {
  const dedicated = collectDedicatedCampTermsFiles(rowLike, bodyFiles);
  if (dedicated.length) return dedicated;
  if (Array.isArray(bodyFiles)) return dedicated;
  const plain = rowLike?.toObject ? rowLike.toObject() : { ...rowLike };
  const fromOrders = [];
  if (Array.isArray(plain.purchaseOrders)) {
    for (const po of plain.purchaseOrders) {
      if (Array.isArray(po?.files) && po.files.length) {
        for (const file of po.files) {
          const normalized = normalizeCampTermsFile(file);
          if (normalized) fromOrders.push(normalized);
        }
      } else {
        const file = normalizeCampTermsFile(po?.poFile);
        if (file) fromOrders.push(file);
      }
    }
  }
  if (fromOrders.length) return fromOrders;
  const legacy = normalizeCampTermsFile(plain.poFile);
  return legacy ? [legacy] : [];
}

function inferCampTerms(plain) {
  if (plain.campTerms) return normalizeCampTermsValue(plain.campTerms);
  if (
    Array.isArray(plain.purchaseOrders) && plain.purchaseOrders.length
    || plain.poNumber
    || plain.poNetValue
    || plain.poFile?.storedName
    || plain.poApplyGst18
    || plain.poIssueDate
    || plain.poExpiryDate
  ) {
    return 'po_based';
  }
  if (plain.agreementStartDate || plain.agreementEffectiveDate || plain.agreementEndDate) {
    return 'agreement_based';
  }
  if (Array.isArray(plain.campTermsFiles) && plain.campTermsFiles.length) {
    return 'approval_based';
  }
  return 'none';
}

function normalizePurchaseOrderRow(row, index, existingById = new Map()) {
  const id = trimStr(row?.id || row?._id) || newPoId();
  const existing = existingById.get(id);
  const apply =
    row?.poApplyGst18 === true
    || row?.poApplyGst18 === 'true'
    || row?.poApplyGst18 === 1
    || (row?.poApplyGst18 === undefined && Boolean(existing?.poApplyGst18));

  let entered = 0;
  if (apply) {
    const gross = Number(row?.poGrossValue);
    const net = Number(row?.poNetValue);
    const gst = Number(row?.poGstAmount);
    if (Number.isFinite(gross) && gross > 0) {
      if (Number.isFinite(net) && Number.isFinite(gst) && Math.abs(gross - roundMoney(net + gst)) <= 0.02) {
        entered = gross;
      } else if (Number.isFinite(net) && Math.abs(gross - net) <= 0.02 && Number.isFinite(gst) && gst > 0) {
        entered = roundMoney(net + gst);
      } else {
        entered = gross;
      }
    } else if (Number.isFinite(net) && Number.isFinite(gst) && gst > 0) {
      entered = roundMoney(net + gst);
    } else if (Number.isFinite(net)) {
      entered = net;
    } else if (existing) {
      const eg = Number(existing.poGrossValue);
      entered = Number.isFinite(eg) && eg > 0 ? eg : Number(existing.poNetValue) || 0;
    }
  } else {
    const net = Number(row?.poNetValue);
    entered = Number.isFinite(net) ? net : Number(existing?.poNetValue) || 0;
  }

  // Blank-safe amounts: do not zero out an existing PO when the body omitted values.
  let effectiveEntered = entered;
  let effectiveApply = apply;
  if (!(effectiveEntered > 0) && existing) {
    const existingApply = existing.poApplyGst18 !== false;
    const eg = Number(existing.poGrossValue);
    const en = Number(existing.poNetValue);
    const existingEntered =
      existingApply && Number.isFinite(eg) && eg > 0
        ? eg
        : Number.isFinite(en) && en > 0
          ? en
          : 0;
    if (existingEntered > 0) {
      effectiveEntered = existingEntered;
      if (row?.poApplyGst18 === undefined) effectiveApply = existingApply;
    }
  }

  const tax = computePoTaxFields(effectiveEntered, effectiveApply);

  let files = [];
  if (Array.isArray(row?.files) && row.files.length > 0) {
    files = row.files.map((doc, i) => normalizeCampTermsFile(doc, `${id}-f-${i + 1}`)).filter(Boolean);
  } else if (row?.poFile?.storedName) {
    const single = normalizeCampTermsFile(row.poFile, `${id}-f-1`);
    if (single) files = [single];
  } else if (Array.isArray(existing?.files) && existing.files.length) {
    files = existing.files.map((doc, i) => normalizeCampTermsFile(doc, `${id}-f-${i + 1}`)).filter(Boolean);
  } else if (existing?.poFile?.storedName) {
    const single = normalizeCampTermsFile(existing.poFile, `${id}-f-1`);
    if (single) files = [single];
  }

  const poIssueDate = pickPreservingDate(row?.poIssueDate, existing?.poIssueDate);
  const poExpiryDate = pickPreservingDate(row?.poExpiryDate, existing?.poExpiryDate);
  const poNumber = pickPreservingPoNumber(row?.poNumber, existing?.poNumber);

  return {
    id,
    poNumber,
    ...tax,
    poIssueDate,
    poExpiryDate,
    files,
    poFile: files[0] || null,
    _index: index,
  };
}

function pickPreservingPoNumber(incoming, existing) {
  const next = trimStr(incoming).slice(0, 80);
  const prev = trimStr(existing).slice(0, 80);
  return next || prev;
}

function pickPreservingDate(incoming, existing) {
  if (incoming !== undefined) {
    const next = trimStr(incoming).slice(0, 10);
    if (next) return next;
    const prev = trimStr(existing).slice(0, 10);
    return prev;
  }
  return trimStr(existing).slice(0, 10);
}

function combinePurchaseOrders(orders = []) {
  let net = 0;
  let gst = 0;
  let gross = 0;
  for (const row of orders) {
    net += Number(row.poNetValue) || 0;
    gst += Number(row.poGstAmount) || 0;
    gross += Number(row.poGrossValue) || 0;
  }
  return {
    poCombinedNet: roundMoney(net),
    poCombinedGst: roundMoney(gst),
    poCombinedGross: roundMoney(gross),
  };
}

/** Normalize camp terms + legacy PO mirrors for API responses. */
function ensurePurchaseOrders(rowLike) {
  const plain = rowLike?.toObject ? rowLike.toObject() : { ...rowLike };
  const campTerms = inferCampTerms(plain);
  // Agreement attachments stay on campTermsFiles only — never copy PO uploads here.
  const campTermsFiles = collectDedicatedCampTermsFiles(plain);
  let orders = Array.isArray(plain.purchaseOrders) ? plain.purchaseOrders.filter(Boolean) : [];
  if (!orders.length && (plain.poNumber || plain.poNetValue || plain.poFile?.storedName || plain.poApplyGst18)) {
    const tax = computePoTaxFields(Number(plain.poNetValue) || 0, Boolean(plain.poApplyGst18));
    // Legacy flat poFile belongs to PO Based only — never treat agreement files as PO.
    const files =
      plain.poFile && campTerms === 'po_based'
        ? [normalizeCampTermsFile(plain.poFile)].filter(Boolean)
        : [];
    orders = [
      {
        id: 'po-legacy-0',
        poNumber: trimStr(plain.poNumber),
        ...tax,
        poIssueDate: trimStr(plain.poIssueDate).slice(0, 10),
        poExpiryDate: trimStr(plain.poExpiryDate).slice(0, 10),
        files,
        poFile: files[0] || (campTerms === 'po_based' ? plain.poFile || null : null),
      },
    ];
  }
  const combined = combinePurchaseOrders(orders);
  const first = orders[0] || null;
  return {
    ...plain,
    campTerms,
    campTermsFiles,
    purchaseOrders: orders.map((po, index) => {
      const files = Array.isArray(po.files) && po.files.length
        ? po.files.map((doc, i) => normalizeCampTermsFile(doc, `${po.id || index}-f-${i + 1}`)).filter(Boolean)
        : (po.poFile ? [normalizeCampTermsFile(po.poFile)].filter(Boolean) : []);
      return {
        ...po,
        poIssueDate: trimStr(po.poIssueDate || (index === 0 ? plain.poIssueDate : '')).slice(0, 10),
        poExpiryDate: trimStr(po.poExpiryDate || (index === 0 ? plain.poExpiryDate : '')).slice(0, 10),
        files,
        poFile: files[0] || po.poFile || null,
      };
    }),
    ...combined,
    poNumber: plain.poNumber || first?.poNumber || '',
    poNetValue: plain.poNetValue ?? first?.poNetValue ?? 0,
    poApplyGst18: plain.poApplyGst18 ?? Boolean(first?.poApplyGst18),
    poGstAmount: plain.poGstAmount ?? first?.poGstAmount ?? 0,
    poGrossValue: plain.poGrossValue ?? first?.poGrossValue ?? 0,
    poIssueDate: plain.poIssueDate || first?.poIssueDate || '',
    poExpiryDate: plain.poExpiryDate || first?.poExpiryDate || '',
    poFile: plain.poFile || first?.poFile || null,
    agreementStartDate: plain.agreementStartDate || '',
    agreementEffectiveDate: plain.agreementEffectiveDate || '',
    agreementEndDate: plain.agreementEndDate || '',
  };
}

function withSignedPoFile(row) {
  const plain = ensurePurchaseOrders(row);
  if (Array.isArray(plain.campTermsFiles)) {
    plain.campTermsFiles = plain.campTermsFiles.map((file) => {
      if (!file?.url) return file;
      return { ...file, url: signStoredUploadUrl(file.url) };
    });
  }
  if (Array.isArray(plain.purchaseOrders)) {
    plain.purchaseOrders = plain.purchaseOrders.map((po) => {
      const files = (Array.isArray(po.files) ? po.files : [])
        .map((file) => {
          if (!file?.url) return file;
          return { ...file, url: signStoredUploadUrl(file.url) };
        })
        .filter(Boolean);
      const poFile = files[0] || po.poFile;
      return {
        ...po,
        files,
        poFile: poFile?.url
          ? { ...poFile, url: signStoredUploadUrl(poFile.url) }
          : poFile || null,
      };
    });
  }
  if (plain.poFile?.url) {
    plain.poFile = {
      ...plain.poFile,
      url: signStoredUploadUrl(plain.poFile.url),
    };
  }
  // Client One portal brand — DB keeps /uploads/...; API responses must be signed.
  if (plain.portalBrandImage?.url) {
    plain.portalBrandImage = {
      ...plain.portalBrandImage,
      url: signStoredUploadUrl(plain.portalBrandImage.url),
    };
  }
  return plain;
}

function dedicatedCampTermsFiles(rowLike = {}) {
  return collectDedicatedCampTermsFiles(rowLike);
}

function mapBodyPurchaseOrders(bodyOrders, existing) {
  const existingById = new Map(
    (existing.purchaseOrders || []).map((po) => [String(po.id), po])
  );
  return (Array.isArray(bodyOrders) ? bodyOrders : [])
    .map((row, index) => normalizePurchaseOrderRow(row, index, existingById))
    .filter(isMeaningfulPurchaseOrder)
    .map(({ _index, ...rest }) => rest);
}

function wantsReplacePurchaseOrders(body = {}) {
  const flag = body.replacePurchaseOrders;
  return flag === true || flag === 'true' || flag === 1 || flag === '1';
}

/** Explicit PO Based clears must pierce blank-preserve merge rules. */
/** Form links the user cleared (chose no form): blank must clear, not keep the old link. */
function clientMasterFormLinkClearKeys(body = {}) {
  return ['formMasterId', 'activityFormMasterId'].filter(
    (key) => body[key] !== undefined && !trimStr(body[key]),
  );
}

function clientMasterPoClearKeys(body = {}, payload = {}) {
  if (!wantsReplacePurchaseOrders(body)) return [];
  if (Array.isArray(payload.purchaseOrders) && payload.purchaseOrders.length) return [];
  return ['purchaseOrders', 'poFile', 'poNumber', 'poIssueDate', 'poExpiryDate'];
}

function agreementDatesFromBody(body, existing) {
  return {
    agreementStartDate: pickPreservingDate(body.agreementStartDate, existing.agreementStartDate),
    agreementEffectiveDate: pickPreservingDate(
      body.agreementEffectiveDate,
      existing.agreementEffectiveDate
    ),
    agreementEndDate: pickPreservingDate(body.agreementEndDate, existing.agreementEndDate),
  };
}

function applyCampTermsToPayload(payload, body, existingRow = null) {
  const existing = ensurePurchaseOrders(existingRow || {});
  const campTerms =
    body.campTerms !== undefined
      ? normalizeCampTermsValue(body.campTerms)
      : existing.campTerms || 'none';

  // Use RAW row files — never PO-derived lists from ensurePurchaseOrders.
  const existingDedicatedFiles = dedicatedCampTermsFiles(existingRow || {});
  const filesResolved = resolveCampTermsFilesForPersist(
    body.campTermsFiles,
    existingDedicatedFiles
  );
  const files = filesResolved.files;

  payload.campTerms = campTerms;
  // Never blank-wipe agreement/approval attachments; deletes use the file DELETE API.
  payload.campTermsFiles = files;

  if (campTerms === 'po_based') {
    const existingById = new Map(
      (existing.purchaseOrders || []).map((po) => [String(po.id), po])
    );
    const allowClear = wantsReplacePurchaseOrders(body);

    let orders;
    if (Array.isArray(body.purchaseOrders)) {
      const resolved = resolvePurchaseOrdersForPersist(body.purchaseOrders, existing.purchaseOrders, {
        allowClear,
        mapRow: (row, index) => {
          const normalized = normalizePurchaseOrderRow(row, index, existingById);
          if (!isMeaningfulPurchaseOrder(normalized)) return null;
          const { _index, ...rest } = normalized;
          return rest;
        },
      });
      orders = resolved.orders;
      // Without an explicit replace flag, keep prior rows when the body only has placeholders.
      if (!orders.length && !allowClear) {
        orders = (existing.purchaseOrders || []).filter(isMeaningfulPurchaseOrder);
        if (!orders.length) {
          orders = [
            normalizePurchaseOrderRow(
              {
                id: 'po-primary',
                poNumber: '',
                poNetValue: 0,
                poApplyGst18: false,
                poIssueDate: '',
                poExpiryDate: '',
                files: [],
              },
              0,
              existingById
            ),
          ].map(({ _index, ...rest }) => rest);
        }
      }
    } else {
      const apply =
        body.poApplyGst18 !== undefined
          ? body.poApplyGst18 === true || body.poApplyGst18 === 'true' || body.poApplyGst18 === 1
          : Boolean(existing.poApplyGst18);
      const grossFromBody = body.poGrossValue !== undefined ? Number(body.poGrossValue) : NaN;
      const netFromBody = body.poNetValue !== undefined ? Number(body.poNetValue) : NaN;
      const gstFromBody = body.poGstAmount !== undefined ? Number(body.poGstAmount) : NaN;
      let entered = 0;
      if (apply) {
        if (Number.isFinite(grossFromBody) && grossFromBody > 0) entered = grossFromBody;
        else if (Number.isFinite(netFromBody) && Number.isFinite(gstFromBody) && gstFromBody > 0) {
          entered = roundMoney(netFromBody + gstFromBody);
        } else if (Number.isFinite(netFromBody)) entered = netFromBody;
        else {
          const eg = Number(existing.poGrossValue);
          entered = Number.isFinite(eg) && eg > 0 ? eg : Number(existing.poNetValue) || 0;
        }
      } else if (Number.isFinite(netFromBody)) {
        entered = netFromBody;
      } else {
        entered = Number(existing.poNetValue) || 0;
      }
      const tax = computePoTaxFields(entered, apply);
      const poNumber =
        body.poNumber !== undefined ? trimStr(body.poNumber).slice(0, 80) : trimStr(existing.poNumber);
      const poIssueDate =
        body.poIssueDate !== undefined
          ? trimStr(body.poIssueDate).slice(0, 10)
          : trimStr(existing.poIssueDate).slice(0, 10);
      const poExpiryDate =
        body.poExpiryDate !== undefined
          ? trimStr(body.poExpiryDate).slice(0, 10)
          : trimStr(existing.poExpiryDate).slice(0, 10);
      const primaryFiles = (existing.purchaseOrders?.[0]?.files || [])
        .map((doc) => normalizeCampTermsFile(doc))
        .filter(Boolean);
      orders = [
        {
          id: existing.purchaseOrders?.[0]?.id || 'po-primary',
          poNumber,
          ...tax,
          poIssueDate,
          poExpiryDate,
          files: primaryFiles,
          poFile: primaryFiles[0] || null,
        },
      ];
      if (!isMeaningfulPurchaseOrder(orders[0]) && (existing.purchaseOrders || []).some(isMeaningfulPurchaseOrder)) {
        orders = (existing.purchaseOrders || []).filter(isMeaningfulPurchaseOrder);
      }
    }

    const combined = combinePurchaseOrders(orders);
    const primary = orders[0] || {};
    const flatFiles = orders.flatMap((row) =>
      (Array.isArray(row.files) && row.files.length
        ? row.files
        : row.poFile
          ? [row.poFile]
          : []
      ).map((doc) => normalizeCampTermsFile(doc)).filter(Boolean)
    );

    Object.assign(payload, {
      poNumber: primary.poNumber || '',
      poNetValue: primary.poNetValue ?? 0,
      poApplyGst18: Boolean(primary.poApplyGst18),
      poGstAmount: primary.poGstAmount ?? 0,
      poGrossValue: primary.poGrossValue ?? 0,
      poIssueDate: primary.poIssueDate || '',
      poExpiryDate: primary.poExpiryDate || '',
      ...combined,
      poFile: primary.poFile || flatFiles[0] || null,
      purchaseOrders: orders,
      campTermsFiles: files,
      ...agreementDatesFromBody(body, existing),
    });
    return;
  }

  if (campTerms === 'agreement_based' || campTerms === 'approval_based') {
    // Preserve PO rows when Agreement/Approval is active; empty placeholders must not wipe.
    const orders = Array.isArray(body.purchaseOrders)
      ? (() => {
        const mapped = mapBodyPurchaseOrders(body.purchaseOrders, existing);
        return mapped.length ? mapped : (existing.purchaseOrders || []);
      })()
      : (existing.purchaseOrders || []);
    const combined = combinePurchaseOrders(orders);
    const primary = orders[0] || null;
    Object.assign(payload, {
      ...agreementDatesFromBody(body, existing),
      poNumber: primary?.poNumber || trimStr(existing.poNumber),
      poNetValue: primary?.poNetValue ?? (Number(existing.poNetValue) || 0),
      poApplyGst18: primary
        ? Boolean(primary.poApplyGst18)
        : Boolean(existing.poApplyGst18),
      poGstAmount: primary?.poGstAmount ?? (Number(existing.poGstAmount) || 0),
      poGrossValue: primary?.poGrossValue ?? (Number(existing.poGrossValue) || 0),
      poIssueDate: primary?.poIssueDate || trimStr(existing.poIssueDate).slice(0, 10),
      poExpiryDate: primary?.poExpiryDate || trimStr(existing.poExpiryDate).slice(0, 10),
      ...combined,
      poFile: primary?.poFile || existing.poFile || null,
      purchaseOrders: orders,
      campTermsFiles: files,
    });
    return;
  }

  // none — keep previously entered PO/Agreement details so users can switch back.
  const orders = Array.isArray(body.purchaseOrders)
    ? (() => {
      const mapped = mapBodyPurchaseOrders(body.purchaseOrders, existing);
      return mapped.length ? mapped : (existing.purchaseOrders || []);
    })()
    : (existing.purchaseOrders || []);
  Object.assign(payload, {
    ...agreementDatesFromBody(body, existing),
    poNumber: trimStr(existing.poNumber),
    poNetValue: Number(existing.poNetValue) || 0,
    poApplyGst18: Boolean(existing.poApplyGst18),
    poGstAmount: Number(existing.poGstAmount) || 0,
    poGrossValue: Number(existing.poGrossValue) || 0,
    poIssueDate: trimStr(existing.poIssueDate).slice(0, 10),
    poExpiryDate: trimStr(existing.poExpiryDate).slice(0, 10),
    poCombinedNet: Number(existing.poCombinedNet) || 0,
    poCombinedGst: Number(existing.poCombinedGst) || 0,
    poCombinedGross: Number(existing.poCombinedGross) || 0,
    poFile: existing.poFile || null,
    purchaseOrders: orders,
    campTermsFiles: files,
  });
}

function applyPurchaseOrdersToPayload(payload, body, existingRow = null) {
  // Prefer campTerms when provided by the new Client Master form.
  if (body.campTerms !== undefined || body.campTermsFiles !== undefined) {
    applyCampTermsToPayload(payload, body, existingRow);
    return;
  }

  if (body.purchaseOrders === undefined) {
    if (body.poApplyGst18 !== undefined || body.poNetValue !== undefined || body.poNumber !== undefined) {
      applyCampTermsToPayload(
        payload,
        {
          campTerms: 'po_based',
          poNumber: body.poNumber,
          poNetValue: body.poNetValue,
          poApplyGst18: body.poApplyGst18,
          poIssueDate: body.poIssueDate,
          poExpiryDate: body.poExpiryDate,
          campTermsFiles: body.campTermsFiles,
        },
        existingRow
      );
    }
    return;
  }

  const existing = ensurePurchaseOrders(existingRow || {});
  const existingById = new Map(
    (existing.purchaseOrders || []).map((po) => [String(po.id), po])
  );
  const orders = (Array.isArray(body.purchaseOrders) ? body.purchaseOrders : [])
    .map((row, index) => normalizePurchaseOrderRow(row, index, existingById))
    .filter(
      (row) =>
        row.poNumber
        || row.poNetValue > 0
        || row.poFile?.storedName
        || (Array.isArray(row.files) && row.files.length)
        || row.poIssueDate
        || row.poExpiryDate
    )
    .map(({ _index, ...rest }) => rest);

  const combined = combinePurchaseOrders(orders);
  const first = orders[0] || null;
  const existingDedicated = dedicatedCampTermsFiles(existing);
  Object.assign(payload, {
    campTerms: orders.length ? 'po_based' : existing.campTerms || 'none',
    // Legacy PO-only updates must not overwrite agreement/approval attachments.
    campTermsFiles: existingDedicated,
    purchaseOrders: orders,
    ...combined,
    poNumber: first?.poNumber || '',
    poNetValue: first?.poNetValue ?? 0,
    poApplyGst18: Boolean(first?.poApplyGst18),
    poGstAmount: first?.poGstAmount ?? 0,
    poGrossValue: first?.poGrossValue ?? 0,
    poIssueDate: first?.poIssueDate || '',
    poExpiryDate: first?.poExpiryDate || '',
    poFile: first?.poFile || null,
  });
}

function buildMasterPayload(body, client, existingRow = null) {
  const payload = {
    clientId: client._id,
    clientName: client.name,
    isActive: body.isActive !== false,
    billerOrgProfileId: trimStr(
      body.billerOrgProfileId !== undefined
        ? body.billerOrgProfileId
        : (existingRow?.billerOrgProfileId || client?.billerOrgProfileId || ''),
    ),
  };
  if (body.assignedUserEmails !== undefined) {
    payload.assignedUserEmails = parseAssignedUserEmails(body.assignedUserEmails);
  }
  for (const field of MASTER_STRING_FIELDS) {
    if (body[field] !== undefined) {
      if (field === 'campName') {
        payload[field] = normalizeCampName(body[field]);
      } else if (field === 'campDuration') {
        payload[field] = normalizeClientMasterDuration(body[field]);
      } else if (field === 'spocEmail') {
        payload[field] = parseAssignedUserEmails(body[field]).join(', ');
      } else if (field === 'campTerms') {
        payload[field] = normalizeCampTermsValue(body[field]);
      } else if (field === 'billingGstin' || field === 'billingPan') {
        payload[field] = trimStr(body[field]).toUpperCase();
      } else if (field === 'billingAddress') {
        payload[field] = trimMasterBillingAddress(body[field]);
      } else {
        payload[field] = trimStr(body[field]);
      }
    }
  }
  applyMasterBillingFields(payload, body);
  if (body.healthcareWorker !== undefined) {
    payload.healthcareWorker = normalizeHealthcareWorkers(body.healthcareWorker);
  }
  if (body.formMasterId !== undefined) {
    const formId = trimStr(body.formMasterId);
    payload.formMasterId = formId || null;
  }
  if (body.activityFormMasterId !== undefined) {
    const activityFormId = trimStr(body.activityFormMasterId);
    payload.activityFormMasterId = activityFormId || null;
  }
  if (body.testReport !== undefined) payload.testReport = readTestReportRule(body.testReport);
  if (body.digitalConsent !== undefined) payload.digitalConsent = body.digitalConsent === true;
  // Never accept public form link fields from client payloads — Copy/Replace own those.
  delete payload.requestFormToken;
  delete payload.requestFormTokenHash;
  delete payload.requestFormTokenCreatedAt;
  delete payload.requestFormLinkVersion;
  for (const field of MASTER_NUMERIC_FIELDS) {
    if (body[field] !== undefined) {
      const n = Number(body[field]);
      payload[field] = Number.isNaN(n) ? 0 : n;
    }
  }
  applyPurchaseOrdersToPayload(payload, body, existingRow);
  if (body.mappedConsumables !== undefined) {
    payload.mappedConsumables = normalizeMappedConsumables(body.mappedConsumables);
  }
  // Ensure GSTIN key field is always normalized when present on the merged row.
  if (payload.billingGstin !== undefined) {
    payload.billingGstin = normalizeMasterBillingGstin(payload.billingGstin);
  } else if (existingRow?.billingGstin !== undefined && body.billing === undefined) {
    // keep existing via assignPreservingExisting
  }
  return payload;
}

async function assertFormMasterLink(formMasterId) {
  const id = trimStr(formMasterId);
  if (!id) return;
  const form = await FormMaster.findOne({ _id: id, isDeleted: false });
  if (!form || form.isActive === false) {
    throw new AppError('Selected form format was not found or is inactive', 400, 'VALIDATION_ERROR');
  }
}

function assertClientMasterPayload(payload) {
  if (!trimStr(payload.programName)) {
    throw new AppError('Division / Therapy is required', 400, 'VALIDATION_ERROR');
  }
  if (!trimStr(payload.campType)) {
    throw new AppError('Service Model is required', 400, 'VALIDATION_ERROR');
  }
  const method = trimStr(payload.campName);
  if (!method || method.toLowerCase() === 'others') {
    throw new AppError('Method is required', 400, 'VALIDATION_ERROR');
  }
  const bookingNotice = trimStr(payload.requestTimeline);
  if (bookingNotice && parseBookingNoticeHours(bookingNotice) == null) {
    throw new AppError(
      "Booking Notice must state working hours or days, e.g. 'Minimum 18 working hours' or '2 working days' (max 360 hours)",
      400,
      'VALIDATION_ERROR',
    );
  }
  const spocNumber = trimStr(payload.spocNumber);
  if (spocNumber) assertValidPhone(spocNumber, 'SPOC mobile number');
  const spocEmails = parseAssignedUserEmails(payload.spocEmail);
  for (const email of spocEmails) {
    assertValidEmail(email, 'SPOC email address');
  }
  const assignedEmails = parseAssignedUserEmails(payload.assignedUserEmails);
  for (const email of assignedEmails) {
    assertValidEmail(email, 'Assigned user email');
  }
  const orders = Array.isArray(payload.purchaseOrders) ? payload.purchaseOrders : [];
  for (const po of orders) {
    const net = Number(po.poNetValue);
    if (!Number.isFinite(net) || net < 0) {
      throw new AppError('PO Net Value must be zero or greater', 400, 'VALIDATION_ERROR');
    }
    if (trimStr(po.poNumber) && trimStr(po.poNumber).length > 80) {
      throw new AppError('PO Number must be 80 characters or less', 400, 'VALIDATION_ERROR');
    }
  }
  if (payload.poNetValue != null && payload.poNetValue !== '') {
    const net = Number(payload.poNetValue);
    if (!Number.isFinite(net) || net < 0) {
      throw new AppError('PO Net Value must be zero or greater', 400, 'VALIDATION_ERROR');
    }
  }
  if (trimStr(payload.poNumber) && trimStr(payload.poNumber).length > 80) {
    throw new AppError('PO Number must be 80 characters or less', 400, 'VALIDATION_ERROR');
  }
}

router.get(
  '/client-masters',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = { isDeleted: false };
    if (req.query.clientId) filter.clientId = String(req.query.clientId);
    const search = trimStr(req.query.search || req.query.q);
    if (search) {
      applyTextSearch(filter, search, ['clientName', 'programName', 'campName']);
    }
    const billerOrgProfileId = trimStr(req.query.billerOrgProfileId);
    if (billerOrgProfileId) filter.billerOrgProfileId = billerOrgProfileId;
    const scopedFilter = await scopeEntityIdFilter(req, filter, 'clientId');
    const scoped = await resolveCampClientScope(req.user);
    let data;
    let total;
    if (Array.isArray(scoped)) {
      const allRows = await CampOpsClientMaster.find(scopedFilter).sort('-updatedAt');
      const scopedRows = filterRowsByCampClientScope(allRows, scoped, { master: true });
      total = scopedRows.length;
      data = scopedRows.slice(skip, skip + limit);
    } else {
      [data, total] = await Promise.all([
        CampOpsClientMaster.find(scopedFilter).sort('-updatedAt').skip(skip).limit(limit),
        CampOpsClientMaster.countDocuments(scopedFilter),
      ]);
    }
    const clientIds = [...new Set(data.map((row) => String(row.clientId || '')).filter(Boolean))];
    const clients = clientIds.length
      ? await CampOpsClient.find({ isDeleted: false, _id: { $in: clientIds } })
      : [];
    const clientsById = new Map();
    for (const c of clients) {
      const key = String(c._id || '');
      clientsById.set(key, c);
      if (/^[a-f0-9]{24}$/i.test(key)) clientsById.set(key.toLowerCase(), c);
    }
    const poBalanceById = await computeClientMasterPoBalanceMap(data);
    const enriched = data.map((row) => {
      const clientId = String(row.clientId || '');
      const client = clientsById.get(clientId)
        || (/^[a-f0-9]{24}$/i.test(clientId) ? clientsById.get(clientId.toLowerCase()) : null);
      const poSummary = poBalanceById.get(String(row._id || '')) || null;
      return {
        ...serializeClientMaster(row, client),
        poTotalValue: poSummary?.poTotalValue ?? 0,
        poBilledAmount: poSummary?.poBilledAmount ?? 0,
        poBalance: poSummary?.poBalance ?? null,
      };
    });
    res.json(paginated(enriched, total, page, limit));
  })
);

router.get(
  '/client-masters/export',
  canRead,
  asyncHandler(async (req, res) => {
    const scopedFilter = await scopeEntityIdFilter(req, { isDeleted: false }, 'clientId');
    const scoped = await resolveCampClientScope(req.user);
    let rows = await CampOpsClientMaster.find(scopedFilter).sort('-updatedAt');
    if (Array.isArray(scoped)) {
      rows = filterRowsByCampClientScope(rows, scoped, { master: true });
    }
    const clientIds = [...new Set(rows.map((r) => String(r.clientId || '')).filter(Boolean))];
    const clients = clientIds.length
      ? await CampOpsClient.find({ _id: { $in: clientIds }, isDeleted: false })
      : [];
    const clientsById = new Map();
    for (const c of clients) {
      const key = String(c._id || '');
      clientsById.set(key, c);
      if (/^[a-f0-9]{24}$/i.test(key)) clientsById.set(key.toLowerCase(), c);
    }
    sendExcel(
      res,
      'Client_Master.xlsx',
      CLIENT_MASTER_HEADERS,
      rows.map((r) => {
        const clientId = String(r.clientId || '');
        const client = clientsById.get(clientId)
          || (/^[a-f0-9]{24}$/i.test(clientId) ? clientsById.get(clientId.toLowerCase()) : null);
        return clientMasterToExcelRow(r, masterBillingView(r, client), client);
      }),
      { sheetName: 'Client Master' }
    );
  })
);

router.get(
  '/client-masters/sample',
  canRead,
  asyncHandler(async (_req, res) => {
    sendCsv(
      res,
      sampleCsvFilename('Client_Master'),
      CLIENT_MASTER_HEADERS,
      [CLIENT_MASTER_SAMPLE_ROW]
    );
  })
);

router.post(
  '/client-masters/import',
  canRequest,
  importRateLimiter,
  excelUpload.single('file'),
  asyncHandler(async (req, res) => {
    const a = actor(req);
    const { job, summary } = await executeUploadedImport({
      file: req.file,
      userId: req.user?._id,
      importType: 'CampOpsClientMaster',
      processRow: async ({ record: row }) => {
        const parsed = await parseClientMasterImportRow(row);
        if (!parsed) return { skipped: true };
        const client = await resolveClientFromBody(
          {
            clientName: parsed.clientName,
            clientCode: parsed.clientCode || undefined,
          },
          { allowCreate: true, syncBilling: false }
        );
        if (!client) throw new AppError('Client is required', 400, 'VALIDATION_ERROR');
        const importGstin = normalizeMasterBillingGstin(
          parsed.billing?.gstin || parsed.billingGstin || ''
        );
        let existing = await CampOpsClientMaster.findOne(
          buildClientMasterBusinessKeyFilter({
          clientId: client._id,
            billingGstin: importGstin,
            programName: parsed.programName,
            campName: parsed.campName,
          })
        );
        // Legacy rows: billing lived on the company; row GSTIN may still be empty.
        if (!existing && importGstin) {
          existing = await CampOpsClientMaster.findOne(
            buildLegacyEmptyGstinMatchFilter({
              clientId: client._id,
              programName: parsed.programName,
              campName: parsed.campName,
            })
          );
        }
        const payload = buildMasterPayload(parsed, client, existing);
        if (payload.billingGstin === undefined) {
          payload.billingGstin = importGstin;
        }
        assertClientMasterPayload({
          ...(existing?.toObject ? existing.toObject() : existing || {}),
          ...payload,
        });
        if (existing) {
          assignPreservingExisting(existing, payload);
          existing.updatedById = a.id;
          await existing.save();
          return { updated: true };
        }
        await assertClientMasterBusinessKeyUnique({
          clientId: client._id,
          billingGstin: payload.billingGstin,
          programName: payload.programName,
          campName: payload.campName,
        });
          await CampOpsClientMaster.create({
            ...payload,
            createdById: a.id,
            updatedById: a.id,
          });
        return { ok: true };
      },
    });

    res.json({
      data: {
        jobId: job?._id,
        status: job?.status,
        percent: job?.percent ?? 100,
        totalRows: summary.totalRows,
        created: summary.created,
        updated: summary.updated,
        errorRows: summary.errorRows,
        errors: summary.errors,
      },
    });
  })
);

function idsEqualClient(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left === right) return true;
  if (/^[a-f0-9]{24}$/i.test(left) && /^[a-f0-9]{24}$/i.test(right)) {
    return left.toLowerCase() === right.toLowerCase();
  }
  return false;
}

router.get(
  '/client-masters/ops-board-filters',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    let rows = await CampOpsClientMaster.find({ isDeleted: false })
      .select('clientId clientName programName campName assignedUserEmails isActive isDeleted');
    const scoped = await resolveCampClientScope(req.user);
    if (scoped) {
      rows = rows.filter((row) => isClientMasterInScope(scoped, row));
    }

    const clientIds = [...new Set(rows.map((row) => String(row.clientId || '').trim()).filter(Boolean))];
    const assignedEmails = [...new Set(rows.flatMap((row) => parseAssignedUserEmails(row.assignedUserEmails)))];

    const [clients, users] = await Promise.all([
      clientIds.length
        ? CampOpsClient.find({ isDeleted: false, _id: { $in: clientIds } }).select('name displayName')
        : [],
      assignedEmails.length
        ? User.find({
          isDeleted: false,
          $or: assignedEmails.map((email) => ({
            email: new RegExp(`^${escapeRegex(email)}$`, 'i'),
          })),
        }).select('fullName name email')
        : [],
    ]);

    res.json(buildOpsBoardFilterCatalog(rows, { clients, users }));
  })
);

router.get(
  '/client-masters/by-client/:clientId',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const clientId = String(req.params.clientId || '').trim();
    if (clientId && clientId !== 'undefined' && clientId !== '[object Object]') {
      await assertClientIdAccess(req.user, clientId);
    }
    const clientName = trimStr(req.query.clientName);
    let rows = clientId && clientId !== 'undefined' && clientId !== '[object Object]'
      ? await CampOpsClientMaster.find({
      isDeleted: false,
        clientId,
      }).sort('programName')
      : [];

    // Fallback when camp/client id casing or legacy linkage differs from Client Master.
    if (!rows.length && clientName) {
      const all = await CampOpsClientMaster.find({ isDeleted: false }).sort('programName');
      const needle = clientName.toLowerCase();
      rows = all.filter((row) => trimStr(row.clientName).toLowerCase() === needle);
    }
    // Name fallback must not widen past assigned-client scope.
    const scoped = await resolveCampClientScope(req.user);
    if (scoped) {
      rows = rows.filter((row) => isClientMasterInScope(scoped, row));
    }

    res.json({
      data: rows.map((row) => (row.toObject ? row.toObject() : row)),
    });
  })
);

router.get(
  '/client-masters/by-client/:clientId/divisions',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const clientId = String(req.params.clientId || '').trim();
    const clientName = trimStr(req.query.clientName);
    let client = clientId && clientId !== 'undefined' && clientId !== '[object Object]'
      ? await CampOpsClient.findOne({ _id: clientId, isDeleted: false })
      : null;
    if (!client && clientName) {
      client = await CampOpsClient.findOne({
        isDeleted: false,
        name: new RegExp(`^${escapeRegex(clientName)}$`, 'i'),
      });
    }
    if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, client._id);

    const records = await CampOpsClientMaster.find({
      isDeleted: false,
      clientId: client._id,
    }).sort('programName');

    // Include case-variant / name-linked masters if id match alone is empty.
    let rows = records;
    if (!rows.length) {
      const all = await CampOpsClientMaster.find({ isDeleted: false }).sort('programName');
      const needle = trimStr(client.name).toLowerCase();
      rows = all.filter((row) => (
        idsEqualClient(row.clientId, client._id)
        || trimStr(row.clientName).toLowerCase() === needle
      ));
    }

    // Name fallback must not widen past assigned-client scope.
    const scoped = await resolveCampClientScope(req.user);
    if (scoped) {
      rows = rows.filter((row) => isClientMasterInScope(scoped, row));
    }

    const divisionMap = new Map();
    for (const record of rows) {
      const division = trimStr(record.programName || record.campType);
      if (!division) continue;
      if (!divisionMap.has(division)) {
        divisionMap.set(division, {
          programName: division,
          campNames: [],
          assignedUserEmails: [],
          assignedUsersByCamp: {},
          isActive: false,
        });
      }
      const entry = divisionMap.get(division);
      const campName = trimStr(record.campName);
      if (campName && !entry.campNames.includes(campName)) {
        entry.campNames.push(campName);
      }
      if (record.isActive !== false) {
        entry.isActive = true;
        const emails = parseAssignedUserEmails(record.assignedUserEmails);
        for (const email of emails) {
          if (!entry.assignedUserEmails.some((item) => item.toLowerCase() === email)) {
            entry.assignedUserEmails.push(email);
          }
          if (campName) {
            if (!entry.assignedUsersByCamp[campName]) entry.assignedUsersByCamp[campName] = [];
            const list = entry.assignedUsersByCamp[campName];
            if (!list.some((item) => item.toLowerCase() === email)) list.push(email);
          }
        }
      }
    }

    const uniqueEmails = [...new Set(
      [...divisionMap.values()].flatMap((entry) => entry.assignedUserEmails),
    )];
    const nameByEmail = new Map();
    if (uniqueEmails.length) {
      const users = await User.find({
        isDeleted: false,
        $or: uniqueEmails.map((email) => ({
          email: new RegExp(`^${escapeRegex(email)}$`, 'i'),
        })),
      }).select('fullName name email');
      for (const user of users) {
        const key = String(user.email || '').trim().toLowerCase();
        if (!key) continue;
        nameByEmail.set(key, String(user.fullName || user.name || '').trim());
      }
    }

    res.json({
      data: [...divisionMap.values()],
      divisions: [...divisionMap.keys()],
      assignedUsers: uniqueEmails.map((email) => ({
        email,
        name: nameByEmail.get(email.toLowerCase()) || '',
      })),
    });
  })
);

/** Tested patients of one programme between two camp dates, with that programme's own test columns. */
router.get(
  '/client-masters/:id/patients/export',
  requireCampAdmin,
  asyncHandler(async (req, res) => {
    const programme = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!programme) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, programme.clientId);
    await assertClientMasterAccess(req.user, programme);
    const dateFrom = trimStr(req.query.dateFrom);
    const dateTo = trimStr(req.query.dateTo);
    if (![dateFrom, dateTo].every((day) => /^\d{4}-\d{2}-\d{2}$/.test(day)) || dateTo < dateFrom) {
      throw new AppError('Choose the from and to dates', 400, 'VALIDATION_ERROR');
    }
    const filter = await scopeCampFilter(req, {
      isDeleted: false, clientId: String(programme.clientId), campDate: { $gte: dateFrom, $lte: dateTo },
    });
    const camps = (await CampOpsCamp.find(filter).select('_id campId campDate campaignType campaignName doctorName city'))
      .filter((camp) => campMatchesProgramme(camp, programme));
    const { headers, rows } = await patientExport(camps);
    await audit(req, 'camp_ops.patients_export', 'camp_ops_client_master', programme._id, null, { dateFrom, dateTo, patients: rows.length });
    res.set('Cache-Control', 'no-store');
    sendExcel(res, `Patients_${programme.programName}_${dateFrom}_to_${dateTo}.xlsx`, headers, rows, { sheetName: 'Patients' });
  }),
);

router.get(
  '/client-masters/:id',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    let client = row.clientId
      ? await CampOpsClient.findOne({ _id: row.clientId, isDeleted: false })
      : null;
    // One-time promote of legacy program billing/brand onto the Client company.
    client = await ensureClientFixedFieldsHydrated(client, row);
    res.json({ data: serializeClientMaster(row, client) });
  })
);

/** When this programme's client gets its MIS email (set up in Email Centre). Timing only, no addresses. */
router.get(
  '/client-masters/:id/mis-schedules',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    res.json({ data: await schedulesForProgramme(row) });
  })
);

/**
 * Get or mint the program-specific public New Camp Request form link.
 * Default: reuse the existing final link. Pass replace:true to deliberately mint a new one.
 */
router.post(
  '/client-masters/:id/request-form-link',
  canRequest,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const a = actor(req);
    const replace = req.body?.replace === true || req.query?.replace === 'true';
    const { url, path, token, createdAt, reused, replaced } = await createOrRefreshProgramRequestLink(
      row,
      a,
      { replace },
    );
    if (!reused) {
      await audit(req, 'camp_ops.program_request_link_mint', 'camp_ops_client_master', row._id, null, {
        createdAt,
        replaced: Boolean(replaced),
      });
    }
    res.json({
      data: {
        url,
        path,
        token,
        createdAt,
        reused: Boolean(reused),
        replaced: Boolean(replaced),
      },
    });
  }),
);

/** Client One portal access for this Client Master programme. */
router.get(
  '/client-masters/:id/client-one-access',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const access = await findActiveAccessForMaster(row._id);
    res.json({ data: access ? publicAccessSummary(access) : null });
  }),
);

router.post(
  '/client-masters/:id/client-one-access',
  canRequest,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const rotate = req.body?.rotate === true || req.query?.rotate === 'true';
    const pin = req.body?.pin;
    const result = await mintOrRotateClientOneAccess(row, actor(req), { rotate, pin });
    if (result.created || result.rotated) {
      await audit(
        req,
        result.rotated ? 'CLIENT_ONE.ACCESS_ROTATE' : 'CLIENT_ONE.ACCESS_MINT',
        'client_one_access',
        result.access._id,
        null,
        {
          accessId: result.access.accessId,
          clientMasterId: row._id,
          programName: result.access.programName,
          campName: result.access.campName,
        },
      );
    }
    res.status(result.created ? 201 : 200).json({
      data: {
        ...result.summary,
        pin: result.pin,
        created: result.created,
        rotated: result.rotated,
      },
    });
  }),
);

router.delete(
  '/client-masters/:id/client-one-access',
  canRequest,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const revoked = await revokeClientOneAccess(row._id);
    if (revoked) {
      await audit(req, 'CLIENT_ONE.ACCESS_REVOKE', 'client_one_access', revoked._id, null, {
        accessId: revoked.accessId,
        clientMasterId: row._id,
      });
    }
    res.json({ data: { ok: true, revoked: Boolean(revoked) } });
  }),
);

router.patch(
  '/client-masters/:id/client-one-access',
  canRequest,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const updated = await updateClientOneAccessFeatures(row._id, req.body?.features || {}, {
      deviceGeoGrants: req.body?.deviceGeoGrants,
      campBookers: req.body?.campBookers,
      moduleVisibility: req.body?.moduleVisibility,
    });
    await audit(req, 'CLIENT_ONE.ACCESS_CONFIG', 'client_one_access', updated._id, null, {
      accessId: updated.accessId,
      features: updated.features,
      campBookers: updated.campBookers || null,
      moduleVisibility: updated.moduleVisibility || null,
      deviceGeoGrants: updated.deviceGeoGrants || [],
    });
    res.json({ data: publicAccessSummary(updated) });
  }),
);

/** Staff-only: open Client One portal preview for a programme (no PIN). */
router.post(
  '/client-masters/:id/client-one-preview',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const session = await mintClientOnePreviewSession(row, actor(req));
    await audit(req, 'CLIENT_ONE.PREVIEW_OPEN', 'camp_ops_client_master', row._id, null, {
      clientName: row.clientName,
      programName: row.programName,
      campName: row.campName,
      mode: 'preview',
    });
    res.json({ data: session });
  }),
);

router.post(
  '/client-masters',
  canRequest,
  asyncHandler(async (req, res) => {
    // Billing & brand are Client-canonical — sync from program create payload onto the company.
    const client = await resolveClientFromBody(req.body, { allowCreate: true, syncBilling: true });
    if (!client) throw new AppError('Client is required', 400, 'VALIDATION_ERROR');
    if (req.body.billerOrgProfileId !== undefined) {
      const billerOrgProfileId = await assertBillerOrgProfileId(req.body.billerOrgProfileId);
      await applyBillerOrgToClientAndPrograms(client, billerOrgProfileId);
      req.body.billerOrgProfileId = billerOrgProfileId;
    }
    const payload = buildMasterPayload(req.body, client);
    // Prefer company billing after sync; keep payload mirror in sync for uniqueness key.
    mirrorClientBillingOntoMaster(payload, client);
    if (payload.billingGstin === undefined) payload.billingGstin = normalizeMasterBillingGstin(client.gstin) || '';
    if (client.portalBrandImage) payload.portalBrandImage = { ...client.portalBrandImage };
    assertClientMasterPayload(payload);
    await assertFormMasterLink(payload.formMasterId);
    await assertFormMasterLink(payload.activityFormMasterId);
    if (!payload.campName) payload.campName = 'BMD';
    await assertClientMasterBusinessKeyUnique({
      clientId: client._id,
      billingGstin: payload.billingGstin,
      programName: payload.programName,
      campName: payload.campName,
    });
    const a = actor(req);
    const row = await CampOpsClientMaster.create({
      ...payload,
      createdById: a.id,
      updatedById: a.id,
    });
    await audit(req, 'camp_ops.client_master_create', 'camp_ops_client_master', row._id, null, row.toObject());
    res.status(201).json({ data: serializeClientMaster(row, client) });
  })
);

router.put(
  '/client-masters/:id',
  canRequest,
  asyncHandler(async (req, res) => {
    let row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientMasterAccess(req.user, row);
    try {
      assertNotStale(row, req.body.expectedUpdatedAt || req.body.updatedAt, {
        label: 'Client Master',
      });
    } catch (err) {
      if (err?.code === 'STALE_UPDATE') {
        throw new AppError(err.message, 409, 'STALE_UPDATE');
      }
      throw err;
    }
    const before = row.toObject();
    const lockedRequestLink = {
      requestFormToken: before.requestFormToken || '',
      requestFormTokenHash: before.requestFormTokenHash || '',
      requestFormTokenCreatedAt: before.requestFormTokenCreatedAt || '',
      requestFormLinkVersion: before.requestFormLinkVersion || 1,
    };
    let client = null;
    let clientRenameResult = null;
    if (req.body.clientId || req.body.clientName) {
      client = await resolveClientFromBody(req.body, { allowCreate: false, syncBilling: false });
      if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
      await assertProgramMayChangeClient(row, client._id);
    } else {
      client = await CampOpsClient.findOne({ _id: row.clientId, isDeleted: false });
      if (!client) {
        client = { _id: row.clientId, name: row.clientName };
      }
    }

    // Client Information fields are company-canonical. Saving them on a program must
    // update CampOpsClient first; otherwise serialize overlays the stale live name and
    // the section preview looks "not updated" after Save.
    if (client?.save && (req.body.clientName !== undefined || req.body.clientCode !== undefined)) {
      const previousName = trimStr(client.name);
      const nextName = req.body.clientName !== undefined ? trimStr(req.body.clientName) : previousName;
      const previousCode = trimStr(client.code).toUpperCase();
      const nextCode = req.body.clientCode !== undefined
        ? trimStr(req.body.clientCode).toUpperCase()
        : previousCode;
      if (!nextName) throw new AppError('Client name is required', 400, 'VALIDATION_ERROR');
      if (!nextCode) throw new AppError('Client code is required', 400, 'VALIDATION_ERROR');

      const duplicate = await CampOpsClient.findOne({ isDeleted: false, code: nextCode });
      if (duplicate && String(duplicate._id) !== String(client._id)) {
        throw new AppError('Another client already uses this code', 409, 'CONFLICT');
      }
      await assertClientNameFree(nextName, client._id);

      const renamed = previousName && nextName && previousName !== nextName;
      client.name = nextName;
      client.code = nextCode;
      clientRenameResult = await saveClientWithLinks(client, { previousName, req, actor: actor(req) });
      await mirrorClientFixedFieldsToPrograms(client);
      if (renamed) {
        await audit(
          req,
          'camp_ops.client_rename',
          'camp_ops_client',
          client._id,
          { name: previousName },
          {
            name: nextName,
            previousName,
            nextName,
            renamedByEmail: actor(req).email,
            renamedAt: new Date().toISOString(),
            source: 'client_master',
            clientMasterId: row._id,
            propagated: linkedUpdateSummary(clientRenameResult),
          },
        );
      }
      // Mirror may have saved this program already — reload so later row.save() is not stale.
      const refreshedAfterCompany = await CampOpsClientMaster.findOne({
        _id: row._id,
        isDeleted: false,
      });
      if (refreshedAfterCompany) {
        row = refreshedAfterCompany;
      }
    }

    if (req.body.billerOrgProfileId !== undefined && client?.save) {
      const billerOrgProfileId = await assertBillerOrgProfileId(req.body.billerOrgProfileId);
      await applyBillerOrgToClientAndPrograms(client, billerOrgProfileId);
      req.body.billerOrgProfileId = billerOrgProfileId;
      const refreshedAfterBiller = await CampOpsClientMaster.findOne({
        _id: row._id,
        isDeleted: false,
      });
      if (refreshedAfterBiller) row = refreshedAfterBiller;
    }

    const payload = buildMasterPayload(req.body, client, row);
    // Explicit PO Based replace/clear may send empty purchaseOrders / blank PO scalars.
    // Those must use clearKeys so blank-preserve merge does not resurrect deleted POs.
    const clearKeys = [...clientMasterPoClearKeys(req.body, payload), ...clientMasterFormLinkClearKeys(req.body)];
    assignPreservingExisting(row, payload, clearKeys.length ? { clearKeys } : undefined);
    // Preserve the final public form link across Program Configuration saves.
    row.requestFormToken = lockedRequestLink.requestFormToken || row.requestFormToken || '';
    row.requestFormTokenHash = lockedRequestLink.requestFormTokenHash || row.requestFormTokenHash || '';
    row.requestFormTokenCreatedAt = lockedRequestLink.requestFormTokenCreatedAt || row.requestFormTokenCreatedAt || '';
    row.requestFormLinkVersion = lockedRequestLink.requestFormLinkVersion || row.requestFormLinkVersion || 1;

    // Billing is Client-canonical: write company first, then mirror onto all programs.
    if (hasExplicitMasterBilling(req.body) && client?.save) {
      const billingTarget = {
        billingAddress: client.address || '',
        billingGstin: client.gstin || '',
        billingPan: client.pan || '',
        billingStateName: client.stateName || '',
        billingStateCode: client.stateCode || '',
      };
      applyMasterBillingFields(billingTarget, req.body);
      client.address = billingTarget.billingAddress;
      client.gstin = normalizeMasterBillingGstin(billingTarget.billingGstin);
      client.pan = trimStr(billingTarget.billingPan).toUpperCase();
      client.stateName = trimStr(billingTarget.billingStateName);
      client.stateCode = trimStr(billingTarget.billingStateCode);
      await client.save();
      await mirrorClientFixedFieldsToPrograms(client);
      mirrorClientBillingOntoMaster(row, client);
      if (client.portalBrandImage) row.portalBrandImage = { ...client.portalBrandImage };
    } else if (client) {
      mirrorClientBillingOntoMaster(row, client);
      if (client.portalBrandImage && !row.portalBrandImage) {
        row.portalBrandImage = { ...client.portalBrandImage };
      }
    }
    row.billingGstin = normalizeMasterBillingGstin(row.billingGstin);
    assertClientMasterPayload(row);
    // Check a form only when this save links a different one: a programme whose form was
    // later switched off must still save its other sections.
    if (String(row.formMasterId || '') !== String(before.formMasterId || '')) await assertFormMasterLink(row.formMasterId);
    if (String(row.activityFormMasterId || '') !== String(before.activityFormMasterId || '')) {
      await assertFormMasterLink(row.activityFormMasterId);
    }
    await assertClientMasterBusinessKeyUnique({
      clientId: row.clientId,
      billingGstin: row.billingGstin,
      programName: row.programName,
      campName: row.campName,
      excludeId: row._id,
    });
    row.updatedById = actor(req).id;
    // Division / Method corrections carry into camps, Client One access and requests.
    const programRenameResult = await saveProgramWithLinks(row, before, { req, actor: actor(req), clearKeys });
    if (req.body.assignedUserEmails !== undefined) {
      await syncAssignedUserEmailsForProgramScope(row, row.assignedUserEmails);
    }

    // Keep Client One SPOC login identity aligned with SPOC & Communication.
    const spocChanged = ['spocName', 'spocNumber', 'spocEmail'].some(
      (key) => String(before[key] || '') !== String(row[key] || ''),
    );
    if (spocChanged) {
      try {
        const { findActiveAccessForMaster } = await import('../clientOne/clientOne.service.js');
        const { ensureSpocMemberForAccess } = await import('../clientOne/clientOne.members.js');
        const access = await findActiveAccessForMaster(row._id);
        if (access) {
          await ensureSpocMemberForAccess(access, row, { pinHash: access.pinHash || '' });
        }
      } catch {
        /* non-blocking — portal login still works after Rotate PIN / Generate PIN */
      }
    }

    await audit(req, 'camp_ops.client_master_update', 'camp_ops_client_master', row._id, before, row.toObject());
    const linkedUpdate = linkedUpdateSummary(clientRenameResult, programRenameResult);
    res.json({ data: { ...serializeClientMaster(row, client), ...(linkedUpdate ? { renamePropagation: linkedUpdate } : {}) } });
  })
);

router.delete(
  '/client-masters/:id',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    const before = row.toObject ? row.toObject() : { ...row };
    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'camp_ops_client_masters',
      doc: row,
      before,
      module: 'camp_ops',
      entityType: 'camp_ops_client_master',
      action: 'camp_ops.client_master_delete',
    });
    res.json({ message: 'Client master archived successfully', data: { ok: true } });
  })
);

const clientMasterPoUpload = multer({
  storage: createUploadStorage({
    destination: (_req, _file, cb) => cb(null, campUploadRoot),
    filename: multerStoredUploadFileNameWithPurpose('po'),
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    const name = String(file.originalname || '').toLowerCase();
    const allowed =
      mime === 'application/pdf'
      || mime.startsWith('image/')
      || mime.includes('word')
      || mime.includes('sheet')
      || mime.includes('excel')
      || /\.(pdf|png|jpe?g|webp|docx?|xlsx?)$/i.test(name);
    cb(allowed ? null : new Error('PO file type not allowed'), allowed);
  },
});

function unlinkPoFile(storedName) {
  if (!storedName) return;
  import('../../storage/persistUpload.js')
    .then(({ deleteLocalUpload }) => deleteLocalUpload(path.join(campUploadRoot, storedName)))
    .catch(() => {
      const full = path.join(campUploadRoot, storedName);
      try {
        if (fs.existsSync(full)) fs.unlinkSync(full);
      } catch {
        /* ignore */
      }
    });
}

function getCampTermsFilesMutable(row) {
  // Dedicated Agreement/Approval list only — never seed from PO uploads.
  if (!Array.isArray(row.campTermsFiles)) {
    row.campTermsFiles = collectDedicatedCampTermsFiles(row);
  }
  return row.campTermsFiles;
}

router.post(
  '/client-masters/:id/camp-terms-files',
  canRequest,
  attachCampUploadLimit,
  clientMasterPoUpload.array('files', 10),
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.anySafe),
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    const uploaded = Array.isArray(req.files) ? req.files : [];
    if (!uploaded.length) throw new AppError('At least one file is required', 400, 'VALIDATION_ERROR');

    const files = getCampTermsFilesMutable(row);
    for (const file of uploaded) {
      files.push({
        id: newCampTermsFileId(),
        fileName: file.originalname || file.filename,
        storedName: file.filename,
        mimeType: file.mimetype || 'application/octet-stream',
        fileSize: file.size || 0,
        url: `/uploads/camp-ops/${file.filename}`,
        uploadedAt: new Date().toISOString(),
      });
    }
    if (!row.campTerms || row.campTerms === 'none') {
      row.campTerms = 'approval_based';
    }
    syncCampTermsFileMirror(row);
    row.updatedById = actor(req).id;
    await row.save();
    await audit(req, 'camp_ops.client_master_camp_terms_files', 'camp_ops_client_master', row._id, null, {
      count: uploaded.length,
    });
    res.json({ data: withSignedPoFile(row) });
  })
);

router.get(
  '/client-masters/:id/camp-terms-files/:fileId',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const files = collectCampTermsFiles(row);
    const doc =
      files.find((f) => String(f.id) === String(req.params.fileId) || String(f.storedName) === String(req.params.fileId));
    if (!doc?.storedName) throw new AppError('File not found', 404, 'NOT_FOUND');
    const full = path.join(campUploadRoot, doc.storedName);
    res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${String(doc.fileName || doc.storedName).replace(/"/g, '')}"`
    );
    await pipeUploadToResponse(res, full, { contentType: doc.mimeType });
  })
);

router.delete(
  '/client-masters/:id/camp-terms-files/:fileId',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    const files = getCampTermsFilesMutable(row);
    const idx = files.findIndex(
      (f) => String(f.id) === String(req.params.fileId) || String(f.storedName) === String(req.params.fileId)
    );
    if (idx < 0) throw new AppError('File not found', 404, 'NOT_FOUND');
    const [removed] = files.splice(idx, 1);
    syncCampTermsFileMirror(row);
    row.updatedById = actor(req).id;
    await row.save();
    unlinkPoFile(removed?.storedName);
    await audit(req, 'camp_ops.client_master_camp_terms_file_delete', 'camp_ops_client_master', row._id, null, {
      fileId: req.params.fileId,
    });
    res.json({ data: withSignedPoFile(row) });
  })
);

router.post(
  '/client-masters/:id/portal-brand-image',
  canRequest,
  attachCampUploadLimit,
  clientMasterPoUpload.single('file'),
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.images),
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const client = await CampOpsClient.findOne({ _id: row.clientId, isDeleted: false });
    if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
    const file = req.file;
    if (!file) throw new AppError('Image file is required', 400, 'VALIDATION_ERROR');

    const previous = client.portalBrandImage || row.portalBrandImage;
    client.portalBrandImage = {
      id: newCampTermsFileId(),
      fileName: file.originalname || file.filename,
      storedName: file.filename,
      mimeType: file.mimetype || 'application/octet-stream',
      fileSize: file.size || 0,
      url: `/uploads/camp-ops/${file.filename}`,
      uploadedAt: new Date().toISOString(),
    };
    await client.save();
    await mirrorClientFixedFieldsToPrograms(client);
    if (previous?.storedName && previous.storedName !== client.portalBrandImage.storedName) {
      unlinkPoFile(previous.storedName);
    }
    const refreshed = await CampOpsClientMaster.findOne({ _id: row._id, isDeleted: false });
    await audit(req, 'camp_ops.client_portal_brand_image', 'camp_ops_client', client._id, null, {
      fileName: client.portalBrandImage.fileName,
      viaClientMasterId: row._id,
    });
    res.json({ data: serializeClientMaster(refreshed || row, client) });
  })
);

router.delete(
  '/client-masters/:id/portal-brand-image',
  canRequest,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const client = await CampOpsClient.findOne({ _id: row.clientId, isDeleted: false });
    if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
    const previous = client.portalBrandImage || row.portalBrandImage;
    client.portalBrandImage = null;
    await client.save();
    await mirrorClientFixedFieldsToPrograms(client);
    unlinkPoFile(previous?.storedName);
    const refreshed = await CampOpsClientMaster.findOne({ _id: row._id, isDeleted: false });
    await audit(req, 'camp_ops.client_portal_brand_image_delete', 'camp_ops_client', client._id, null, {
      viaClientMasterId: row._id,
    });
    res.json({ data: serializeClientMaster(refreshed || row, client) });
  })
);

function getPurchaseOrdersMutable(row) {
  const ensured = ensurePurchaseOrders(row);
  if (!Array.isArray(row.purchaseOrders) || !row.purchaseOrders.length) {
    row.purchaseOrders = ensured.purchaseOrders.map((po) => ({ ...po }));
  }
  return row.purchaseOrders;
}

function syncLegacyPoMirror(row) {
  const orders = Array.isArray(row.purchaseOrders) ? row.purchaseOrders : [];
  const combined = combinePurchaseOrders(orders);
  const first = orders[0] || null;
  row.poCombinedNet = combined.poCombinedNet;
  row.poCombinedGst = combined.poCombinedGst;
  row.poCombinedGross = combined.poCombinedGross;
  row.poNumber = first?.poNumber || '';
  row.poNetValue = first?.poNetValue ?? 0;
  row.poApplyGst18 = Boolean(first?.poApplyGst18);
  row.poGstAmount = first?.poGstAmount ?? 0;
  row.poGrossValue = first?.poGrossValue ?? 0;
  row.poIssueDate = first?.poIssueDate || '';
  row.poExpiryDate = first?.poExpiryDate || '';
  row.poFile = first?.poFile || first?.files?.[0] || null;
  // Keep active Camp Terms + agreement/approval attachments intact.
  // Only promote to po_based when terms were unset/none and meaningful POs exist.
  const currentTerms = normalizeCampTermsValue(row.campTerms);
  if (
    (!currentTerms || currentTerms === 'none')
    && orders.some(isMeaningfulPurchaseOrder)
  ) {
    row.campTerms = 'po_based';
  }
}

function syncCampTermsFileMirror(row) {
  // Agreement/approval uploads live on campTermsFiles only.
  // Never copy them onto poFile / purchaseOrders — that merges Agreement into PO Based.
  void row;
}

function ensurePoFilesArray(entry) {
  if (!entry) return [];
  if (!Array.isArray(entry.files)) {
    entry.files = entry.poFile?.storedName
      ? [normalizeCampTermsFile(entry.poFile, `${entry.id}-f-1`)].filter(Boolean)
      : [];
  }
  return entry.files;
}

function appendFilesToPoEntry(entry, uploaded = []) {
  const files = ensurePoFilesArray(entry);
  for (const file of uploaded) {
    files.push({
      id: newCampTermsFileId(),
      fileName: file.originalname || file.filename,
      storedName: file.filename,
      mimeType: file.mimetype || 'application/octet-stream',
      fileSize: file.size || 0,
      url: `/uploads/camp-ops/${file.filename}`,
      uploadedAt: new Date().toISOString(),
    });
  }
  entry.files = files;
  entry.poFile = files[0] || null;
  return files;
}

function findPoFileOnEntry(entry, fileId) {
  const files = ensurePoFilesArray(entry);
  return files.find(
    (f) => String(f.id) === String(fileId) || String(f.storedName) === String(fileId)
  );
}

function findPoEntry(row, poId) {
  const orders = getPurchaseOrdersMutable(row);
  if (poId) {
    const hit = orders.find((po) => String(po.id) === String(poId));
    if (hit) {
      ensurePoFilesArray(hit);
      return { orders, entry: hit };
    }
    // Prefer re-id of a sole / empty placeholder PO so uploading a file
    // never creates a blank sibling that wipes No./Value on the form refresh.
    const sole =
      orders.length === 1
        ? orders[0]
        : orders.find((po) => !isMeaningfulPurchaseOrder(po));
    if (sole) {
      sole.id = String(poId);
      ensurePoFilesArray(sole);
      return { orders, entry: sole };
    }
    const entry = {
      id: String(poId),
      poNumber: '',
      poNetValue: 0,
      poApplyGst18: false,
      poGstAmount: 0,
      poGrossValue: 0,
      poIssueDate: '',
      poExpiryDate: '',
      files: [],
      poFile: null,
    };
    orders.push(entry);
    return { orders, entry };
  }
  if (!orders.length) {
    const entry = {
      id: newPoId(),
      poNumber: '',
      poNetValue: 0,
      poApplyGst18: false,
      poGstAmount: 0,
      poGrossValue: 0,
      poIssueDate: '',
      poExpiryDate: '',
      files: [],
      poFile: null,
    };
    orders.push(entry);
    return { orders, entry };
  }
  ensurePoFilesArray(orders[0]);
  return { orders, entry: orders[0] };
}

async function sendPoFileResponse(res, doc) {
  if (!doc?.storedName) throw new AppError('No PO file attached', 404, 'NOT_FOUND');
  const full = path.join(campUploadRoot, doc.storedName);
  res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Disposition',
    `inline; filename="${String(doc.fileName || doc.storedName).replace(/"/g, '')}"`
  );
  await pipeUploadToResponse(res, full, { contentType: doc.mimeType });
}

router.get(
  '/client-masters/:id/po-file/:poId',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const { entry } = findPoEntry(row, req.params.poId);
    const files = ensurePoFilesArray(entry);
    await sendPoFileResponse(res, files[0] || entry?.poFile);
  })
);

router.get(
  '/client-masters/:id/po-file/:poId/:fileId',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const { entry } = findPoEntry(row, req.params.poId);
    const doc = findPoFileOnEntry(entry, req.params.fileId);
    await sendPoFileResponse(res, doc);
  })
);

router.get(
  '/client-masters/:id/po-file',
  canReadClientMaster,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    await assertClientIdAccess(req.user, row.clientId);
    await assertClientMasterAccess(req.user, row);
    const ensured = ensurePurchaseOrders(row);
    const doc = ensured.purchaseOrders[0]?.poFile || row.poFile;
    await sendPoFileResponse(res, doc);
  })
);

router.post(
  '/client-masters/:id/po-file/:poId',
  canRequest,
  attachCampUploadLimit,
  clientMasterPoUpload.fields([
    { name: 'files', maxCount: 10 },
    { name: 'poFile', maxCount: 1 },
  ]),
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.anySafe),
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    const uploaded = [
      ...(Array.isArray(req.files?.files) ? req.files.files : []),
      ...(Array.isArray(req.files?.poFile) ? req.files.poFile : []),
    ];
    if (!uploaded.length) throw new AppError('PO file is required', 400, 'VALIDATION_ERROR');

    const { entry } = findPoEntry(row, req.params.poId);
    appendFilesToPoEntry(entry, uploaded);
    syncLegacyPoMirror(row);
    row.updatedById = actor(req).id;
    await row.save();
    await audit(req, 'camp_ops.client_master_po_file', 'camp_ops_client_master', row._id, null, {
      count: uploaded.length,
      poId: entry.id,
    });
    res.json({ data: withSignedPoFile(row) });
  })
);

router.post(
  '/client-masters/:id/po-file',
  canRequest,
  attachCampUploadLimit,
  clientMasterPoUpload.fields([
    { name: 'files', maxCount: 10 },
    { name: 'poFile', maxCount: 1 },
  ]),
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.anySafe),
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    const uploaded = [
      ...(Array.isArray(req.files?.files) ? req.files.files : []),
      ...(Array.isArray(req.files?.poFile) ? req.files.poFile : []),
    ];
    if (!uploaded.length) throw new AppError('PO file is required', 400, 'VALIDATION_ERROR');

    const { entry } = findPoEntry(row, null);
    appendFilesToPoEntry(entry, uploaded);
    syncLegacyPoMirror(row);
    row.updatedById = actor(req).id;
    await row.save();
    await audit(req, 'camp_ops.client_master_po_file', 'camp_ops_client_master', row._id, null, {
      count: uploaded.length,
      poId: entry.id,
    });
    res.json({ data: withSignedPoFile(row) });
  })
);

router.delete(
  '/client-masters/:id/po-file/:poId/:fileId',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    const { entry } = findPoEntry(row, req.params.poId);
    const files = ensurePoFilesArray(entry);
    const idx = files.findIndex(
      (f) =>
        String(f.id) === String(req.params.fileId)
        || String(f.storedName) === String(req.params.fileId)
    );
    if (idx < 0) throw new AppError('File not found', 404, 'NOT_FOUND');
    const [removed] = files.splice(idx, 1);
    entry.files = files;
    entry.poFile = files[0] || null;
    syncLegacyPoMirror(row);
    row.updatedById = actor(req).id;
    await row.save();
    unlinkPoFile(removed?.storedName);
    await audit(req, 'camp_ops.client_master_po_file_delete', 'camp_ops_client_master', row._id, null, {
      ok: true,
      poId: req.params.poId,
      fileId: req.params.fileId,
    });
    res.json({ data: withSignedPoFile(row) });
  })
);

router.delete(
  '/client-masters/:id/po-file/:poId',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    const { entry } = findPoEntry(row, req.params.poId);
    const files = ensurePoFilesArray(entry);
    const removedNames = files.map((f) => f.storedName).filter(Boolean);
    if (entry) {
      entry.files = [];
      entry.poFile = null;
    }
    syncLegacyPoMirror(row);
    row.updatedById = actor(req).id;
    await row.save();
    removedNames.forEach(unlinkPoFile);
    await audit(req, 'camp_ops.client_master_po_file_delete', 'camp_ops_client_master', row._id, null, {
      ok: true,
      poId: req.params.poId,
    });
    res.json({ data: withSignedPoFile(row) });
  })
);

router.delete(
  '/client-masters/:id/po-file',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await CampOpsClientMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Client master not found', 404, 'NOT_FOUND');
    const { entry } = findPoEntry(row, null);
    const files = ensurePoFilesArray(entry);
    const removedNames = [
      ...files.map((f) => f.storedName),
      entry?.poFile?.storedName,
      row.poFile?.storedName,
    ].filter(Boolean);
    if (entry) {
      entry.files = [];
      entry.poFile = null;
    }
    row.poFile = null;
    syncLegacyPoMirror(row);
    row.updatedById = actor(req).id;
    await row.save();
    [...new Set(removedNames)].forEach(unlinkPoFile);
    await audit(req, 'camp_ops.client_master_po_file_delete', 'camp_ops_client_master', row._id, null, {
      ok: true,
    });
    res.json({ data: withSignedPoFile(row) });
  })
);

/* -------------------------------------------------------------------------- */
/* Import                                                                     */
/* -------------------------------------------------------------------------- */

router.get(
  '/import/fields',
  canRead,
  asyncHandler(async (_req, res) => {
    res.json({
      fields: CAMP_IMPORT_FIELDS,
      standardMapping: STANDARD_IMPORT_MAPPING,
      isSuperAdmin: false,
    });
  })
);

router.get(
  '/import/templates',
  canRead,
  asyncHandler(async (_req, res) => {
    const data = await CampOpsImportTemplate.find({ isDeleted: false }).sort('-updatedAt');
    res.json({ data });
  })
);

router.post(
  '/import/templates',
  canRequest,
  asyncHandler(async (req, res) => {
    const name = trimStr(req.body?.name);
    const mapping = req.body?.mapping && typeof req.body.mapping === 'object' ? req.body.mapping : {};
    if (!name) throw new AppError('Template name is required', 400, 'VALIDATION_ERROR');
    const a = actor(req);
    const row = await CampOpsImportTemplate.create({
      name,
      mapping,
      createdById: a.id,
      createdByEmail: a.email,
    });
    res.status(201).json({ data: row });
  })
);

router.delete(
  '/import/templates/:id',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await CampOpsImportTemplate.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Template not found', 404, 'NOT_FOUND');
    const before = row.toObject ? row.toObject() : { ...row };
    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'camp_ops_import_templates',
      doc: row,
      before,
      module: 'camp_ops',
      entityType: 'CampOpsImportTemplate',
      action: 'camp_ops.import_template_delete',
    });
    res.json({ data: { ok: true } });
  })
);

router.get(
  '/import/sample',
  canRead,
  asyncHandler(async (_req, res) => {
    const headers = CAMP_IMPORT_FIELDS.map((f) => f.label);
    // Keep sample cells aligned 1:1 with CAMP_IMPORT_FIELDS / Create Camp form labels.
    // Columns after Expected Patients: TM/AM/RM/ZM/PM Name + Number (at least one level required).
    const rows = [
      [
        'Import',
        'Acme Pharma',
        'Screening',
        'BMD',
        '01-08-2026',
        '30-07-2026',
        '09:00',
        '12:00',
        'Dr Example',
        'D001',
        'General Practitioner',
        '12 Main Street',
        '400001',
        'Mumbai',
        '40',
        'Rep One',
        '9999999999',
        'Area Lead',
        '9888888888',
        '',
        '',
        '',
        '',
        '',
        '',
      ],
      [
        'Email',
        'Acme Pharma',
        'Oncology',
        'Neuro & Physio',
        '15-08-2026',
        '10-08-2026',
        '10:00',
        '14:00',
        'Dr Sharma',
        'D002',
        'Orthopedics',
        '45 Park Avenue',
        '411001',
        'Pune',
        '25',
        '',
        '',
        'Rep Two',
        '9888888888',
        '',
        '',
        '',
        '',
        'Product Lead',
        '9777777777',
      ],
    ];
    sendCsv(res, 'camp-import-sample.csv', headers, rows);
  })
);

router.post(
  '/import/parse',
  canRequest,
  importRateLimiter,
  excelUpload.single('file'),
  asyncHandler(async (req, res) => {
    if (req.file) {
      assertSpreadsheetUpload(req.file);
      const parsed = await parsePasteImportFile(req.file);
      const fileName = req.file.originalname || 'upload';
      res.json({
        fileName,
        sheetName: parsed.sheetName,
        headers: parsed.headers,
        sampleRows: parsed.sampleRows,
        totalRows: parsed.totalRows,
        suggestions: parsed.suggestions,
        rows: parsed.rows,
        mapping: parsed.mapping,
        columnResults: parsed.columnResults,
        unmappedHeaders: parsed.unmappedHeaders,
        unmappedFields: parsed.unmappedFields,
        fields: parsed.fields,
        standardMapping: parsed.standardMapping,
        missingStandardHeaders: parsed.missingRequiredFields,
        isSuperAdmin: false,
      });
      return;
    }

    const headers = Array.isArray(req.body?.headers) ? req.body.headers : [];
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const columnMatch = headers.length ? matchImportColumns(headers) : {
      mapping: {},
      suggestions: {},
      columnResults: [],
      unmappedHeaders: [],
      unmappedFields: [],
      missingRequiredFields: [],
    };

    res.json({
      fileName: req.body?.fileName || 'upload',
      sheetName: req.body?.sheetName || 'Sheet1',
      headers,
      sampleRows: rows.slice(0, 5),
      totalRows: rows.length,
      suggestions: columnMatch.suggestions,
      rows,
      mapping: columnMatch.mapping,
      columnResults: columnMatch.columnResults || [],
      unmappedHeaders: columnMatch.unmappedHeaders || [],
      unmappedFields: columnMatch.unmappedFields || [],
      standardMapping: STANDARD_IMPORT_MAPPING,
      missingStandardHeaders: columnMatch.missingRequiredFields || [],
      isSuperAdmin: false,
    });
  })
);

router.post(
  '/import/preview',
  canRequest,
  asyncHandler(async (req, res) => {
    const { rows, mapping, defaultClientName = '' } = req.body || {};
    if (!Array.isArray(rows) || !mapping) {
      throw importAppError('ROWS_MAPPING_REQUIRED');
    }
    const mappedRows = mapImportRows(rows, mapping, defaultClientName);
    const enrichedRows = await enrichMappedImportRowsFromPin(mappedRows);
    const { validRows, invalidRows } = await validateMappedImportRowsWithClientMaster(enrichedRows);

    const clients = await CampOpsClient.find({ isDeleted: false });
    const clientMap = new Map(clients.map((c) => [String(c.name || '').toLowerCase(), c]));
    const creatableRows = [];
    const duplicateRows = [];

    for (const row of validRows) {
      const client = clientMap.get(String(row.clientName || '').toLowerCase());
      if (!client) {
        creatableRows.push(row);
        continue;
      }
      const hit = await findImportDuplicateToSkip({ client, row });
      if (hit) {
        duplicateRows.push({
          ...row,
          duplicateOf: hit.flag,
          errors: [...(row.errors || []), hit.reason],
        });
        continue;
      }
      creatableRows.push(row);
    }

    res.json({
      summary: {
        total: mappedRows.length,
        valid: creatableRows.length,
        invalid: invalidRows.length,
        duplicates: duplicateRows.length,
      },
      validRows: creatableRows,
      invalidRows,
      duplicateRows,
      mapping,
    });
  })
);

router.post(
  '/import/confirm',
  canRequest,
  asyncHandler(async (req, res) => {
    const { rows, mapping, defaultClientName = '' } = req.body || {};
    if (!Array.isArray(rows) || !mapping) {
      throw importAppError('ROWS_MAPPING_REQUIRED');
    }
    const mappedRows = mapImportRows(rows, mapping, defaultClientName);
    const enrichedRows = await enrichMappedImportRowsFromPin(mappedRows);
    const { validRows, invalidRows } = await validateMappedImportRowsWithClientMaster(enrichedRows);
    if (!validRows.length) {
      throw importAppError('NO_VALID_ROWS', 400, 'VALIDATION_ERROR', { invalidRows });
    }

    const clients = await CampOpsClient.find({ isDeleted: false });
    const clientMap = new Map(clients.map((c) => [c.name.toLowerCase(), c]));
    const a = actor(req);
    const created = [];
    const createdCamps = [];
    const skipped = [];

    for (const row of validRows) {
      const client = clientMap.get(row.clientName.toLowerCase());
      if (!client) {
        skipped.push({
          rowNumber: row.rowNumber,
          clientName: row.clientName,
          reason: `Client "${row.clientName}" is not configured in Client Master`,
          skipReason: 'missing_client',
        });
        continue;
      }

      const schedule = resolveCampSchedule({
        startTime: row.startTime,
        endTime: row.endTime,
        durationHours: row.durationHours,
      });
      assertHistoricalCampDatesAllowed(req.user, req.permissions, {
        campDate: row.campDate,
        requestDate: row.requestDate,
      });
      assertRequestDateNotFuture(row.requestDate);
      await assertClientIdAccess(req.user, client._id);

      // Never update/replace an existing camp — skip identity matches unchanged.
      const dupHit = await findImportDuplicateToSkip({ client, row });
      if (dupHit) {
        skipped.push({
          rowNumber: row.rowNumber,
          clientName: row.clientName,
          campId: dupHit.duplicate.campId,
          reason: dupHit.reason,
          skipReason: 'duplicate',
        });
        continue;
      }

      const tracking = captureSubmissionTracking();
      const contactFields = resolveContactPersonFields(row);
      let camp;
      try {
        camp = await createCampEnsuringNoDuplicate(CampOpsCamp, formatCampTextPayload({
          campId: await generateCampId(row.campDate),
          clientId: client._id,
          clientName: client.name,
          campaignName: normalizeCampName(row.campaignName),
          campaignType: row.campaignType || 'Screening',
          doctorName: row.doctorName,
          doctorCode: row.doctorCode,
          speciality: row.speciality || '',
          hospitalName: row.hospitalName || '',
          campAddress: row.campAddress,
          city: row.city,
          district: row.district || row.city || '',
          state: row.state,
          pincode: row.pincode,
          hq: row.hq || row.city || '',
          zone: row.zone || '',
          campDate: row.campDate,
          requestDate: row.requestDate || localTodayIso(),
          lifecycleStage: 'request',
          ...schedule,
          startTimeMissing: isStartTimeMissing(row),
          bulkBooking: true,
          expectedPatients: row.expectedPatients || 0,
          ...contactFields,
          remarks: row.remarks || '',
          source: normalizeImportSource(row.source, 'excel'),
          status: 'pending_review',
          createdById: a.id,
          createdByEmail: a.email,
          ...tracking,
        }), {
          client,
          row: {
            clientName: client.name,
            doctorName: row.doctorName,
            campaignType: row.campaignType,
            campDate: row.campDate,
            startTime: schedule.startTime,
          },
        });
      } catch (err) {
        if (err instanceof CampDuplicateError) {
          // Race / concurrent create — still do not mutate the existing camp.
          skipped.push({
            rowNumber: row.rowNumber,
            clientName: row.clientName,
            campId: err.existingCamp?.campId,
            reason: err.message,
            skipReason: 'duplicate',
          });
          continue;
        }
        throw err;
      }
      createdCamps.push(camp);
      created.push(await enrichCamp(camp));
    }

    await notifyCampCreates(createdCamps, a.id);

    // Per-camp create rows so Activity Log shows each imported camp, not only the bulk summary.
    await auditCampCreates(req, createdCamps, { source: 'Import' });

    await audit(req, 'camp_ops.import_confirm', 'camp_ops_import', null, null, {
      created: created.length,
      skipped: skipped.length,
      skippedDuplicates: skipped.filter((s) => s.skipReason === 'duplicate').length,
      invalid: invalidRows.length,
      campIds: createdCamps.map((c) => c.campId).filter(Boolean),
    }, { source: 'Import' });

    await notifyCampBulkSummary({
      action: 'import',
      actorId: a.id,
      success: created.map((c) => ({ id: c._id || c.id, campId: c.campId })),
      skipped,
      failed: invalidRows.map((row) => ({
        id: row.rowNumber,
        reason: row.errors?.[0] || row.reason || 'Invalid row',
      })),
    });

    res.status(201).json({
      message: 'Import completed',
      summary: {
        created: created.length,
        skipped: skipped.length,
        skippedDuplicates: skipped.filter((s) => s.skipReason === 'duplicate').length,
        invalid: invalidRows.length,
      },
      created,
      skipped,
      invalidRows,
    });
  })
);

/* -------------------------------------------------------------------------- */
/* Communications                                                             */
/* -------------------------------------------------------------------------- */

router.get('/communications/email/status', canRead, asyncHandler(handleEmailStatus));

router.get('/communications/email/config', canRead, asyncHandler(handleEmailConfigGet));

router.put('/communications/email/config', canApprove, asyncHandler(handleEmailConfigPut));

router.post('/communications/email/sync', canRequest, asyncHandler(handleEmailSync));

router.get('/communications/email/messages', canRead, asyncHandler(handleEmailMessagesList));

router.get('/communications/email/messages/:id', canRead, asyncHandler(handleEmailMessageGet));

router.post('/communications/email/messages/:id/extract', canRequest, asyncHandler(handleEmailExtract));

router.put('/communications/email/messages/:id/preview', canRequest, asyncHandler(handleEmailPreviewSave));

router.post('/communications/email/messages/:id/process', canRequest, asyncHandler(handleEmailProcess));

router.post('/communications/email/messages/:id/archive', canRequest, asyncHandler(handleEmailArchive));

router.post('/communications/email/messages/:id/restore', canRequest, asyncHandler(handleEmailRestore));

function preserveMultilineText(value) {
  // Do not use trimStr/cleanSpaces — those collapse newlines and break paste label parsing.
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

router.post(
  '/communications/paste/extract',
  canRequest,
  asyncHandler(async (req, res) => {
    const text = preserveMultilineText(req.body?.text);
    if (!text) throw new AppError('Paste text is required', 400, 'VALIDATION_ERROR');
    const defaults = {
      clientName: trimStr(req.body?.clientName),
      campaignType: trimStr(req.body?.campaignType),
      campaignName: trimStr(req.body?.campaignName),
    };
    const data = await extractManualPastePreview({
      text,
      defaults,
      user: req.user,
      referenceDate: trimStr(req.body?.referenceDate) || null,
      timezone: trimStr(req.body?.timezone) || 'Asia/Kolkata',
    });
    res.json({ data });
  })
);

/**
 * Preview-only hybrid event extractor (deterministic → OpenAI fallback).
 * Never writes camps — feed results into /communications/paste/process after review.
 */
router.post(
  '/communications/event-extractor/extract',
  canRequest,
  asyncHandler(async (req, res) => {
    const text = preserveMultilineText(req.body?.text);
    if (!text) throw new AppError('Paste text is required', 400, 'VALIDATION_ERROR');
    const defaults = {
      clientName: trimStr(req.body?.clientName) || 'Unassigned Client',
      campaignType: trimStr(req.body?.campaignType) || 'Screening',
      campaignName: trimStr(req.body?.campaignName) || 'BMD',
    };
    // Allow standalone extractor calls without full paste context by using safe defaults
    // when omitted — still never persists without /paste/process.
    const data = await extractManualPastePreview({
      text,
      defaults: {
        clientName: trimStr(req.body?.clientName) || defaults.clientName,
        campaignType: trimStr(req.body?.campaignType) || defaults.campaignType,
        campaignName: trimStr(req.body?.campaignName) || defaults.campaignName,
      },
      user: req.user,
      referenceDate: trimStr(req.body?.referenceDate) || null,
      timezone: trimStr(req.body?.timezone) || 'Asia/Kolkata',
    });
    res.json({
      data: {
        status: data.bodyPreview?.some((r) => r.extraction?.status === 'CONFLICT')
          ? 'CONFLICT'
          : data.bodyPreview?.every((r) => r.valid)
            ? 'READY'
            : 'REVIEW_REQUIRED',
        events: data.bodyPreview || [],
        warnings: (data.bodyPreview || []).flatMap((r) => r.extraction?.warnings || r.errors || []),
        conflicts: (data.bodyPreview || []).flatMap((r) => r.extraction?.conflicts || []),
        confidence: data.bodyPreview?.[0]?.extraction?.confidence ?? null,
        summary: data.summary,
        referenceDate: data.referenceDate,
        timezone: data.timezone,
        extractedAt: data.extractedAt,
      },
    });
  })
);

router.post(
  '/communications/paste/parse-file',
  canRequest,
  importRateLimiter,
  excelUpload.single('file'),
  asyncHandler(async (req, res) => {
    assertSpreadsheetUpload(req.file);
    const parsed = await parsePasteImportFile(req.file, {
      fieldKeys: CAMP_PASTE_TABULAR_FIELD_KEYS,
    });
    const fileName = req.file.originalname || 'upload';
    res.json({
      data: {
        ...parsed,
        fileName,
      },
    });
  })
);

router.post(
  '/communications/paste/extract-file',
  canRequest,
  importRateLimiter,
  excelUpload.single('file'),
  asyncHandler(async (req, res) => {
    assertSpreadsheetUpload(req.file);
    const defaults = {
      clientName: trimStr(req.body?.clientName),
      campaignType: trimStr(req.body?.campaignType),
      campaignName: trimStr(req.body?.campaignName),
    };
    let mapping = {};
    if (req.body?.mapping) {
      try {
        mapping = typeof req.body.mapping === 'string'
          ? JSON.parse(req.body.mapping)
          : req.body.mapping;
      } catch {
        throw new AppError('Invalid mapping JSON', 400, 'VALIDATION_ERROR');
      }
    }
    const data = await extractPasteImportPreview({
      file: req.file,
      fileName: req.file.originalname || 'upload',
      defaults,
      mapping,
    });
    res.json({ data });
  })
);

router.post(
  '/communications/paste/extract-rows',
  canRequest,
  asyncHandler(async (req, res) => {
    const data = await extractPasteImportPreviewFromRows({
      rows: req.body?.rows,
      headers: req.body?.headers,
      fileName: trimStr(req.body?.fileName) || 'upload',
      sheetName: trimStr(req.body?.sheetName) || 'Sheet1',
      mapping: req.body?.mapping || {},
      defaults: {
        clientName: trimStr(req.body?.clientName),
        campaignType: trimStr(req.body?.campaignType),
        campaignName: trimStr(req.body?.campaignName),
      },
    });
    res.json({ data });
  })
);

router.get(
  '/communications/parser/configs',
  canRead,
  asyncHandler(async (_req, res) => {
    const configs = listClientParserConfigs().map((cfg) => ({
      clientId: cfg.clientId,
      clientName: cfg.clientName,
      parserMode: cfg.parserMode,
    }));
    res.json({ data: configs });
  }),
);

router.post(
  '/communications/parser/parse',
  canRequest,
  asyncHandler(async (req, res) => {
    const data = await parseCampRequestWithValidation(
      {
        text: preserveMultilineText(req.body?.text),
        clientId: trimStr(req.body?.clientId),
        clientName: trimStr(req.body?.clientName),
        storeAudit: req.body?.storeAudit !== false,
      },
      actor(req),
    );
    res.json({ data });
  }),
);

router.post(
  '/communications/parser/process',
  canRequest,
  asyncHandler(async (req, res) => {
    const parsedFields = req.body?.parsedFields || req.body?.parsed_fields;
    if (!parsedFields) {
      throw new AppError('parsedFields is required', 400, 'VALIDATION_ERROR');
    }
    const defaults = {
      clientName: trimStr(req.body?.clientName),
      campaignType: trimStr(req.body?.campaignType),
      campaignName: trimStr(req.body?.campaignName),
    };
    const pinMaster = req.body?.pinMaster || req.body?.pin_master || null;
    const row = parsedFieldsToCampRow(parsedFields, defaults, pinMaster);
    // Infer address from city/state when parser only captured pin + locality.
    if (!row.campAddress && (row.city || row.state || row.pincode)) {
      row.campAddress = [row.city, row.district, row.state, row.pincode].filter(Boolean).join(', ');
    }
    const { validRows, invalidRows } = await validateMappedImportRowsWithClientMaster([row]);
    if (!validRows.length) {
      throw new AppError(
        (invalidRows[0]?.errors || ['Invalid camp data']).join('. '),
        400,
        'VALIDATION_ERROR',
      );
    }
    const client = await resolveClientFromBody(
      { clientName: validRows[0].clientName || 'Unassigned' },
      { allowCreate: false },
    );
    if (!client?._id) {
      throw new AppError(
        `Client "${validRows[0].clientName}" is not configured in Client Master`,
        400,
        'VALIDATION_ERROR',
      );
    }
    const payload = campPayloadFromBody(
      { ...validRows[0], source: 'parser', clientName: client?.name || validRows[0].clientName },
      null,
      client,
    );
    assertHistoricalCampDatesAllowed(req.user, req.permissions, {
      campDate: payload.campDate,
      requestDate: payload.requestDate,
    });
    assertRequestDateNotFuture(payload.requestDate);
    await assertClientIdAccess(req.user, client?._id || payload.clientId);

    const tracking = captureSubmissionTracking();
    let camp;
    try {
      camp = await createCampEnsuringNoDuplicate(CampOpsCamp, {
        ...payload,
        campId: await generateCampId(payload.campDate),
        status: 'pending_review',
        lifecycleStage: 'request',
        source: 'parser',
        createdById: actor(req).id,
        createdByEmail: actor(req).email,
        ...tracking,
      }, {
        client,
        row: {
          clientName: client.name,
          doctorName: payload.doctorName,
          campaignType: payload.campaignType,
          campDate: payload.campDate,
          startTime: payload.startTime,
        },
      });
    } catch (err) {
      if (err instanceof CampDuplicateError) {
        throw new AppError(err.message, 409, 'DUPLICATE_CAMP');
      }
      throw err;
    }
    await audit(req, 'camp_ops.create', 'camp_ops_camp', camp._id, null, camp.toObject());
    await notifyCampCreates([camp], actor(req).id);
    res.status(201).json({
      data: withCampSchedule(camp),
      message: `Created camp ${camp.campId} from parser output`,
    });
  }),
);

router.post(
  '/communications/paste/process',
  canRequest,
  asyncHandler(async (req, res) => {
    const defaults = {
      clientName: trimStr(req.body?.clientName),
      campaignType: trimStr(req.body?.campaignType),
      campaignName: trimStr(req.body?.campaignName),
    };
    const data = await processManualPaste(
      {
        previewData: req.body?.previewData,
        text: preserveMultilineText(req.body?.text),
        defaults,
      },
      actor(req),
      { resolveClientFromBody, campPayloadFromBody, user: req.user, permissions: req.permissions },
    );
    await auditCampCreates(req, data.createdCamps || [], { source: 'UI' });
    const { createdCamps: _createdCamps, ...publicData } = data;
    res.json({
      data: publicData,
      message: `Created ${data.created} camp(s) from pasted content`,
    });
  })
);

/* -------------------------------------------------------------------------- */
/* Users (compat)                                                             */
/* -------------------------------------------------------------------------- */

router.get(
  '/users/roles',
  canRead,
  asyncHandler(async (_req, res) => {
    res.json({ data: CAMP_OPS_ROLE_CATALOG });
  })
);

router.get(
  '/users',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = { isDeleted: false };
    if (req.query.activeOnly === '1' || req.query.activeOnly === 'true') {
      filter.isActive = { $ne: false };
    }
    const search = trimStr(req.query.search || req.query.q);
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      filter.$or = [
        { fullName: regex },
        { name: regex },
        { email: regex },
        { username: regex },
      ];
    }
    try {
      const [users, total] = await Promise.all([
        User.find(filter)
          .populate('roleIds', 'name permissions')
          .sort('-createdAt')
          .skip(skip)
          .limit(limit)
          .select('-passwordHash'),
        User.countDocuments(filter),
      ]);
      const data = users.map((u) => {
        const obj = u.toObject ? u.toObject() : { ...u };
        delete obj.passwordHash;
        const roles = (obj.roleIds || [])
          .map((r) => (typeof r === 'object' ? r.name : ''))
          .filter(Boolean);
        const roleLabel = roles.join(', ') || '—';
        return {
          _id: obj._id,
          id: obj._id,
          name: obj.fullName || obj.name || '',
          fullName: obj.fullName || obj.name || '',
          email: obj.email || '',
          username: obj.username || '',
          isActive: obj.isActive !== false,
          phone: obj.phone || '',
          role: roleLabel,
          roles: roles.map((name) => ({ name })),
        };
      });
      res.json(paginated(data, total, page, limit));
    } catch {
      res.json(paginated([], 0, page, limit));
    }
  })
);

export default router;
