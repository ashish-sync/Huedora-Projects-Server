import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import multer from 'multer';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { asyncHandler, AppError } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { getConsumablesCompletionBlockers } from './campConsumables.js';
import { uploadDir } from '../../config/paths.js';
import { requireSafeUploads, UPLOAD_RULES } from '../../utils/rejectUnsafeUpload.js';
import { createUploadStorage } from '../../storage/createUploadStorage.js';
import { deleteLocalUpload, renameLocalUpload } from '../../storage/persistUpload.js';
import { finalizeExecutionDocumentUploads } from '../../storage/finalizeExecutionDocs.js';
import { toSignedUploadUrl } from '../files/file.routes.js';
import { buildExecutionDocumentFileName } from './executionDocumentName.js';
import { EXEC_DOC_MAX_FILES_PER_REQUEST } from '../../storage/media/uploadLimits.js';
import {
  applyExecutorDraft,
  applyGpsCaptureInTime,
  applyGpsCaptureOutTime,
  assertInviteEditable,
  createOrRefreshExecutionInvite,
  evaluateGpsAgainstCamp,
  executorSubmitBlockers,
  EXECUTION_DOC_TYPES,
  loadMappedConsumables,
  onlyMappedConsumables,
  publicExecutionContext,
  resolveExecutionInvite,
} from './campExecute.service.js';
import { isGpsSelfieDocType, normalizeExecutionDocType } from './campOps.lifecycle.js';
import { recordSelfieReceipt } from './campAccountability.js';
import { registerFieldConsentRoutes } from './campConsent.routes.js';
import { consentConfigForCamp, keepPatientForm } from './campPatientForm.js';
import { consentSubmitBlockers, fieldConsentContext, syncPatientCount } from './campConsent.service.js';

const router = Router();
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

/** Patient test reports: own folder, random names, no original file name kept. */
const patientReportUpload = multer({
  storage: createUploadStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir('patient-reports')),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 6);
      file.originalname = `test-report${ext}`;
      cb(null, `${randomUUID()}${ext}`);
    },
  }),
  limits: { fileSize: CAMP_DOC_MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    const allowed = mime.startsWith('image/') || mime === 'application/pdf';
    cb(allowed ? null : new AppError('The test report must be a photo or PDF (max 10 MB)', 400, 'VALIDATION_ERROR'), allowed);
  },
});

const linkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  message: { error: { message: 'Too many requests. Try again later.', code: 'RATE_LIMIT' } },
});

function withSignedDocs(context) {
  return {
    ...context,
    documents: (context.documents || []).map((doc) => ({
      ...doc,
      url: doc.url ? toSignedUploadUrl(doc.url) : '',
    })),
  };
}

async function sendContext(res, invite, camp) {
  const fieldConsent = await fieldConsentContext(camp);
  const mapped = await loadMappedConsumables(camp, { ownOnly: fieldConsent.enabled });
  const context = withSignedDocs(publicExecutionContext(invite, camp, mapped));
  // A submitted form is shown exactly as it was sent.
  if (fieldConsent.enabled && !context.invite.locked) {
    context.form.consumablesUsed = onlyMappedConsumables(context.form.consumablesUsed, mapped);
  }
  res.set('Cache-Control', 'no-store');
  res.json({ data: { ...context, fieldConsent } });
}

/** Typed form values. With patient entry on, patients are counted and only mapped consumables are kept. */
async function applyFormValues(camp, input = {}) {
  await keepPatientForm(camp);
  const { enabled } = await consentConfigForCamp(camp);
  if (!enabled) return applyExecutorDraft(camp, input);
  const { patientsScreened, actualPatients, patientsCount, ...rest } = input;
  if (rest.consumablesUsed !== undefined) {
    rest.consumablesUsed = onlyMappedConsumables(rest.consumablesUsed, await loadMappedConsumables(camp, { ownOnly: true }));
  }
  applyExecutorDraft(camp, rest);
  await syncPatientCount(camp);
  return camp;
}

function isOwnedExecutionDocName(existing, storedName) {
  return (existing || []).some(
    (doc) => doc.storedName === storedName || doc.fileName === storedName,
  );
}

function executionDocMatchId(doc) {
  return [
    doc?.fileId,
    doc?.id,
    doc?._id,
    doc?.storedName,
    doc?.fileName,
    doc?.url,
  ]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
}

async function appendExecutionDocs(camp, { files, docType, docNote }) {
  const prior = Array.isArray(camp.executionDocuments) ? camp.executionDocuments : [];
  // GPS selfies are single-slot — replacing avoids a stuck "Captured" ghost after delete/recapture.
  const replacedGps = isGpsSelfieDocType(docType)
    ? prior.filter((doc) => normalizeExecutionDocType(doc?.docType) === docType)
    : [];
  const existing = isGpsSelfieDocType(docType)
    ? prior.filter((doc) => normalizeExecutionDocType(doc?.docType) !== docType)
    : prior;
  const uploadedAt = new Date().toISOString();
  const usedNames = existing.flatMap((doc) => [doc.fileName, doc.storedName]).filter(Boolean);
  const added = [];

  for (const [index, file] of files.entries()) {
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
        // Owned by this camp (including selfie being replaced) → allow overwrite.
        if (isOwnedExecutionDocName(prior, candidate)) return false;
        // Orphaned/foreign file on disk → bump to -2, -3, …
        return true;
      },
    });
    usedNames.push(displayName, storedName);

    const tempPath = path.join(campUploadRoot, file.filename);
    const finalPath = path.join(campUploadRoot, storedName);
    if (tempPath !== finalPath && fs.existsSync(finalPath)) {
      if (!isOwnedExecutionDocName(prior, storedName)) {
        throw new AppError(
          `Execution document name conflict for ${displayName}`,
          409,
          'UPLOAD_NAME_CONFLICT',
        );
      }
      fs.unlinkSync(finalPath);
    }
    await renameLocalUpload(tempPath, finalPath, {
      contentType: file.mimetype,
      deferR2: false,
      originalName: displayName,
    });

    added.push({
      id: storedName,
      fileId: storedName,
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
  if (typeof camp.markModified === 'function') camp.markModified('executionDocuments');
  const selfie = added[added.length - 1];
  if (docType === 'gps_selfie' && selfie?.url) camp.inTimeSelfieUrl = selfie.url;
  if (docType === 'gps_selfie_out' && selfie?.url) camp.outTimeSelfieUrl = selfie.url;

  // Remove prior GPS files that were replaced (same slot, different stored name).
  for (const old of replacedGps) {
    const oldName = String(old?.storedName || '').trim();
    if (!oldName) continue;
    if (added.some((doc) => doc.storedName === oldName)) continue;
    await deleteLocalUpload(path.join(campUploadRoot, oldName)).catch(() => {});
  }
  return added;
}

router.get(
  '/:token',
  linkLimiter,
  asyncHandler(async (req, res) => {
    const { invite, camp } = await resolveExecutionInvite(req.params.token);
    await sendContext(res, invite, camp);
  }),
);

router.put(
  '/:token/draft',
  linkLimiter,
  asyncHandler(async (req, res) => {
    const { invite, camp } = await resolveExecutionInvite(req.params.token);
    await assertInviteEditable(invite, camp);
    const before = camp.toObject();
    await applyFormValues(camp, req.body || {});
    await camp.save();
    invite.lastDraftAt = new Date().toISOString();
    await invite.save();
    await writeAudit({
      action: 'camp_ops.executor_draft',
      entityType: 'camp_ops_camp',
      entityId: camp._id,
      before,
      after: camp.toObject(),
      actorEmail: 'executor-link',
      requestId: req.correlationId,
      actorType: 'SYSTEM',
    });
    await sendContext(res, invite, camp);
  }),
);

router.post(
  '/:token/documents',
  linkLimiter,
  (req, _res, next) => {
    req.uploadMaxBytes = CAMP_DOC_MAX_BYTES;
    next();
  },
  campDocUpload.array('documents', EXEC_DOC_MAX_FILES_PER_REQUEST),
  requireSafeUploads(UPLOAD_RULES.anySafe),
  asyncHandler(async (req, res) => {
    const { invite, camp } = await resolveExecutionInvite(req.params.token);
    await assertInviteEditable(invite, camp);

    const docType = normalizeExecutionDocType(req.body?.docType || 'other');
    const docNote = String(req.body?.docNote || '').trim();
    if (!EXECUTION_DOC_TYPES.includes(docType) || docType === 'other') {
      throw new AppError('Upload Doctor Form, Patient Form, or GPS Selfie', 400, 'VALIDATION_ERROR');
    }
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) throw new AppError('Select at least one file', 400, 'VALIDATION_ERROR');
    if (isGpsSelfieDocType(docType)) {
      const invalid = files.find((file) => !String(file.mimetype || '').startsWith('image/'));
      if (invalid) throw new AppError('GPS Selfie must be an image file', 400, 'VALIDATION_ERROR');
      const gps = evaluateGpsAgainstCamp(camp, {
        latitude: req.body?.latitude ?? req.body?.lat,
        longitude: req.body?.longitude ?? req.body?.lng,
        accuracy: req.body?.accuracy,
      });
      if (docType === 'gps_selfie_out') {
        camp.executorGpsOut = gps;
        applyGpsCaptureOutTime(camp, req.body?.outTime);
      } else {
        camp.executorGps = gps;
        applyGpsCaptureInTime(camp, req.body?.inTime);
      }
    }

    try {
      await finalizeExecutionDocumentUploads(req, { docType });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        err?.message || 'Could not process the uploaded file. Try a smaller image.',
        err?.status || 500,
        err?.code || 'UPLOAD_OPTIMIZE_FAILED',
      );
    }

    await keepPatientForm(camp);
    const before = camp.toObject();
    await appendExecutionDocs(camp, { files, docType, docNote });
    recordSelfieReceipt(camp, {
      docType,
      source: 'executor',
      phoneTime: docType === 'gps_selfie_out' ? req.body?.outTime : req.body?.inTime,
      gps: docType === 'gps_selfie_out' ? camp.executorGpsOut : camp.executorGps,
    });
    if (!camp.executorFormStatus) camp.executorFormStatus = 'draft';
    await camp.save();
    invite.lastDraftAt = new Date().toISOString();
    await invite.save();
    await writeAudit({
      action: 'camp_ops.executor_docs',
      entityType: 'camp_ops_camp',
      entityId: camp._id,
      before,
      after: camp.toObject(),
      actorEmail: 'executor-link',
      requestId: req.correlationId,
      actorType: 'SYSTEM',
    });
    await sendContext(res, invite, camp);
  }),
);

router.delete(
  '/:token/documents/:fileId',
  linkLimiter,
  asyncHandler(async (req, res) => {
    const { invite, camp } = await resolveExecutionInvite(req.params.token);
    await assertInviteEditable(invite, camp);
    const fileId = String(req.params.fileId || '').trim();
    if (!fileId) throw new AppError('Document id required', 400, 'VALIDATION_ERROR');
    const before = camp.toObject();
    const docs = Array.isArray(camp.executionDocuments) ? camp.executionDocuments : [];
    const removed = docs.find((doc) => executionDocMatchId(doc).includes(fileId));
    const next = docs.filter((doc) => !executionDocMatchId(doc).includes(fileId));
    if (next.length === docs.length) throw new AppError('Document not found', 404, 'NOT_FOUND');
    camp.executionDocuments = next;
    if (typeof camp.markModified === 'function') camp.markModified('executionDocuments');
    const removedType = normalizeExecutionDocType(removed?.docType);
    if (removedType === 'gps_selfie' && !next.some((d) => normalizeExecutionDocType(d.docType) === 'gps_selfie')) {
      camp.inTimeSelfieUrl = '';
      camp.executorGps = null;
    }
    if (removedType === 'gps_selfie_out' && !next.some((d) => normalizeExecutionDocType(d.docType) === 'gps_selfie_out')) {
      camp.outTimeSelfieUrl = '';
      camp.executorGpsOut = null;
    }
    await camp.save();
    if (removed?.storedName) {
      await deleteLocalUpload(path.join(campUploadRoot, removed.storedName)).catch(() => {});
    }
    await writeAudit({
      action: 'camp_ops.executor_docs_delete',
      entityType: 'camp_ops_camp',
      entityId: camp._id,
      before,
      after: camp.toObject(),
      actorEmail: 'executor-link',
      requestId: req.correlationId,
      actorType: 'SYSTEM',
    });
    await sendContext(res, invite, camp);
  }),
);

router.post(
  '/:token/submit',
  linkLimiter,
  asyncHandler(async (req, res) => {
    const { invite, camp } = await resolveExecutionInvite(req.params.token);
    await assertInviteEditable(invite, camp);

    // Apply any final draft fields in the same request.
    await applyFormValues(camp, req.body || {});
    const consent = await fieldConsentContext(camp);
    const mapped = await loadMappedConsumables(camp, { ownOnly: consent.enabled });
    const blockers = [
      ...consentSubmitBlockers(consent),
      // The six-step form lists every mapped item, so each one needs a value.
      ...(consent.enabled ? getConsumablesCompletionBlockers(mapped, camp.consumablesUsed) : []),
      ...executorSubmitBlockers(camp, mapped),
    ];
    if (blockers.length) {
      throw new AppError(blockers[0], 400, 'VALIDATION_ERROR', { blockers });
    }

    const before = camp.toObject();
    const now = new Date().toISOString();
    camp.executorFormStatus = 'submitted';
    camp.executorSubmittedAt = now;
    // Do NOT Mark Complete — staff reviews in Camp One.
    await camp.save();

    invite.status = 'SUBMITTED';
    invite.submittedAt = now;
    await invite.save();

    await writeAudit({
      action: 'camp_ops.executor_submit',
      entityType: 'camp_ops_camp',
      entityId: camp._id,
      before,
      after: camp.toObject(),
      actorEmail: 'executor-link',
      requestId: req.correlationId,
      actorType: 'SYSTEM',
    });

    await sendContext(res, invite, camp);
  }),
);

registerFieldConsentRoutes(router, {
  async loadEditable(token) {
    const { invite, camp } = await resolveExecutionInvite(token);
    await assertInviteEditable(invite, camp);
    return { invite, camp };
  },
  respond: sendContext,
  receiveReport: [patientReportUpload.single('report'), requireSafeUploads(UPLOAD_RULES.anySafe)],
});

export { createOrRefreshExecutionInvite };
export default router;
