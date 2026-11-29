import { Router } from 'express';
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { authenticate, requirePermission, requireAdmin, requireDeleteAccess } from '../../middleware/auth.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { assignPreservingExisting } from '../../store/dataIntegrity.js';
import { PERMISSIONS } from '../../config/constants.js';
import {
  assertApprovalAuthority,
  resolveApprovalSubject,
} from '../users/approvalAuthority.js';
import { env } from '../../config/env.js';
import { writeAudit } from '../../utils/audit.js';
import { nextSequence } from '../../utils/counters.js';
import { FinanceCommercialDocument } from './finance.model.js';
import { COMMERCIAL_DOC_STATUSES } from './finance.constants.js';
import { applyArchiveListFilter } from '../retention/archivePolicy.js';
import { DOCUMENT_NUMBER_LABELS, DOCUMENT_NUMBER_STANDARDS, documentNumberPeriod, releaseCommercialDocumentNumber, validateManualDocumentNumber } from './documentNumbering.js';
import { sendExcel } from '../../utils/excelExport.js';
import { MAX_EXPORT_ROWS } from '../../utils/spreadsheetLimits.js';
import { commercialDocumentDateRange } from './commercialDocumentDateRange.js';
import { commercialExportValue } from './commercialDocumentExport.js';
import {
  assertApprovable,
  assertCancellable,
  assertOrgMasterEditor,
  assertEditableStatus,
  assertIssuable,
  assertRejectable,
  assertSubmittable,
  assignCommercialDocumentNumber,
  applyDraftDocumentNumber,
  correctIssuedDocumentNumber,
  assertDocumentNumberAvailable,
  assertDocumentCodeAvailable,
  resolveDocumentCode,
  applyCommercialPayment,
  extractBuilderExtras,
  fiscalYearLabel,
  getOrCreateOrgProfile,
  listOrgProfiles,
  resolveOrgProfileId,
  createOrgProfile,
  orgSourceForDocument,
  freezeOrgSnapshotOnIssue,
  mergeOrgProfile,
  nextProformaNumber,
  nextPurchaseOrderNumber,
  normalizeCommercialStage,
  normalizeClientInvoicePayload,
  normalizeCreditNotePayload,
  normalizeDebitNotePayload,
  normalizeDeliveryChallanPayload,
  normalizeBillOfSupplyPayload,
  normalizeQuotationPayload,
  normalizeProformaPayload,
  normalizePurchaseOrderPayload,
  nextClientInvoiceNumber,
  nextCreditNoteNumber,
  nextDebitNoteNumber,
  nextDeliveryChallanNumber,
  nextBillOfSupplyNumber,
  nextQuotationNumber,
  resolveCommercialDisplayStatus,
  seedLifecycleStatusIfBlank,
  applyCommercialLifecycleStatus,
  isManualLifecycleStatusType,
  toAmount,
  todayIso,
  addDaysIso,
  trimStr,
  validateClientInvoicePayload,
  validateCreditNotePayload,
  validateDebitNotePayload,
  validateDeliveryChallanPayload,
  validateBillOfSupplyPayload,
  validateQuotationPayload,
  validateProformaPayload,
  validatePurchaseOrderPayload,
  usesIgst,
} from './financeCommercial.service.js';
import { buildProformaPdfBuffer } from './proformaPdf.js';
import { buildPurchaseOrderPdfBuffer } from './purchaseOrderPdf.js';
import { buildClientInvoicePdfBuffer } from './clientInvoicePdf.js';
import { buildCreditNotePdfBuffer } from './creditNotePdf.js';
import { buildDebitNotePdfBuffer } from './debitNotePdf.js';
import { buildDeliveryChallanPdfBuffer } from './deliveryChallanPdf.js';
import { buildBillOfSupplyPdfBuffer } from './billOfSupplyPdf.js';
import { buildQuotationPdfBuffer } from './quotationPdf.js';
import { uploadDir } from '../../config/paths.js';
import { createUploadStorage } from '../../storage/createUploadStorage.js';
import { ensureUploadCommit } from '../../storage/uploadLifecycle.js';
import { pipeUploadToResponse } from '../../storage/serveUpload.js';
import { escapeRegex } from '../../utils/escapeRegex.js';
import {
  assertCommercialDocWithinPoBalance,
  computeClientMasterPoUtilization,
} from './poUtilization.service.js';
import { notifyEvent } from '../notifications/notifyEvent.js';
import { notifyCommercialDecision, notifyCommercialSubmitted } from './financeRmNotify.js';
import { buildAuditChanges } from '../notifications/fieldDiff.js';
import { NOTIFICATION_PRIORITIES } from '../notifications/notificationCatalog.js';
import { requireSafeUploads, UPLOAD_RULES } from '../../utils/rejectUnsafeUpload.js';

const uploadRoot = uploadDir('finance');

const ALLOWED_COMMERCIAL_MIMES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

const ALLOWED_COMMERCIAL_EXTENSIONS = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx']);

const storage = createUploadStorage({
  destination: (_req, _file, cb) => cb(null, uploadRoot),
});

const upload = multer({
  storage,
  limits: { fileSize: env.uploadMaxBytes },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const okMime = ALLOWED_COMMERCIAL_MIMES.has(file.mimetype);
    const okExt = ALLOWED_COMMERCIAL_EXTENSIONS.has(ext);
    if (!okMime || !okExt) {
      return cb(new AppError('Only PDF, Word, or Excel files are allowed', 400, 'INVALID_FILE'));
    }
    cb(null, true);
  },
});

const router = Router();
router.use(authenticate);

const canRead = requirePermission(PERMISSIONS.FINANCE_READ, PERMISSIONS.FINANCE_WRITE);
const canWrite = requirePermission(PERMISSIONS.FINANCE_WRITE);

router.get(
  '/po-utilization',
  canRead,
  asyncHandler(async (req, res) => {
    const data = await computeClientMasterPoUtilization({
      clientMasterId: req.query.clientMasterId,
      poId: req.query.poId || null,
      excludeDocId: req.query.excludeDocId || null,
    });
    res.json({ data });
  })
);

const COMMERCIAL_DOC_TYPES = [
  'client_invoice',
  'purchase_order',
  'proforma',
  'quotation',
  'credit_note',
  'debit_note',
  'delivery_challan',
  'bill_of_supply',
];

async function orgProfileIdsForListQuery(rawId) {
  const id = trimStr(rawId);
  if (!id) return null;
  const profile = await resolveOrgProfileId(id);
  const ids = new Set([id, String(profile._id)]);
  if (profile.isDefault) ids.add('default');
  return [...ids];
}

function commercialListFilter(req, orgProfileIds = null) {
  const filter = { isDeleted: false };
  applyArchiveListFilter(filter, req.query);
  const type = trimStr(req.query.documentType);
  if (type && COMMERCIAL_DOC_TYPES.includes(type)) {
    filter.documentType = type;
  } else {
    filter.documentType = { $in: COMMERCIAL_DOC_TYPES };
  }
  const stageFilter = trimStr(req.query.status);
  if (stageFilter) {
    if (stageFilter === 'Drafting' || stageFilter === 'Draft') {
      filter.status = { $in: ['Draft', 'Uploaded'] };
    } else if (stageFilter === 'Issued') {
      filter.status = { $in: ['Issued', 'Approved'] };
    } else {
      filter.status = stageFilter;
    }
  }
  if (req.query.q) {
    const re = new RegExp(escapeRegex(String(req.query.q)), 'i');
    filter.$or = [
      { docKey: re },
      { documentNumber: re },
      { recipientName: re },
      { projectName: re },
      { servicePeriod: re },
    ];
  }
  if (Array.isArray(orgProfileIds) && orgProfileIds.length) {
    const orgClause = {
      $or: [
        { orgProfileId: { $in: orgProfileIds } },
        { 'orgSnapshot.orgProfileId': { $in: orgProfileIds } },
      ],
    };
    if (filter.$or) {
      filter.$and = [{ $or: filter.$or }, orgClause];
      delete filter.$or;
    } else {
      Object.assign(filter, orgClause);
    }
  }
  const dateRange = commercialDocumentDateRange(req.query.dateFrom, req.query.dateTo);
  if (dateRange) filter.documentDate = dateRange;
  return filter;
}

async function exportCommercialDocuments(req, res) {
  const orgProfileIds = await orgProfileIdsForListQuery(req.query.orgProfileId);
  const filter = commercialListFilter(req, orgProfileIds);
  const paymentStatus = trimStr(req.query.paymentStatus);
  const sortSpec = '-documentDate';
  let rows = await FinanceCommercialDocument.find(filter)
    .select('-builderForm')
    .sort(sortSpec)
    .limit(MAX_EXPORT_ROWS);
  if (paymentStatus) {
    rows = rows.filter((row) => resolveCommercialDisplayStatus(row) === paymentStatus);
  }
  const columns = [
    { key: 'documentNumber', label: 'Number' },
    { key: 'documentType', label: 'Type' },
    { key: 'recipientName', label: 'Recipient' },
    { key: 'reference', label: 'Reference' },
    { key: 'documentDate', label: 'Date' },
    { key: 'grandTotal', label: 'Amount' },
    { key: 'paidAmount', label: 'Received' },
    { key: 'stage', label: 'Stage' },
    { key: 'status', label: 'Status' },
    { key: 'organisation', label: 'Organisation' },
  ];
  const headers = columns.map((col) => col.label);
  const excelRows = rows.map((row) => {
    const obj = row.toObject ? row.toObject() : row;
    return columns.map((col) => commercialExportValue(obj, col.key));
  });
  sendExcel(res, `Saved_Documents_${todayIso()}.xlsx`, headers, excelRows, {
    sheetName: 'Saved Documents',
  });
}

function sendPreviewPdf(res, pdfBuffer, filename = 'preview.pdf') {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.send(pdfBuffer);
}

router.get(
  '/commercial-documents',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query);
    const orgProfileIds = await orgProfileIdsForListQuery(req.query.orgProfileId);
    const filter = commercialListFilter(req, orgProfileIds);
    const paymentStatus = trimStr(req.query.paymentStatus);
    const sortSpec = sort || '-documentDate';

    // Status (payment / lifecycle) is computed for auto types — filter in memory when requested.
    if (paymentStatus) {
      const all = await FinanceCommercialDocument.find(filter)
        .select('-builderForm')
        .sort(sortSpec);
      const filtered = all.filter(
        (row) => resolveCommercialDisplayStatus(row) === paymentStatus
      );
      const total = filtered.length;
      const data = filtered.slice(skip, skip + limit);
      return res.json(paginated(data, total, page, limit));
    }

    const [data, total] = await Promise.all([
      FinanceCommercialDocument.find(filter)
        .select('-builderForm')
        .sort(sortSpec)
        .skip(skip)
        .limit(limit),
      FinanceCommercialDocument.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  })
);


router.get('/commercial-documents/export', canRead, asyncHandler(exportCommercialDocuments));
/**
 * Live org for draft normalize; frozen snapshot for Issued/Cancelled.
 * Issued/Cancelled docs lock orgProfileId (body cannot rebind the issuer).
 */
async function loadOrgContext(req, row = null) {
  const stage = normalizeCommercialStage(row?.status);
  const locked = stage === 'Issued' || stage === 'Cancelled';
  const requested = locked
    ? row?.orgProfileId || 'default'
    : (req.body && req.body.orgProfileId != null && String(req.body.orgProfileId).trim()) ||
      (row && row.orgProfileId) ||
      'default';
  const live = await resolveOrgProfileId(requested);
  const orgProfileId = locked && row?.orgProfileId ? String(row.orgProfileId) : String(live._id);
  const renderOrg = row
    ? orgSourceForDocument(row, live)
    : live.toObject
      ? live.toObject()
      : { ...live };
  // Admin edits on issued docs must normalize against the frozen letterhead, not live master.
  const orgProfile = locked ? renderOrg : live;
  return { live, orgProfile, renderOrg, orgProfileId };
}

async function loadCommercialById(id) {
  const row = await FinanceCommercialDocument.findOne({ _id: id, isDeleted: false });
  if (!row) throw new AppError('Document not found', 404);
  return row;
}

async function commercialPayload(row) {
  const obj = row?.toObject ? row.toObject() : { ...row };
  obj.approvalSubject = await resolveApprovalSubject(obj.submittedById || obj.createdById);
  return obj;
}

function auditCommercial(req, action, row, before = null) {
  return writeAudit({
    actorId: req.user._id,
    actorEmail: req.user.email,
    action,
    entityType: 'FinanceCommercialDocument',
    entityId: row._id,
    before,
    after: row.toObject ? row.toObject() : row,
    requestId: req.requestId,
    source: 'UI',
    reason: /ISSUE|VOID|DELETE/i.test(String(action || ''))
      ? (String(req.body?.reason || '').trim() || `Finance action ${action}`)
      : null,
  });
}

function stampUpdater(row, user) {
  row.updatedById = user._id;
  row.updatedByEmail = user.email;
  row.lastContentEditedAt = new Date().toISOString();
  // Any edit resets the stale-draft warning clock for Billing Center auto-purge.
  if (row.status === 'Draft') row.draftStaleWarnedAt = null;
}

function documentNumberReleaseOpts(row) {
  return {
    orgProfileId: row.orgProfileId,
    documentCode: row.orgSnapshot?.documentCode,
  };
}

async function persistDraftDocumentNumber(row, req, orgProfile) {
  await applyDraftDocumentNumber(row, req.body?.documentNumber, {
    orgProfile,
    permissions: req.permissions,
  });
}

async function persistNewDraftDocumentNumber(row, req, orgProfile) {
  await persistDraftDocumentNumber(row, req, orgProfile);
  if (row.documentNumber) await row.save();
}

router.get(
  '/commercial-documents/:id',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await loadCommercialById(req.params.id);
    res.json({ data: await commercialPayload(row) });
  })
);

router.post(
  '/commercial-documents/:id/submit',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await loadCommercialById(req.params.id);
    assertSubmittable(row.status);
    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    const normalizers = {
      proforma: [normalizeProformaPayload, validateProformaPayload],
      client_invoice: [normalizeClientInvoicePayload, validateClientInvoicePayload],
      purchase_order: [normalizePurchaseOrderPayload, validatePurchaseOrderPayload],
      credit_note: [normalizeCreditNotePayload, validateCreditNotePayload],
      debit_note: [normalizeDebitNotePayload, validateDebitNotePayload],
      delivery_challan: [normalizeDeliveryChallanPayload, validateDeliveryChallanPayload],
      bill_of_supply: [normalizeBillOfSupplyPayload, validateBillOfSupplyPayload],
      quotation: [normalizeQuotationPayload, validateQuotationPayload],
    };
    const pair = normalizers[row.documentType];
    if (!pair) throw new AppError('Unsupported document type', 400);
    const [normalize, validate] = pair;
    const payload = normalize(row.toObject(), orgProfile);
    validate(payload);
    await assertCommercialDocWithinPoBalance(payload, { excludeDocId: row._id });
    assignPreservingExisting(row, payload);
    const before = row.toObject ? row.toObject() : { ...row };
    row.status = 'Submitted';
    await persistDraftDocumentNumber(row, req, orgProfile);
    row.submittedAt = new Date().toISOString();
    row.submittedById = req.user._id;
    row.submittedByEmail = req.user.email;
    stampUpdater(row, req.user);
    await row.save();
    await auditCommercial(req, 'FINANCE.COMMERCIAL.SUBMIT', row, before);
    await notifyCommercialSubmitted({ row, actor: req.user });
    res.json({ data: await commercialPayload(row) });
  })
);

router.post(
  '/commercial-documents/:id/approve',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await loadCommercialById(req.params.id);
    assertApprovable(row.status);
    await assertApprovalAuthority({
      actor: req.user,
      subjectUserId: row.submittedById || row.createdById,
      permissions: req.permissions,
      action: 'approve',
    });
    const before = row.toObject ? row.toObject() : { ...row };
    await assertCommercialDocWithinPoBalance(
      {
        ...(row.toObject ? row.toObject() : row),
        documentType: row.documentType,
      },
      { excludeDocId: row._id }
    );

    // Bill of Supply: document date = approval date; due date = approval + 30 days
    if (row.documentType === 'bill_of_supply') {
      const approvalDate = todayIso();
      const dueDate = addDaysIso(approvalDate, 30);
      row.documentDate = approvalDate;
      row.dueDate = dueDate;
      if (row.builderForm && typeof row.builderForm === 'object') {
        const bf = { ...row.builderForm };
        if (bf.invoice && typeof bf.invoice === 'object') {
          bf.invoice = {
            ...bf.invoice,
            issueDate: approvalDate,
            dueDate,
          };
        }
        row.builderForm = bf;
        if (typeof row.markModified === 'function') row.markModified('builderForm');
      }
    }

    const { orgProfile } = await loadOrgContext(req, row);
    await assignCommercialDocumentNumber(row, { orgProfile });
    await freezeOrgSnapshotOnIssue(row);
    row.status = 'Issued';
    row.approvedAt = new Date().toISOString();
    row.approvedById = req.user._id;
    row.approvedByEmail = req.user.email;
    row.issuedAt = row.issuedAt || new Date().toISOString();
    row.source = row.source || 'generated';
    seedLifecycleStatusIfBlank(row);
    stampUpdater(row, req.user);
    await row.save();
    await auditCommercial(req, 'FINANCE.COMMERCIAL.APPROVE', row, before);
    await notifyCommercialDecision({ row, actor: req.user, approved: true });
    res.json({ data: await commercialPayload(row) });
  })
);

router.post(
  '/commercial-documents/:id/correct-document-number',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = await loadCommercialById(req.params.id);
    const { live, orgProfile } = await loadOrgContext(req, row);
    const before = row.toObject ? row.toObject() : { ...row };
    await correctIssuedDocumentNumber(
      row,
      req.body?.documentNumber,
      req.body?.remark,
      req.user,
      live || orgProfile,
    );
    stampUpdater(row, req.user);
    await row.save();
    await auditCommercial(req, 'FINANCE.COMMERCIAL.CORRECT_DOCUMENT_NUMBER', row, before);
    res.json({ data: await commercialPayload(row) });
  })
);

router.post(
  '/commercial-documents/:id/reject',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await loadCommercialById(req.params.id);
    assertRejectable(row.status);
    await assertApprovalAuthority({
      actor: req.user,
      subjectUserId: row.submittedById || row.createdById,
      permissions: req.permissions,
      action: 'reject',
    });
    const before = row.toObject ? row.toObject() : { ...row };
    row.status = 'Draft';
    row.submittedAt = null;
    row.submittedById = null;
    row.submittedByEmail = '';
    stampUpdater(row, req.user);
    await row.save();
    await auditCommercial(req, 'FINANCE.COMMERCIAL.REJECT', row, before);
    await notifyCommercialDecision({ row, actor: req.user, approved: false });
    res.json({ data: await commercialPayload(row) });
  })
);

router.post(
  '/commercial-documents/:id/cancel',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await loadCommercialById(req.params.id);
    assertCancellable(row.status);
    const before = row.toObject ? row.toObject() : { ...row };
    row.status = 'Cancelled';
    row.cancelledAt = new Date().toISOString();
    row.cancelledById = req.user._id;
    row.cancelledByEmail = req.user.email;
    stampUpdater(row, req.user);
    await row.save();
    await auditCommercial(req, 'FINANCE.COMMERCIAL.CANCEL', row, before);
    res.json({ data: row });
  })
);

router.post(
  '/commercial-documents/:id/payment',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await loadCommercialById(req.params.id);
    const before = row.toObject ? row.toObject() : { ...row };
    applyCommercialPayment(row, req.body?.amount, req.body?.tdsRate);
    row.paidById = req.user._id;
    row.paidByEmail = req.user.email;
    stampUpdater(row, req.user);
    await row.save();
    await auditCommercial(req, 'FINANCE.COMMERCIAL.PAYMENT', row, before);
    const after = row.toObject ? row.toObject() : { ...row };
    const changes = buildAuditChanges(before, after, {
      paymentStatus: 'Status',
      paidAmount: 'Paid amount',
      tdsRate: 'Applicable TDS',
      tdsAmount: 'TDS Amount',
    });
    const display = resolveCommercialDisplayStatus(row);
    const recipients = [row.createdById, row.updatedById, row.submittedById].filter(Boolean);
    await notifyEvent({
      type: 'COMMERCIAL_PAYMENT',
      title: `${row.documentNumber || 'Document'} · ${display || 'Payment recorded'}`,
      body: `Payment of ₹${row.paidAmount} recorded`,
      entityType: 'FinanceCommercialDocument',
      entityId: row._id,
      recipients,
      includeWatchers: true,
      actor: req.user,
      excludeActor: true,
      changes,
      module: 'finance',
      priority:
        display === 'Paid'
          ? NOTIFICATION_PRIORITIES.IMPORTANT
          : NOTIFICATION_PRIORITIES.INFORMATIONAL,
    });
    res.json({ data: row });
  })
);

router.post(
  '/commercial-documents/:id/lifecycle-status',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await loadCommercialById(req.params.id);
    if (!isManualLifecycleStatusType(row.documentType)) {
      throw new AppError(
        'This document type uses automatic Status; it cannot be set manually',
        400,
        'VALIDATION_ERROR'
      );
    }
    const before = row.toObject ? row.toObject() : { ...row };
    applyCommercialLifecycleStatus(row, req.body?.status ?? req.body?.paymentStatus);
    stampUpdater(row, req.user);
    await row.save();
    await auditCommercial(req, 'FINANCE.COMMERCIAL.LIFECYCLE_STATUS', row, before);
    res.json({ data: row });
  })
);

router.delete(
  '/commercial-documents/:id',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await loadCommercialById(req.params.id);
    const before = row.toObject ? row.toObject() : { ...row };
    const documentNumber = String(row.documentNumber || '').trim();
    const documentType = row.documentType;

    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'finance_commercial_documents',
      doc: row,
      before,
      module: 'finance',
      entityType: 'FinanceCommercialDocument',
      action: 'FINANCE.COMMERCIAL.DELETE',
      mutate: (doc) => stampUpdater(doc, req.user),
    });

    if (documentNumber) {
      await releaseCommercialDocumentNumber(documentNumber, documentType, documentNumberReleaseOpts(row));
    }

    res.json({ data: { ok: true } });
  })
);

router.get(
  '/org-profile',
  canRead,
  asyncHandler(async (_req, res) => {
    const profile = await getOrCreateOrgProfile();
    res.json({ data: profile });
  })
);

router.patch(
  '/org-profile',
  canWrite,
  asyncHandler(async (req, res) => {
    assertOrgMasterEditor(req.user, req.permissions);
    const profile = await getOrCreateOrgProfile();
    const patch = await mergeOrgProfile(req.body);
    if (patch.documentCode) {
      patch.documentCode = await assertDocumentCodeAvailable(patch.documentCode, { excludeId: profile._id });
    }
    assignPreservingExisting(profile, patch, {
      clearKeys: Object.prototype.hasOwnProperty.call(patch, 'headerDisplayKeys')
        ? ['headerDisplayKeys']
        : [],
    });
    profile.updatedById = req.user._id;
    profile.updatedByEmail = req.user.email;
    await profile.save();
    res.json({ data: profile });
  })
);

router.get(
  '/org-profiles',
  canRead,
  asyncHandler(async (_req, res) => {
    const rows = await listOrgProfiles();
    res.json({
      data: rows.map((r) => {
        const o = r.toObject ? r.toObject() : { ...r };
        return {
          _id: o._id,
          id: o._id,
          name: o.name || o.legalName || 'Organisation',
          legalName: o.legalName,
          documentCode: o.documentCode || (o.isDefault ? 'TC' : ''),
          gstin: o.gstin,
          isDefault: Boolean(o.isDefault),
          state: o.state,
          stateCode: o.stateCode,
        };
      }),
    });
  })
);

router.post(
  '/org-profiles',
  canWrite,
  asyncHandler(async (req, res) => {
    assertOrgMasterEditor(req.user, req.permissions);
    const row = await createOrgProfile(req.body, req.user);
    res.status(201).json({ data: row });
  })
);

router.get(
  '/org-profiles/:id',
  canRead,
  asyncHandler(async (req, res) => {
    const profile = await resolveOrgProfileId(req.params.id);
    res.json({ data: profile });
  })
);

router.patch(
  '/org-profiles/:id',
  canWrite,
  asyncHandler(async (req, res) => {
    assertOrgMasterEditor(req.user, req.permissions);
    const profile = await resolveOrgProfileId(req.params.id);
    const patch = await mergeOrgProfile(req.body);
    if (patch.documentCode) {
      patch.documentCode = await assertDocumentCodeAvailable(patch.documentCode, { excludeId: profile._id });
    }
    assignPreservingExisting(profile, patch, {
      clearKeys: Object.prototype.hasOwnProperty.call(patch, 'headerDisplayKeys')
        ? ['headerDisplayKeys']
        : [],
    });
    if (req.body.name !== undefined) {
      const name = String(req.body.name || '').trim();
      if (name) profile.name = name;
    }
    profile.updatedById = req.user._id;
    profile.updatedByEmail = req.user.email;
    await profile.save();
    res.json({ data: profile });
  })
);

router.get(
  '/proformas',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = { isDeleted: false, documentType: 'proforma' };
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.q) {
      const re = new RegExp(escapeRegex(String(req.query.q)), 'i');
      filter.$or = [
        { docKey: re },
        { documentNumber: re },
        { recipientName: re },
        { projectName: re },
        { servicePeriod: re },
      ];
    }
    const [data, total] = await Promise.all([
      FinanceCommercialDocument.find(filter)
        .select('-builderForm')
        .sort(sort || '-documentDate')
        .skip(skip)
        .limit(limit),
      FinanceCommercialDocument.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  })
);

router.get(
  '/proformas/:id',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'proforma',
    });
    if (!row) throw new AppError('Proforma not found', 404);
    res.json({ data: row });
  })
);

router.post(
  '/proformas',
  canWrite,
  asyncHandler(async (req, res) => {
    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req);
    const payload = normalizeProformaPayload(req.body, orgProfile);
    validateProformaPayload(payload, { requireLines: false });

    const row = await FinanceCommercialDocument.create({
      orgProfileId,
      docKey: await nextSequence('financeCommercialDoc', 'PF'),
      documentType: 'proforma',
      documentNumber: '',
      status: 'Draft',
      source: 'generated',
      createdById: req.user._id,
      createdByEmail: req.user.email,
      ...payload,
      ...extractBuilderExtras(req.body),
    });
    await persistNewDraftDocumentNumber(row, req, orgProfile);

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FINANCE.PROFORMA.CREATE',
      entityType: 'FinanceCommercialDocument',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });

    res.status(201).json({ data: row });
  })
);

router.patch(
  '/proformas/:id',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'proforma',
    });
    if (!row) throw new AppError('Proforma not found', 404);
    assertEditableStatus(row.status, req.permissions);

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    row.orgProfileId = orgProfileId;
    const merged = {
      ...row.toObject(),
      ...req.body,
      documentDate: req.body.documentDate != null ? req.body.documentDate : row.documentDate,
      lineItems: req.body.lineItems != null ? req.body.lineItems : row.lineItems,
    };
    const payload = normalizeProformaPayload(merged, orgProfile);
    validateProformaPayload(payload, { requireLines: false });

    const before = row.toObject ? row.toObject() : { ...row };
    assignPreservingExisting(row, { ...payload, ...extractBuilderExtras(req.body) });
    row.orgProfileId = orgProfileId;
    await persistDraftDocumentNumber(row, req, orgProfile);
    stampUpdater(row, req.user);
    await row.save();
    await auditCommercial(req, 'FINANCE.PROFORMA.UPDATE', row, before);
    res.json({ data: row });
  })
);

router.post(
  '/proformas/:id/issue',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'proforma',
    });
    if (!row) throw new AppError('Proforma not found', 404);
    assertIssuable(row.status);

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    await freezeOrgSnapshotOnIssue(row);
    const payload = normalizeProformaPayload(row.toObject(), orgProfile);
    validateProformaPayload(payload);
    assignPreservingExisting(row, payload);

    await assignCommercialDocumentNumber(row, { orgProfile });
    row.status = 'Issued';
    row.issuedAt = new Date().toISOString();
    row.source = row.source || 'generated';
    seedLifecycleStatusIfBlank(row);
    await row.save();

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FINANCE.PROFORMA.ISSUE',
      entityType: 'FinanceCommercialDocument',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });

    res.json({ data: row });
  })
);

router.post(
  '/proformas/preview',
  canRead,
  asyncHandler(async (req, res) => {
    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req);
    const payload = normalizeProformaPayload(req.body, orgProfile);
    if (!payload.recipientName) payload.recipientName = 'Preview Client';
    const docObj = {
      ...payload,
      documentType: 'proforma',
      documentNumber: trimStr(req.body.documentNumber) || 'PREVIEW',
      status: 'Draft',
      taxMode: usesIgst(payload.recipientStateCode, orgProfile.stateCode) ? 'igst' : 'cgst_sgst',
    };
    sendPreviewPdf(res, await buildProformaPdfBuffer(docObj, renderOrg), 'proforma-preview.pdf');
  })
);

router.get(
  '/proformas/:id/pdf',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'proforma',
    });
    if (!row) throw new AppError('Proforma not found', 404);

    if (row.source === 'uploaded' && row.storageKey) {
      const filePath = path.join(uploadRoot, row.storageKey);
      const asDownload = String(req.query.download || '') === '1';
      res.setHeader('Content-Type', row.uploadedMimeType || 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `${asDownload ? 'attachment' : 'inline'}; filename="${(row.uploadedFileName || row.documentNumber || 'proforma').replace(/[^\w.-]+/g, '_')}.pdf"`
      );
      await pipeUploadToResponse(res, filePath, { contentType: row.uploadedMimeType || 'application/pdf' });
      return;
    }

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    const docObj = row.toObject ? row.toObject() : { ...row };
    docObj.taxMode = usesIgst(docObj.recipientStateCode, orgProfile.stateCode) ? 'igst' : 'cgst_sgst';
    const pdfBuffer = await buildProformaPdfBuffer(docObj, renderOrg);
    const asDownload = String(req.query.download || '') === '1';
    const safeName = (row.documentNumber || row.docKey || 'proforma').replace(/[^\w./-]+/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `${asDownload ? 'attachment' : 'inline'}; filename="${safeName}.pdf"`
    );
    res.send(pdfBuffer);
  })
);

router.post(
  '/proformas/upload',
  canWrite,
  upload.single('file'),
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.office),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new AppError('File is required', 400, 'VALIDATION_ERROR');
    const recipientName = trimStr(req.body.recipientName);
    if (!recipientName) throw new AppError('Recipient name is required', 400, 'VALIDATION_ERROR');

    const documentDate = trimStr(req.body.documentDate) || todayIso();
    const grandTotal = toAmount(req.body.grandTotal);
    const { orgProfile, orgProfileId } = await loadOrgContext(req);
    let documentNumber = trimStr(req.body.documentNumber);
    if (documentNumber) {
      documentNumber = validateManualDocumentNumber(documentNumber, 'proforma', {
        documentCode: resolveDocumentCode(orgProfile),
      });
      await assertDocumentNumberAvailable(documentNumber);
    }
    const period = documentNumberPeriod(documentDate);

    const row = await FinanceCommercialDocument.create({
      orgProfileId,
      docKey: await nextSequence('financeCommercialDoc', 'PF'),
      documentType: 'proforma',
      documentNumber,
      fiscalYear: fiscalYearLabel(documentDate),
      documentPeriod: period.periodKey,
      status: 'Uploaded',
      source: 'uploaded',
      recipientName,
      projectName: trimStr(req.body.projectName),
      documentDate,
      dueDate: trimStr(req.body.dueDate),
      grandTotal,
      subtotal: grandTotal,
      amountInWords: trimStr(req.body.amountInWords),
      uploadedFileName: req.file.originalname,
      uploadedMimeType: req.file.mimetype,
      storageKey: req.file.filename,
      lineItems: [],
      terms: [],
      createdById: req.user._id,
      createdByEmail: req.user.email,
    });

    res.status(201).json({ data: row });
  })
);

router.delete(
  '/proformas/:id',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'proforma',
    });
    if (!row) throw new AppError('Proforma not found', 404);
    const documentNumber = String(row.documentNumber || '').trim();
    const before = row.toObject ? row.toObject() : { ...row };
    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'finance_commercial_documents',
      doc: row,
      before,
      module: 'finance',
      entityType: 'FinanceCommercialDocument',
      action: 'FINANCE.COMMERCIAL.PROFORMA.DELETE',
    });
    if (documentNumber) {
      await releaseCommercialDocumentNumber(documentNumber, 'proforma', documentNumberReleaseOpts(row));
    }
    res.json({ data: { ok: true } });
  })
);

function poListFilter(req) {
  const filter = { isDeleted: false, documentType: 'purchase_order' };
  if (req.query.status) filter.status = String(req.query.status);
  if (req.query.q) {
    const re = new RegExp(escapeRegex(String(req.query.q)), 'i');
    filter.$or = [
      { docKey: re },
      { documentNumber: re },
      { recipientName: re },
      { placeOfSupply: re },
    ];
  }
  return filter;
}

router.get(
  '/purchase-orders',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = poListFilter(req);
    const [data, total] = await Promise.all([
      FinanceCommercialDocument.find(filter)
        .select('-builderForm')
        .sort(sort || '-documentDate')
        .skip(skip)
        .limit(limit),
      FinanceCommercialDocument.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  })
);

router.get(
  '/purchase-orders/:id',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'purchase_order',
    });
    if (!row) throw new AppError('Purchase order not found', 404);
    res.json({ data: row });
  })
);

router.post(
  '/purchase-orders',
  canWrite,
  asyncHandler(async (req, res) => {
    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req);
    const payload = normalizePurchaseOrderPayload(req.body, orgProfile);
    validatePurchaseOrderPayload(payload, { requireLines: false });

    const row = await FinanceCommercialDocument.create({
      orgProfileId,
      docKey: await nextSequence('financeCommercialDoc', 'PO'),
      documentType: 'purchase_order',
      documentNumber: '',
      status: 'Draft',
      source: 'generated',
      createdById: req.user._id,
      createdByEmail: req.user.email,
      ...payload,
      ...extractBuilderExtras(req.body),
    });
    await persistNewDraftDocumentNumber(row, req, orgProfile);

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FINANCE.PO.CREATE',
      entityType: 'FinanceCommercialDocument',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });

    res.status(201).json({ data: row });
  })
);

router.patch(
  '/purchase-orders/:id',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'purchase_order',
    });
    if (!row) throw new AppError('Purchase order not found', 404);
    assertEditableStatus(row.status, req.permissions);

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    row.orgProfileId = orgProfileId;
    const merged = {
      ...row.toObject(),
      ...req.body,
      vendorName: req.body.vendorName ?? row.recipientName,
      vendorAddress: req.body.vendorAddress ?? row.placeOfSupply,
      vendorGstin: req.body.vendorGstin ?? row.recipientGstin,
      documentDate: req.body.documentDate != null ? req.body.documentDate : row.documentDate,
      dueDate: req.body.dueDate != null ? req.body.dueDate : row.dueDate,
      lineItems: req.body.lineItems != null ? req.body.lineItems : row.lineItems,
    };
    const payload = normalizePurchaseOrderPayload(merged, orgProfile);
    validatePurchaseOrderPayload(payload, { requireLines: false });

    const before = row.toObject ? row.toObject() : { ...row };
    assignPreservingExisting(row, { ...payload, ...extractBuilderExtras(req.body) });
    row.orgProfileId = orgProfileId;
    await persistDraftDocumentNumber(row, req, orgProfile);
    stampUpdater(row, req.user);
    await row.save();
    await auditCommercial(req, 'FINANCE.PO.UPDATE', row, before);
    res.json({ data: row });
  })
);

router.post(
  '/purchase-orders/:id/issue',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'purchase_order',
    });
    if (!row) throw new AppError('Purchase order not found', 404);
    assertIssuable(row.status);

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    await freezeOrgSnapshotOnIssue(row);
    const payload = normalizePurchaseOrderPayload(row.toObject(), orgProfile);
    validatePurchaseOrderPayload(payload);
    assignPreservingExisting(row, payload);

    await assignCommercialDocumentNumber(row, { orgProfile });
    row.status = 'Issued';
    row.issuedAt = new Date().toISOString();
    seedLifecycleStatusIfBlank(row);
    await row.save();

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FINANCE.PO.ISSUE',
      entityType: 'FinanceCommercialDocument',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });

    res.json({ data: row });
  })
);

router.post(
  '/purchase-orders/preview',
  canRead,
  asyncHandler(async (req, res) => {
    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req);
    const payload = normalizePurchaseOrderPayload(req.body, orgProfile);
    if (!payload.recipientName) payload.recipientName = 'Preview Vendor';
    const docObj = {
      ...payload,
      documentType: 'purchase_order',
      documentNumber: trimStr(req.body.documentNumber) || 'PREVIEW',
      status: 'Draft',
    };
    sendPreviewPdf(res, await buildPurchaseOrderPdfBuffer(docObj, renderOrg), 'po-preview.pdf');
  })
);

router.get(
  '/purchase-orders/:id/pdf',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'purchase_order',
    });
    if (!row) throw new AppError('Purchase order not found', 404);

    if (row.source === 'uploaded' && row.storageKey) {
      const filePath = path.join(uploadRoot, row.storageKey);
      const asDownload = String(req.query.download || '') === '1';
      res.setHeader('Content-Type', row.uploadedMimeType || 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `${asDownload ? 'attachment' : 'inline'}; filename="${(row.uploadedFileName || row.documentNumber || 'purchase-order').replace(/[^\w.-]+/g, '_')}.pdf"`
      );
      await pipeUploadToResponse(res, filePath, { contentType: row.uploadedMimeType || 'application/pdf' });
      return;
    }

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    const pdfBuffer = await buildPurchaseOrderPdfBuffer(row.toObject(), renderOrg);
    const asDownload = String(req.query.download || '') === '1';
    const safeName = (row.documentNumber || row.docKey || 'purchase-order').replace(/[^\w./-]+/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `${asDownload ? 'attachment' : 'inline'}; filename="${safeName}.pdf"`
    );
    res.send(pdfBuffer);
  })
);

router.post(
  '/purchase-orders/upload',
  canWrite,
  upload.single('file'),
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.office),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new AppError('File is required', 400, 'VALIDATION_ERROR');
    const vendorName = trimStr(req.body.vendorName || req.body.recipientName);
    if (!vendorName) throw new AppError('Vendor name is required', 400, 'VALIDATION_ERROR');

    const documentDate = trimStr(req.body.documentDate) || todayIso();
    const grandTotal = toAmount(req.body.grandTotal);
    const { orgProfile, orgProfileId } = await loadOrgContext(req);
    let documentNumber = trimStr(req.body.documentNumber);
    if (documentNumber) {
      documentNumber = validateManualDocumentNumber(documentNumber, 'purchase_order', {
        documentCode: resolveDocumentCode(orgProfile),
      });
      await assertDocumentNumberAvailable(documentNumber);
    }
    const period = documentNumberPeriod(documentDate);

    const row = await FinanceCommercialDocument.create({
      orgProfileId,
      docKey: await nextSequence('financeCommercialDoc', 'PO'),
      documentType: 'purchase_order',
      documentNumber,
      fiscalYear: fiscalYearLabel(documentDate),
      documentPeriod: period.periodKey,
      status: 'Uploaded',
      source: 'uploaded',
      recipientName: vendorName,
      placeOfSupply: trimStr(req.body.vendorAddress),
      documentDate,
      dueDate: trimStr(req.body.dueDate),
      grandTotal,
      subtotal: grandTotal,
      uploadedFileName: req.file.originalname,
      uploadedMimeType: req.file.mimetype,
      storageKey: req.file.filename,
      lineItems: [],
      terms: [],
      createdById: req.user._id,
      createdByEmail: req.user.email,
    });

    res.status(201).json({ data: row });
  })
);

router.delete(
  '/purchase-orders/:id',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'purchase_order',
    });
    if (!row) throw new AppError('Purchase order not found', 404);
    const documentNumber = String(row.documentNumber || '').trim();
    const before = row.toObject ? row.toObject() : { ...row };
    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'finance_commercial_documents',
      doc: row,
      before,
      module: 'finance',
      entityType: 'FinanceCommercialDocument',
      action: 'FINANCE.COMMERCIAL.PO.DELETE',
    });
    if (documentNumber) {
      await releaseCommercialDocumentNumber(documentNumber, 'purchase_order', documentNumberReleaseOpts(row));
    }
    res.json({ data: { ok: true } });
  })
);

function clientInvoiceListFilter(req) {
  const filter = { isDeleted: false, documentType: 'client_invoice' };
  if (req.query.status) filter.status = String(req.query.status);
  if (req.query.q) {
    const re = new RegExp(escapeRegex(String(req.query.q)), 'i');
    filter.$or = [
      { docKey: re },
      { documentNumber: re },
      { recipientName: re },
      { projectName: re },
      { servicePeriod: re },
    ];
  }
  return filter;
}

router.get(
  '/client-invoices',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = clientInvoiceListFilter(req);
    const [data, total] = await Promise.all([
      FinanceCommercialDocument.find(filter)
        .select('-builderForm')
        .sort(sort || '-documentDate')
        .skip(skip)
        .limit(limit),
      FinanceCommercialDocument.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  })
);

router.get(
  '/client-invoices/:id',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'client_invoice',
    });
    if (!row) throw new AppError('Invoice not found', 404);
    res.json({ data: row });
  })
);

router.post(
  '/client-invoices/preview',
  canRead,
  asyncHandler(async (req, res) => {
    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req);
    const payload = normalizeClientInvoicePayload(req.body, orgProfile);
    if (!payload.recipientName) {
      payload.recipientName = 'Preview Client';
    }
    const docObj = {
      ...payload,
      documentType: 'client_invoice',
      documentNumber: trimStr(req.body.documentNumber) || 'PREVIEW',
      status: 'Draft',
      taxMode: usesIgst(payload.recipientStateCode, orgProfile.stateCode) ? 'igst' : 'cgst_sgst',
    };
    const pdfBuffer = await buildClientInvoicePdfBuffer(docObj, renderOrg);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="invoice-preview.pdf"');
    res.send(pdfBuffer);
  })
);

router.post(
  '/client-invoices',
  canWrite,
  asyncHandler(async (req, res) => {
    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req);
    const payload = normalizeClientInvoicePayload(req.body, orgProfile);
    validateClientInvoicePayload(payload, { requireLines: false });

    const row = await FinanceCommercialDocument.create({
      orgProfileId,
      docKey: await nextSequence('financeCommercialDoc', 'INV'),
      documentType: 'client_invoice',
      documentNumber: '',
      status: 'Draft',
      source: 'generated',
      createdById: req.user._id,
      createdByEmail: req.user.email,
      ...payload,
      ...extractBuilderExtras(req.body),
    });
    await persistNewDraftDocumentNumber(row, req, orgProfile);

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FINANCE.CLIENT_INVOICE.CREATE',
      entityType: 'FinanceCommercialDocument',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });

    res.status(201).json({ data: row });
  })
);

router.patch(
  '/client-invoices/:id',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'client_invoice',
    });
    if (!row) throw new AppError('Invoice not found', 404);
    assertEditableStatus(row.status, req.permissions);

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    row.orgProfileId = orgProfileId;
    const merged = {
      ...row.toObject(),
      ...req.body,
      documentDate: req.body.documentDate != null ? req.body.documentDate : row.documentDate,
      lineItems: req.body.lineItems != null ? req.body.lineItems : row.lineItems,
    };
    const payload = normalizeClientInvoicePayload(merged, orgProfile);
    validateClientInvoicePayload(payload, { requireLines: false });

    const before = row.toObject ? row.toObject() : { ...row };
    assignPreservingExisting(row, { ...payload, ...extractBuilderExtras(req.body) });
    row.orgProfileId = orgProfileId;
    await persistDraftDocumentNumber(row, req, orgProfile);
    stampUpdater(row, req.user);
    await row.save();
    await auditCommercial(req, 'FINANCE.CLIENT_INVOICE.UPDATE', row, before);
    res.json({ data: row });
  })
);

router.post(
  '/client-invoices/:id/issue',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'client_invoice',
    });
    if (!row) throw new AppError('Invoice not found', 404);
    assertIssuable(row.status);

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    await freezeOrgSnapshotOnIssue(row);
    const payload = normalizeClientInvoicePayload(row.toObject(), orgProfile);
    validateClientInvoicePayload(payload);
    assignPreservingExisting(row, payload);

    await assignCommercialDocumentNumber(row, { orgProfile });
    row.status = 'Issued';
    row.issuedAt = new Date().toISOString();
    row.source = row.source || 'generated';
    seedLifecycleStatusIfBlank(row);
    await row.save();

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FINANCE.CLIENT_INVOICE.ISSUE',
      entityType: 'FinanceCommercialDocument',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
      source: 'UI',
      reason: String(req.body?.reason || '').trim() || 'Issued client invoice',
    });

    res.json({ data: row });
  })
);

router.get(
  '/client-invoices/:id/pdf',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'client_invoice',
    });
    if (!row) throw new AppError('Invoice not found', 404);

    if (row.source === 'uploaded' && row.storageKey) {
      const filePath = path.join(uploadRoot, row.storageKey);
      const asDownload = String(req.query.download || '') === '1';
      res.setHeader('Content-Type', row.uploadedMimeType || 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `${asDownload ? 'attachment' : 'inline'}; filename="${(row.uploadedFileName || row.documentNumber || 'invoice').replace(/[^\w.-]+/g, '_')}.pdf"`
      );
      await pipeUploadToResponse(res, filePath, { contentType: row.uploadedMimeType || 'application/pdf' });
      return;
    }

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    const docObj = row.toObject ? row.toObject() : { ...row };
    docObj.taxMode = usesIgst(docObj.recipientStateCode, orgProfile.stateCode) ? 'igst' : 'cgst_sgst';
    const pdfBuffer = await buildClientInvoicePdfBuffer(docObj, renderOrg);
    const asDownload = String(req.query.download || '') === '1';
    const safeName = (row.documentNumber || row.docKey || 'invoice').replace(/[^\w./-]+/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `${asDownload ? 'attachment' : 'inline'}; filename="${safeName}.pdf"`
    );
    res.send(pdfBuffer);
  })
);

router.get(
  '/credit-notes',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = { isDeleted: false, documentType: 'credit_note' };
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.q) {
      const re = new RegExp(escapeRegex(String(req.query.q)), 'i');
      filter.$or = [
        { docKey: re },
        { documentNumber: re },
        { recipientName: re },
        { projectName: re },
        { servicePeriod: re },
      ];
    }
    const [data, total] = await Promise.all([
      FinanceCommercialDocument.find(filter)
        .select('-builderForm')
        .sort(sort || '-documentDate')
        .skip(skip)
        .limit(limit),
      FinanceCommercialDocument.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  })
);

router.get(
  '/credit-notes/:id',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'credit_note',
    });
    if (!row) throw new AppError('Credit note not found', 404);
    res.json({ data: row });
  })
);

router.post(
  '/credit-notes/preview',
  canRead,
  asyncHandler(async (req, res) => {
    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req);
    const payload = normalizeCreditNotePayload(req.body, orgProfile);
    if (!payload.recipientName) payload.recipientName = 'Preview Client';
    const docObj = {
      ...payload,
      documentType: 'credit_note',
      documentNumber: trimStr(req.body.documentNumber) || 'PREVIEW',
      status: 'Draft',
      taxMode: usesIgst(payload.recipientStateCode, orgProfile.stateCode) ? 'igst' : 'cgst_sgst',
    };
    sendPreviewPdf(res, await buildCreditNotePdfBuffer(docObj, renderOrg), 'credit-note-preview.pdf');
  })
);

router.post(
  '/credit-notes',
  canWrite,
  asyncHandler(async (req, res) => {
    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req);
    const payload = normalizeCreditNotePayload(req.body, orgProfile);
    validateCreditNotePayload(payload, { requireLines: false });

    const row = await FinanceCommercialDocument.create({
      orgProfileId,
      docKey: await nextSequence('financeCommercialDoc', 'CN'),
      documentType: 'credit_note',
      documentNumber: '',
      status: 'Draft',
      source: 'generated',
      createdById: req.user._id,
      createdByEmail: req.user.email,
      ...payload,
      ...extractBuilderExtras(req.body),
    });
    await persistNewDraftDocumentNumber(row, req, orgProfile);

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FINANCE.CREDIT_NOTE.CREATE',
      entityType: 'FinanceCommercialDocument',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });

    res.status(201).json({ data: row });
  })
);

router.patch(
  '/credit-notes/:id',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'credit_note',
    });
    if (!row) throw new AppError('Credit note not found', 404);
    assertEditableStatus(row.status, req.permissions);

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    row.orgProfileId = orgProfileId;
    const merged = {
      ...row.toObject(),
      ...req.body,
      documentDate: req.body.documentDate != null ? req.body.documentDate : row.documentDate,
      lineItems: req.body.lineItems != null ? req.body.lineItems : row.lineItems,
    };
    const payload = normalizeCreditNotePayload(merged, orgProfile);
    validateCreditNotePayload(payload, { requireLines: false });

    const before = row.toObject ? row.toObject() : { ...row };
    assignPreservingExisting(row, { ...payload, ...extractBuilderExtras(req.body) });
    row.orgProfileId = orgProfileId;
    await persistDraftDocumentNumber(row, req, orgProfile);
    stampUpdater(row, req.user);
    await row.save();
    await auditCommercial(req, 'FINANCE.CREDIT_NOTE.UPDATE', row, before);
    res.json({ data: row });
  })
);

router.post(
  '/credit-notes/:id/issue',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'credit_note',
    });
    if (!row) throw new AppError('Credit note not found', 404);
    assertIssuable(row.status);

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    await freezeOrgSnapshotOnIssue(row);
    const payload = normalizeCreditNotePayload(row.toObject(), orgProfile);
    validateCreditNotePayload(payload);
    assignPreservingExisting(row, payload);

    await assignCommercialDocumentNumber(row, { orgProfile });
    row.status = 'Issued';
    row.issuedAt = new Date().toISOString();
    row.source = row.source || 'generated';
    seedLifecycleStatusIfBlank(row);
    await row.save();

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FINANCE.CREDIT_NOTE.ISSUE',
      entityType: 'FinanceCommercialDocument',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });

    res.json({ data: row });
  })
);

router.get(
  '/credit-notes/:id/pdf',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await FinanceCommercialDocument.findOne({
      _id: req.params.id,
      isDeleted: false,
      documentType: 'credit_note',
    });
    if (!row) throw new AppError('Credit note not found', 404);

    if (row.source === 'uploaded' && row.storageKey) {
      const filePath = path.join(uploadRoot, row.storageKey);
      const asDownload = String(req.query.download || '') === '1';
      res.setHeader('Content-Type', row.uploadedMimeType || 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `${asDownload ? 'attachment' : 'inline'}; filename="${(row.uploadedFileName || row.documentNumber || 'credit-note').replace(/[^\w.-]+/g, '_')}.pdf"`
      );
      await pipeUploadToResponse(res, filePath, { contentType: row.uploadedMimeType || 'application/pdf' });
      return;
    }

    const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
    const docObj = row.toObject ? row.toObject() : { ...row };
    docObj.taxMode = usesIgst(docObj.recipientStateCode, orgProfile.stateCode) ? 'igst' : 'cgst_sgst';
    const pdfBuffer = await buildCreditNotePdfBuffer(docObj, renderOrg);
    const asDownload = String(req.query.download || '') === '1';
    const safeName = (row.documentNumber || row.docKey || 'credit-note').replace(/[^\w./-]+/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `${asDownload ? 'attachment' : 'inline'}; filename="${safeName}.pdf"`
    );
    res.send(pdfBuffer);
  })
);

/**
 * Shared CRUD / issue / PDF routes for invoice-like commercial document types.
 */
function registerInvoiceLikeDocRoutes({
  basePath,
  documentType,
  notFoundLabel,
  docKeyPrefix,
  auditVerb,
  normalize,
  validate,
  nextNumber,
  buildPdf,
  fileSlug,
}) {
  router.get(
    `/${basePath}`,
    canRead,
    asyncHandler(async (req, res) => {
      const { page, limit, skip, sort } = parsePagination(req.query);
      const filter = { isDeleted: false, documentType };
      if (req.query.status) filter.status = String(req.query.status);
      if (req.query.q) {
        const re = new RegExp(escapeRegex(String(req.query.q)), 'i');
        filter.$or = [
          { docKey: re },
          { documentNumber: re },
          { recipientName: re },
          { projectName: re },
          { servicePeriod: re },
        ];
      }
      const [data, total] = await Promise.all([
        FinanceCommercialDocument.find(filter)
          .select('-builderForm')
        .sort(sort || '-documentDate')
          .skip(skip)
          .limit(limit),
        FinanceCommercialDocument.countDocuments(filter),
      ]);
      res.json(paginated(data, total, page, limit));
    })
  );

  router.post(
    `/${basePath}/preview`,
    canRead,
    asyncHandler(async (req, res) => {
      const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req);
      const payload = normalize(req.body, orgProfile);
      if (!payload.recipientName) payload.recipientName = 'Preview Client';
      const docObj = {
        ...payload,
        documentType,
        documentNumber: trimStr(req.body.documentNumber) || 'PREVIEW',
        status: 'Draft',
        taxMode: usesIgst(payload.recipientStateCode, orgProfile.stateCode) ? 'igst' : 'cgst_sgst',
      };
      sendPreviewPdf(res, await buildPdf(docObj, renderOrg), `${fileSlug}-preview.pdf`);
    })
  );

  router.get(
    `/${basePath}/:id`,
    canRead,
    asyncHandler(async (req, res) => {
      const row = await FinanceCommercialDocument.findOne({
        _id: req.params.id,
        isDeleted: false,
        documentType,
      });
      if (!row) throw new AppError(`${notFoundLabel} not found`, 404);
      res.json({ data: row });
    })
  );

  router.post(
    `/${basePath}`,
    canWrite,
    asyncHandler(async (req, res) => {
      const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req);
      const payload = normalize(req.body, orgProfile);
      validate(payload, { requireLines: false });

      const row = await FinanceCommercialDocument.create({
        orgProfileId,
        docKey: await nextSequence('financeCommercialDoc', docKeyPrefix),
        documentType,
        documentNumber: '',
        status: 'Draft',
        source: 'generated',
        createdById: req.user._id,
        createdByEmail: req.user.email,
        ...payload,
        ...extractBuilderExtras(req.body),
      });
      await persistNewDraftDocumentNumber(row, req, orgProfile);

      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: `FINANCE.${auditVerb}.CREATE`,
        entityType: 'FinanceCommercialDocument',
        entityId: row._id,
        after: row.toObject ? row.toObject() : row,
        requestId: req.requestId,
      });

      res.status(201).json({ data: row });
    })
  );

  router.patch(
    `/${basePath}/:id`,
    canWrite,
    asyncHandler(async (req, res) => {
      const row = await FinanceCommercialDocument.findOne({
        _id: req.params.id,
        isDeleted: false,
        documentType,
      });
      if (!row) throw new AppError(`${notFoundLabel} not found`, 404);
      assertEditableStatus(row.status, req.permissions);

      const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
      row.orgProfileId = orgProfileId;
      const merged = {
        ...row.toObject(),
        ...req.body,
        documentDate: req.body.documentDate != null ? req.body.documentDate : row.documentDate,
        lineItems: req.body.lineItems != null ? req.body.lineItems : row.lineItems,
      };
      const payload = normalize(merged, orgProfile);
      validate(payload, { requireLines: false });

      const before = row.toObject ? row.toObject() : { ...row };
      assignPreservingExisting(row, { ...payload, ...extractBuilderExtras(req.body) });
      row.orgProfileId = orgProfileId;
      await persistDraftDocumentNumber(row, req, orgProfile);
      stampUpdater(row, req.user);
      await row.save();
      await auditCommercial(req, `FINANCE.${auditVerb}.UPDATE`, row, before);
      res.json({ data: row });
    })
  );

  router.post(
    `/${basePath}/:id/issue`,
    canWrite,
    asyncHandler(async (req, res) => {
      const row = await FinanceCommercialDocument.findOne({
        _id: req.params.id,
        isDeleted: false,
        documentType,
      });
      if (!row) throw new AppError(`${notFoundLabel} not found`, 404);
      assertIssuable(row.status);

      const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
      await freezeOrgSnapshotOnIssue(row);
      const payload = normalize(row.toObject(), orgProfile);
      validate(payload);
      assignPreservingExisting(row, payload);

      await assignCommercialDocumentNumber(row, { orgProfile });
      row.status = 'Issued';
      row.issuedAt = new Date().toISOString();
      row.source = row.source || 'generated';
      seedLifecycleStatusIfBlank(row);
      await row.save();

      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: `FINANCE.${auditVerb}.ISSUE`,
        entityType: 'FinanceCommercialDocument',
        entityId: row._id,
        after: row.toObject ? row.toObject() : row,
        requestId: req.requestId,
      });

      res.json({ data: row });
    })
  );

  router.get(
    `/${basePath}/:id/pdf`,
    canRead,
    asyncHandler(async (req, res) => {
      const row = await FinanceCommercialDocument.findOne({
        _id: req.params.id,
        isDeleted: false,
        documentType,
      });
      if (!row) throw new AppError(`${notFoundLabel} not found`, 404);

      if (row.source === 'uploaded' && row.storageKey) {
        const filePath = path.join(uploadRoot, row.storageKey);
        const asDownload = String(req.query.download || '') === '1';
        res.setHeader('Content-Type', row.uploadedMimeType || 'application/pdf');
        res.setHeader(
          'Content-Disposition',
          `${asDownload ? 'attachment' : 'inline'}; filename="${(row.uploadedFileName || row.documentNumber || fileSlug).replace(/[^\w.-]+/g, '_')}.pdf"`
        );
        await pipeUploadToResponse(res, filePath, { contentType: row.uploadedMimeType || 'application/pdf' });
        return;
      }

      const { orgProfile, renderOrg, orgProfileId } = await loadOrgContext(req, row);
      const docObj = row.toObject ? row.toObject() : { ...row };
      docObj.taxMode = usesIgst(docObj.recipientStateCode, orgProfile.stateCode) ? 'igst' : 'cgst_sgst';
      const pdfBuffer = await buildPdf(docObj, renderOrg);
      const asDownload = String(req.query.download || '') === '1';
      const safeName = (row.documentNumber || row.docKey || fileSlug).replace(/[^\w./-]+/g, '_');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `${asDownload ? 'attachment' : 'inline'}; filename="${safeName}.pdf"`
      );
      res.send(pdfBuffer);
    })
  );
}

registerInvoiceLikeDocRoutes({
  basePath: 'delivery-challans',
  documentType: 'delivery_challan',
  notFoundLabel: 'Delivery challan',
  docKeyPrefix: 'DC',
  auditVerb: 'DELIVERY_CHALLAN',
  normalize: normalizeDeliveryChallanPayload,
  validate: validateDeliveryChallanPayload,
  nextNumber: nextDeliveryChallanNumber,
  buildPdf: buildDeliveryChallanPdfBuffer,
  fileSlug: 'delivery-challan',
});

registerInvoiceLikeDocRoutes({
  basePath: 'bill-of-supplies',
  documentType: 'bill_of_supply',
  notFoundLabel: 'Bill of supply',
  docKeyPrefix: 'BS',
  auditVerb: 'BILL_OF_SUPPLY',
  normalize: normalizeBillOfSupplyPayload,
  validate: validateBillOfSupplyPayload,
  nextNumber: nextBillOfSupplyNumber,
  buildPdf: buildBillOfSupplyPdfBuffer,
  fileSlug: 'bill-of-supply',
});

registerInvoiceLikeDocRoutes({
  basePath: 'debit-notes',
  documentType: 'debit_note',
  notFoundLabel: 'Debit note',
  docKeyPrefix: 'DN',
  auditVerb: 'DEBIT_NOTE',
  normalize: normalizeDebitNotePayload,
  validate: validateDebitNotePayload,
  nextNumber: nextDebitNoteNumber,
  buildPdf: buildDebitNotePdfBuffer,
  fileSlug: 'debit-note',
});

registerInvoiceLikeDocRoutes({
  basePath: 'quotations',
  documentType: 'quotation',
  notFoundLabel: 'Quotation',
  docKeyPrefix: 'QT',
  auditVerb: 'QUOTATION',
  normalize: normalizeQuotationPayload,
  validate: validateQuotationPayload,
  nextNumber: nextQuotationNumber,
  buildPdf: buildQuotationPdfBuffer,
  fileSlug: 'quotation',
});

router.get(
  '/commercial-meta',
  canRead,
  asyncHandler(async (_req, res) => {
    res.json({
      data: {
        commercialStatuses: COMMERCIAL_DOC_STATUSES,
        documentNumberStandards: DOCUMENT_NUMBER_STANDARDS,
        documentNumberFormat: 'PREFIXFY/MM/SEQ',
      },
    });
  })
);

export default router;
