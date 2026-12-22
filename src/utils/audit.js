import { AuditLog } from '../modules/audit/audit.model.js';
import { sanitizeAuditSnapshot } from './stripEmbeddedMedia.js';
import { buildAuditChanges, summarizeChanges } from '../modules/notifications/fieldDiff.js';
import {
  isSensitiveActivityAction,
  resolveActivityModule,
  resolveActivitySeverity,
  resolveActivitySource,
  resolveActivityType,
} from '../modules/audit/activityLog.js';
import { clientIp, currentRequestContext } from './requestContext.js';
import { maskAuditValue } from './auditMask.js';
import { entryFingerprint } from './auditChain.js';
import { normalizeEntityId } from './entityIds.js';
import { queryCollection } from '../store/persistence.js';

/**
 * One writer at a time, so every entry can carry the previous entry's fingerprint.
 * `chainHead` is the last written { seq, hash }; it is read from the log once per process.
 */
let queue = Promise.resolve();
let chainHead = null;

async function loadChainHead() {
  if (chainHead) return chainHead;
  try {
    const { data } = await queryCollection('audit_logs', {
      filter: { seq: { $gte: 1 } }, // the local file store ignores $gt: 0
      sort: { seq: -1 },
      limit: 1,
      count: false,
    });
    const last = data?.[0];
    chainHead = last ? { seq: Number(last.seq) || 0, hash: last.hash || '' } : { seq: 0, hash: '' };
  } catch {
    chainHead = { seq: 0, hash: '' };
  }
  return chainHead;
}

/** Forget the cached chain position (tests that swap the data folder or database). */
export function resetAuditChainForTests() {
  chainHead = null;
  queue = Promise.resolve();
}

/** Wait until every queued Activity Log entry has been written. */
export function flushAuditQueue() {
  return queue;
}

function clean(snapshot) {
  return snapshot == null ? null : maskAuditValue(sanitizeAuditSnapshot(snapshot));
}

/**
 * Append-only activity event writer.
 * New fields are optional so existing call sites keep working; catalog fills defaults.
 * Who, IP, browser and request id come from the current request when not given.
 * Failures are logged and do not throw (callers must not lose the business write).
 */
export async function writeAudit({
  actorId = null,
  actorType = 'USER',
  actorEmail = null,
  action,
  entityType = null,
  entityId = null,
  before = null,
  after = null,
  ip = null,
  userAgent = null,
  requestId = null,
  result = 'SUCCESS',
  message = null,
  module = null,
  source = null,
  severity = null,
  reason = null,
  programmeId = null,
  activityType = null,
  relatedEventId = null,
  reversalOfEventId = null,
  reversedByEventId = null,
  changes = null,
  actorName = null,
} = {}) {
  const ctx = currentRequestContext();
  const req = ctx?.req;
  if (ctx) {
    ctx.wroteAudit = true;
    if (entityId != null && entityId !== '') ctx.auditedIds.add(String(entityId));
  }
  const user = req?.user && (actorId == null || String(req.user._id) === String(actorId)) ? req.user : null;

  const task = async () => {
    try {
      const beforeSnap = clean(before);
      const afterSnap = clean(after);
      const changeList = Array.isArray(changes)
        ? changes
        : (beforeSnap && afterSnap ? buildAuditChanges(beforeSnap, afterSnap) : []);
      let msg = message;
      if (!msg && changeList.length) msg = summarizeChanges(changeList);

      const resolvedModule = module
        || resolveActivityModule(action, entityType, actorType).id;
      const resolvedSource = resolveActivitySource({ source, action, actorType });
      const resolvedSeverity = resolveActivitySeverity(action, severity);
      const resolvedType = resolveActivityType(action, activityType);
      const reasonText = reason == null ? null : String(reason).trim() || null;

      if (isSensitiveActivityAction(action) && !reasonText) {
        console.warn(
          `[audit] sensitive action missing reason: ${action} entity=${entityType || ''}/${entityId || ''}`,
        );
      }

      const head = await loadChainHead();
      const row = {
        seq: head.seq + 1,
        at: new Date().toISOString(),
        actorId: normalizeEntityId(actorId ?? user?._id ?? null) || (actorId ?? user?._id ?? null),
        actorType,
        actorEmail: actorEmail ?? user?.email ?? null,
        actorName: user?.name || user?.fullName || actorName || null,
        action,
        entityType,
        entityId: entityId == null ? null : (normalizeEntityId(entityId) || entityId),
        before: beforeSnap,
        after: afterSnap,
        changes: changeList.length ? maskAuditValue(changeList) : null,
        ip: ip ?? clientIp(req),
        userAgent: userAgent ?? (req?.headers?.['user-agent'] || null),
        requestId: requestId ?? req?.requestId ?? null,
        result,
        message: msg,
        module: resolvedModule,
        source: resolvedSource,
        severity: resolvedSeverity,
        activityType: resolvedType,
        reason: reasonText,
        programmeId: programmeId == null || programmeId === '' ? null : String(programmeId),
        relatedEventId: relatedEventId || null,
        reversalOfEventId: reversalOfEventId || null,
        reversedByEventId: reversedByEventId || null,
      };
      row.hash = entryFingerprint(row, head.hash);
      row.prevHash = head.hash || null;
      const saved = await AuditLog.create(row);
      chainHead = { seq: row.seq, hash: row.hash };
      return saved;
    } catch (err) {
      // Re-read the chain position next time, in case another write moved it.
      chainHead = null;
      console.error('[audit] writeAudit failed', {
        action,
        entityType,
        entityId,
        message: err?.message,
      });
      return null;
    }
  };
  const run = queue.then(task, task);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

export { buildAuditChanges, summarizeChanges };
