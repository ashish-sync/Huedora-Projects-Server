import { randomBytes } from 'crypto';
import { AppError } from '../../utils/helpers.js';
import { runAtomic } from '../../store/runAtomic.js';
import { deleteDocument, upsertDocument } from '../../store/persistence.js';
import { writeAudit } from '../../utils/audit.js';
import { DeletionHistory } from './deletionHistory.model.js';

export const DELETION_REASON_MIN_LEN = 5;
export const DELETION_REASON_MAX_LEN = 500;
export const DELETION_HISTORY_COLLECTION = 'deletion_history';

/** Trusted internal callers only — never set from request handlers. */
export const TRUSTED_INTERNAL_DELETION = Symbol('TRUSTED_INTERNAL_DELETION');

function oid() {
  return randomBytes(12).toString('hex');
}

function plainDoc(doc) {
  if (!doc) return null;
  if (typeof doc.toObject === 'function') return doc.toObject();
  return JSON.parse(JSON.stringify(doc));
}

/**
 * Standard field: deletionReason only (body preferred, query fallback for legacy clients).
 */
export function readDeletionReasonInput(req) {
  const raw = req?.body?.deletionReason ?? req?.query?.deletionReason ?? '';
  return String(raw ?? '').trim();
}

export function requireDeletionReason(req) {
  const reason = readDeletionReasonInput(req);
  if (!reason) {
    throw new AppError('Deletion remark is required', 400, 'DELETION_REASON_REQUIRED');
  }
  if (reason.length < DELETION_REASON_MIN_LEN) {
    throw new AppError(
      `Deletion remark must be at least ${DELETION_REASON_MIN_LEN} characters`,
      400,
      'DELETION_REASON_TOO_SHORT',
    );
  }
  if (reason.length > DELETION_REASON_MAX_LEN) {
    throw new AppError(
      `Deletion remark must be at most ${DELETION_REASON_MAX_LEN} characters`,
      400,
      'DELETION_REASON_TOO_LONG',
    );
  }
  return reason;
}

/**
 * Stamp soft-delete metadata on an entity (mutates in place).
 * Does not clear prior deletionReason history — history lives in deletion_history.
 */
export function stampSoftDeleted(doc, { actorId, deletionReason, at = null } = {}) {
  if (!doc) return doc;
  const when = at || new Date().toISOString();
  doc.isDeleted = true;
  doc.deletedAt = when;
  doc.deletedBy = actorId != null ? String(actorId) : null;
  if (deletionReason != null) {
    doc.deletionReason = String(deletionReason).trim();
  }
  if (Object.prototype.hasOwnProperty.call(doc, 'isActive')) {
    doc.isActive = false;
  }
  if (Object.prototype.hasOwnProperty.call(doc, 'updatedAt') || doc.updatedAt !== undefined) {
    doc.updatedAt = when;
  }
  return doc;
}

function buildHistoryRow({
  req,
  module,
  entityType,
  entityId,
  action,
  deletionReason,
  deletionKind = 'soft',
  before = null,
  at = null,
}) {
  const when = at || new Date().toISOString();
  return {
    _id: oid(),
    at: when,
    userId: req?.user?._id != null ? String(req.user._id) : null,
    userEmail: req?.user?.email || null,
    module: String(module || ''),
    entityType: String(entityType || ''),
    entityId: entityId != null ? String(entityId) : null,
    action: String(action || ''),
    deletionReason: String(deletionReason || '').trim(),
    deletionKind: deletionKind === 'hard' ? 'hard' : 'soft',
    requestId: req?.requestId || null,
    source: req?.user ? 'UI' : 'API',
    beforeSnapshot: before ? plainDoc(before) : null,
    createdAt: when,
  };
}

async function writeDeletionAudit({
  req,
  action,
  entityType,
  entityId,
  before,
  after,
  deletionReason,
  module,
  result = 'SUCCESS',
}) {
  await writeAudit({
    actorId: req?.user?._id || null,
    actorEmail: req?.user?.email || null,
    action,
    entityType,
    entityId,
    before: before ? plainDoc(before) : null,
    after: after ? plainDoc(after) : null,
    requestId: req?.requestId || null,
    source: 'UI',
    module: module || null,
    reason: deletionReason,
    activityType: 'delete',
    result,
  });
}

/**
 * Soft-delete: atomically persist entity + independent history, then one audit event.
 * Call only from user-facing delete handlers after RBAC checks.
 */
export async function commitUserSoftDeletion({
  req,
  collection,
  doc,
  before,
  module,
  entityType,
  action,
  deletionReason: providedReason = null,
  mutate = null,
}) {
  const deletionReason = providedReason || requireDeletionReason(req);
  const beforePlain = before ? plainDoc(before) : plainDoc(doc);
  const actorId = req?.user?._id || null;
  const at = new Date().toISOString();

  stampSoftDeleted(doc, { actorId, deletionReason, at });
  if (typeof mutate === 'function') mutate(doc, { deletionReason, at, actorId });
  if (actorId != null && Object.prototype.hasOwnProperty.call(doc, 'updatedBy')) {
    doc.updatedBy = actorId;
  }

  const afterPlain = plainDoc(doc);
  const historyRow = buildHistoryRow({
    req,
    module,
    entityType,
    entityId: afterPlain?._id || beforePlain?._id,
    action,
    deletionReason,
    deletionKind: 'soft',
    before: beforePlain,
    at,
  });

  await runAtomic(async () => ({
    upserts: [
      { collection, docs: [afterPlain], replace: true },
      { collection: DELETION_HISTORY_COLLECTION, docs: [historyRow], replace: true },
    ],
    result: afterPlain,
  }));

  // Sync in-memory model instance if present
  if (doc && typeof doc !== 'object') {
    /* no-op */
  } else if (doc) {
    Object.assign(doc, afterPlain);
  }

  await writeDeletionAudit({
    req,
    action,
    entityType,
    entityId: historyRow.entityId,
    before: beforePlain,
    after: afterPlain,
    deletionReason,
    module,
  });

  return { doc: afterPlain, historyRow, deletionReason };
}

/**
 * Hard delete: write independent history (+ audit) BEFORE permanently removing the row.
 * If the hard remove fails after history is written, history remains (traceable attempt).
 */
export async function commitUserHardDeletion({
  req,
  collection,
  doc,
  before = null,
  module,
  entityType,
  action,
  deletionReason: providedReason = null,
}) {
  const deletionReason = providedReason || requireDeletionReason(req);
  const beforePlain = before ? plainDoc(before) : plainDoc(doc);
  const entityId = beforePlain?._id;
  const at = new Date().toISOString();
  const historyRow = buildHistoryRow({
    req,
    module,
    entityType,
    entityId,
    action,
    deletionReason,
    deletionKind: 'hard',
    before: beforePlain,
    at,
  });

  // History first (independent of entity removal)
  await upsertDocument(DELETION_HISTORY_COLLECTION, historyRow, { replace: true });
  await writeDeletionAudit({
    req,
    action,
    entityType,
    entityId,
    before: beforePlain,
    after: null,
    deletionReason,
    module,
  });

  const ok = await deleteDocument(collection, entityId);
  if (!ok) {
    throw new AppError('Record could not be permanently removed', 500, 'HARD_DELETE_FAILED');
  }

  return { historyRow, deletionReason, entityId };
}

/**
 * Trusted internal / automated soft-delete — no remark required.
 * Must pass trustToken === TRUSTED_INTERNAL_DELETION.
 * Does not write deletion_history or user-facing delete audit (callers may audit separately).
 */
export function assertTrustedInternal(trustToken) {
  if (trustToken !== TRUSTED_INTERNAL_DELETION) {
    throw new AppError('Internal deletion token required', 500, 'INTERNAL_DELETE_FORBIDDEN');
  }
}

export async function commitTrustedInternalSoftDeletion({
  trustToken,
  collection,
  doc,
  actorId = null,
  deletionReason = '',
  mutate = null,
}) {
  assertTrustedInternal(trustToken);
  const at = new Date().toISOString();
  stampSoftDeleted(doc, {
    actorId,
    deletionReason: deletionReason || 'system',
    at,
  });
  if (typeof mutate === 'function') mutate(doc, { at, actorId });
  const afterPlain = plainDoc(doc);
  await upsertDocument(collection, afterPlain, { replace: true });
  if (doc) Object.assign(doc, afterPlain);
  return { doc: afterPlain };
}

/**
 * Record a restore as its own audit event. Never deletes deletion_history rows.
 */
export async function recordRestorationAudit({
  req,
  action,
  entityType,
  entityId,
  before,
  after,
  reason,
  module,
}) {
  const restoreReason = String(reason || '').trim();
  if (!restoreReason) {
    throw new AppError('Restore reason is required', 400, 'RESTORE_REASON_REQUIRED');
  }
  await writeAudit({
    actorId: req?.user?._id || null,
    actorEmail: req?.user?.email || null,
    action,
    entityType,
    entityId,
    before: before ? plainDoc(before) : null,
    after: after ? plainDoc(after) : null,
    requestId: req?.requestId || null,
    source: 'UI',
    module: module || null,
    reason: restoreReason,
    activityType: 'update',
    result: 'SUCCESS',
  });
}

export { DeletionHistory, plainDoc };
