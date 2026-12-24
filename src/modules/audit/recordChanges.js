/**
 * Automatic Activity Log entries for record changes.
 *
 * Every create, change and delete that goes through the model layer (`defineCollection`) is
 * noticed here. During an API request the changes are held until the response is sent; any
 * record that the route already described with its own Activity Log entry is skipped, so
 * nothing is logged twice. Outside a request (scheduled jobs) changes are logged at once,
 * attributed to the system.
 *
 * A request that changes data but records nothing at all still leaves one entry, and so does
 * a refused or failed attempt, so every action by a signed-in person can be traced.
 */
import { setRecordChangeHook } from '../../store/filedb.js';
import { clientIp, currentRequestContext, onRequestFinish } from '../../utils/requestContext.js';
import { buildAuditChanges } from '../notifications/fieldDiff.js';
import { sanitizeAuditSnapshot } from '../../utils/stripEmbeddedMedia.js';
import { writeAudit } from '../../utils/audit.js';
import { moduleForRoute } from './activityLog.js';

/** Logs, queues, caches and chatter: never tracked field by field. */
const UNTRACKED = new Set([
  'audit_logs', 'app_state', 'counters', 'widgets', 'notifications', 'entity_watches',
  'refresh_tokens', 'chat_conversations', 'chat_messages', 'buzz_posts', 'buzz_comments',
  'calendar_events', 'email_deliveries', 'email_attachments', 'device_schedule_outbox',
  'device_locks', 'camp_ops_inbound_emails', 'camp_ops_parser_audit', 'import_jobs',
  'logistics_inventory_balances', 'logistics_ledger_entries', 'deletion_history',
  'master_rename_jobs', 'picklist_suggestions', 'asset_events', 'agreement_activities',
  'verification_activities', 'stored_files',
  // Health data and phone numbers: each step has its own entry without them (campConsent.routes.js).
  'camp_ops_consents', 'camp_ops_patients',
  // A copy the system makes when a camp starts.
  'camp_ops_patient_forms',
]);
const UNTRACKED_RE = /^(__test|dashboard_aggregate_test|.*_cache$)/;

/** Fields that change on their own (sign-in times, counters) and are not a business change. */
const IGNORED_FIELD_RE = /^(updatedAt|createdAt|__v|__clearKeys|updatedBy|updatedById|lastLogin\w*|lastSeen\w*|lastActive\w*|failedLogin\w*|loginAttempts|lockUntil|tokenVersion|scheduleVersion|_search\w*|searchText)$/;

/** Requests whose purpose is chatter or reading, not changing business data. */
const QUIET_PATH_RE = /\/(chat|buzz|calendar|notifications|breaks\/(heartbeat|ping|presence|report)|breaks-helper|auth\/(refresh|login|logout|me)|presence|preview|dry-run|availability|presign|sign$|render-pdf|analyze|fill-preview|zen|support\/requests)(\/|$|\?)/i;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

let forceEnabled = null;
/** Tests: switch automatic tracking on or off regardless of environment. */
export function setRecordTrackingForTests(value) {
  forceEnabled = value;
}

function trackingEnabled() {
  if (forceEnabled != null) return forceEnabled;
  if (String(process.env.AUDIT_RECORD_CHANGES || '').toLowerCase() === 'off') return false;
  // Other test files count Activity Log rows; they opt in explicitly.
  if (process.env.NODE_TEST_CONTEXT || process.env.VITEST) return false;
  return true;
}

export function isTrackedCollection(name) {
  return Boolean(name) && !UNTRACKED.has(name) && !UNTRACKED_RE.test(name);
}

function strip(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const out = {};
  for (const [key, value] of Object.entries(doc)) {
    if (typeof value === 'function') continue;
    out[key] = value;
  }
  return out;
}

function businessChanges(before, after) {
  return buildAuditChanges(sanitizeAuditSnapshot(before || {}), sanitizeAuditSnapshot(after || {}))
    .filter((change) => !IGNORED_FIELD_RE.test(String(change.field).split('.')[0]));
}

/** Short label of a record for the log: its own code or name when it has one. */
function recordLabel(doc) {
  if (!doc) return null;
  for (const key of ['campId', 'code', 'documentNumber', 'invoiceNumber', 'requestNumber', 'serialNumber', 'assetCode', 'name', 'title', 'fullName', 'email']) {
    const value = doc[key];
    if (value != null && String(value).trim()) return String(value).trim().slice(0, 120);
  }
  return null;
}

/** Only the fields that changed, so entries stay small. */
function slice(doc, changes) {
  if (!doc) return null;
  const keys = new Set(changes.map((c) => String(c.field).split('.')[0]));
  const out = { _id: doc._id };
  const label = recordLabel(doc);
  if (label) out._label = label;
  for (const key of keys) if (key in doc) out[key] = doc[key];
  return out;
}

function entryFor(name, op, before, after) {
  const ref = after || before;
  const id = ref?._id == null ? null : String(ref._id);
  const isDelete = op === 'delete' || (before && !before.isDeleted && after?.isDeleted === true);
  const isRestore = before?.isDeleted === true && after && after.isDeleted === false;
  const changes = op === 'create' || op === 'delete' ? [] : businessChanges(before, after);
  if (op === 'update' && !changes.length) return null;
  const kind = op === 'create' ? 'CREATE' : isDelete ? 'DELETE' : isRestore ? 'RESTORE' : 'UPDATE';
  return {
    action: `RECORD.${kind}`,
    entityType: name,
    entityId: id,
    before: op === 'create' ? null : (op === 'delete' ? sanitizeAuditSnapshot(before) : slice(before, changes)),
    after: op === 'delete' ? null : (op === 'create' ? sanitizeAuditSnapshot(after) : slice(after, changes)),
    changes: changes.length ? changes : null,
    activityType: kind === 'CREATE' ? 'create' : kind === 'UPDATE' ? 'update' : 'status',
  };
}

function record(name, op, before, after) {
  if (!trackingEnabled() || !isTrackedCollection(name)) return;
  const entry = entryFor(name, op, strip(before), strip(after));
  if (!entry) return;
  const ctx = currentRequestContext();
  if (ctx?.req) {
    ctx.changes.push(entry);
    return;
  }
  void writeAudit({ ...entry, actorType: 'SYSTEM', source: 'Automation' });
}

function routeLabel(req) {
  const route = req.route?.path ? `${req.baseUrl || ''}${req.route.path}` : (req.originalUrl || req.url || '').split('?')[0];
  return String(route).replace(/^\/api\/v1/, '') || '/';
}

function resultFor(status) {
  if (status === 401 || status === 403) return 'DENIED';
  return status >= 400 ? 'FAILURE' : 'SUCCESS';
}

function flushRequest(ctx, req, res) {
  if (!trackingEnabled() || !ctx) return;
  const user = req.user;
  const status = res.statusCode;
  const failed = status >= 400;
  const changes = failed ? [] : ctx.changes.filter((c) => !c.entityId || !ctx.auditedIds.has(c.entityId));
  const actorType = user ? 'USER' : 'PUBLIC';
  // Named explicitly: the response may finish outside the request's own context.
  const who = {
    actorType,
    actorId: user?._id ?? null,
    actorEmail: user?.email ?? null,
    actorName: user?.name || user?.fullName || null,
    ip: clientIp(req),
    userAgent: req.headers?.['user-agent'] || null,
    requestId: req.requestId || null,
  };
  for (const entry of changes) {
    void writeAudit({ ...entry, ...who, source: 'UI' });
  }
  if (!MUTATING.has(req.method) || QUIET_PATH_RE.test(req.originalUrl || '')) return;
  if (!user && !failed) return;
  if (!failed && (ctx.wroteAudit || changes.length)) return;
  if (failed && ctx.wroteAudit) return;
  // 404 on a public link and 400 typing mistakes by anonymous visitors are noise.
  if (!user && status !== 401 && status !== 403) return;
  const route = routeLabel(req);
  void writeAudit({
    action: `REQUEST.${req.method}`,
    entityType: 'request',
    entityId: req.params?.id || req.params?.campId || null,
    ...who,
    result: resultFor(status),
    message: `${req.method} ${route} → ${status}`,
    activityType: 'system',
    module: moduleForRoute(route),
    source: 'UI',
    after: { route, status },
  });
}

let installed = false;
/** Turn automatic tracking on for this process (called once from app start-up). */
export function installRecordChangeTracking() {
  if (installed) return;
  installed = true;
  setRecordChangeHook({ tracks: (name) => trackingEnabled() && isTrackedCollection(name), record });
  onRequestFinish(flushRequest);
}

export const __test = { entryFor, flushRequest, QUIET_PATH_RE };
