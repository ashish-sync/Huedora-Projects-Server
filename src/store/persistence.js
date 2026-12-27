import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { mergeDocumentFields } from './dataIntegrity.js';
import {
  idsEqual,
  isHexObjectId,
  normalizeDocumentEntityIds,
  normalizeEntityId,
} from '../utils/entityIds.js';
import { WHATSAPP_INDEX_SPECS, WHATSAPP_NEVER_CACHE } from '../modules/whatsapp/whatsapp.indexes.js';

export {
  mergeDocumentFields,
  assignPreservingExisting,
  isBlankValue,
  pickDefinedPatch,
  assertNotStale,
  resolveClearKeys,
} from './dataIntegrity.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let mode = 'file';
let mongoDb = null;
/**
 * Default file-store folder. Under `node --test` (NODE_TEST_CONTEXT is set in
 * test processes) use a throwaway temp folder so tests never write test users,
 * chats or rotated refresh tokens into the developer's real data/ folder.
 * Tests that need a specific folder still pass `dataDirectory`; set
 * TYLO_TEST_REAL_DATA=1 to opt back into data/.
 */
function defaultDataDirectory() {
  const realData = path.resolve(__dirname, '../../data');
  if (!process.env.NODE_TEST_CONTEXT || process.env.TYLO_TEST_REAL_DATA === '1') return realData;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-test-data-'));
  process.once('exit', () => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
  return tmp;
}

let dataDir = defaultDataDirectory();
const cache = new Map();
/** @type {Map<string, number>} file mtimeMs when cache was loaded */
const fileMtime = new Map();
/** Serialize file-mode writes per collection (last writer still wins, but no interleaved writeFile). */
const writeLocks = new Map();
const registeredCollections = new Set();

/** Pretty-print only small collections — large ones blow disk and heap on every rewrite. */
const COMPACT_JSON_MIN_ROWS = 100;
const ALWAYS_COMPACT = new Set(['audit_logs', 'finance_commercial_documents', 'geo_pin_codes']);

/**
 * Never retain these in the process-local Map on Render (~512MB).
 * Login/audit writes and PIN masters previously full-hydrated here and OOM'd the instance.
 * Operational masters (camps/assets/…) must not stay forever either — dashboards used to
 * Model.aggregate → loadCollection and pin 150–250MB heapUsed before Sharp ran.
 */
const NEVER_CACHE_COLLECTIONS = new Set([
  'audit_logs',
  'client_mis_runs',
  'deletion_history',
  'email_attachments',
  'geo_pin_codes',
  'finance_commercial_documents',
  'refresh_tokens',
  'camp_ops_camps',
  'camp_ops_consents',
  'camp_ops_patients',
  'camp_ops_patient_forms',
  'camp_ops_feedback',
  'contacts',
  'assets',
  'asset_requests',
  'movements',
  'agreements',
  'verification_records',
  'notifications',
  'finance_expenses',
  'finance_invoices',
  'finance_payments',
  ...WHATSAPP_NEVER_CACHE,
]);

export function isCacheableCollection(name) {
  return !NEVER_CACHE_COLLECTIONS.has(String(name || ''));
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function collectionKey(name) {
  return `tylo_${name}`;
}

function filePath(name) {
  return path.join(dataDir, `${name}.json`);
}

function withWriteLock(name, fn) {
  const prev = writeLocks.get(name) || Promise.resolve();
  const run = prev.then(fn, fn);
  writeLocks.set(
    name,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  return run;
}

function shouldCompactJson(name, rows) {
  if (ALWAYS_COMPACT.has(name)) return true;
  return Array.isArray(rows) && rows.length >= COMPACT_JSON_MIN_ROWS;
}

function currentFileMtime(name) {
  try {
    return fs.statSync(filePath(name)).mtimeMs;
  } catch {
    return 0;
  }
}

export function registerCollection(name) {
  registeredCollections.add(name);
}

export function getRegisteredCollections() {
  return [...registeredCollections].sort();
}

export function getPersistenceMode() {
  return mode;
}

export function getMongoDb() {
  return mongoDb;
}

export function getDataDirectory() {
  return dataDir;
}

/** Cache footprint for memory diagnostics (doc counts only — no payloads). */
export function getCacheStats() {
  const collections = [];
  let totalDocs = 0;
  for (const [name, rows] of cache.entries()) {
    const count = Array.isArray(rows) ? rows.length : 0;
    totalDocs += count;
    collections.push({ name, count });
  }
  collections.sort((a, b) => b.count - a.count);
  return { mode, collectionCount: collections.length, totalDocs, collections: collections.slice(0, 20) };
}

export function configurePersistence({ backend = 'file', dataDirectory, db } = {}) {
  mode = backend === 'mongo' ? 'mongo' : 'file';
  mongoDb = db || null;
  if (dataDirectory) dataDir = path.resolve(dataDirectory);
  fs.mkdirSync(dataDir, { recursive: true });
  cache.clear();
  fileMtime.clear();
  cacheLoadedAt.clear();
}

/**
 * Persistence model (production assumptions)
 * ------------------------------------------
 * - Mongo mode: cacheable collections lazy-load into a process-local Map.
 *   Critical writes (upsertDocument) merge against a fresh Mongo findOne before
 *   replaceOne, then patch the cache only if already hydrated — never full-scan
 *   just to sync one row (that OOM'd Render free on login → audit_logs).
 * - NEVER_CACHE_COLLECTIONS are query/upsert only; prefer queryCollection().
 * - Safe topology: single API replica + Atlas (+ shared/persistent disk for uploads).
 * - Multi-instance: set MONGO_COLLECTION_CACHE_TTL_MS (e.g. 5000) so each replica
 *   reloads collections periodically. Without a shared cache bus, short TTL is the
 *   supported mitigation — not full linearizability across replicas.
 * - File mode: local JSON under data/ — development only.
 * - Native Mongo filter/limit pushdown remains the long-term escape hatch for scale.
 */

/** @type {Map<string, number>} */
const cacheLoadedAt = new Map();

function mongoCacheTtlMs() {
  const raw = process.env.MONGO_COLLECTION_CACHE_TTL_MS;
  if (raw === undefined || raw === '') return 0; // 0 = hold until explicit clear (single-replica default)
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** Exported for unit tests / ops diagnostics */
export function getMongoCollectionCacheTtlMs() {
  return mongoCacheTtlMs();
}

/**
 * Mongo: lazy-load collections on first access (do NOT hydrate entire DB into RAM at boot).
 * File: same — lazy-load on first access (avoids boot OOM when audit/commercial JSON is huge).
 */
export async function hydratePersistence() {
  cache.clear();
  fileMtime.clear();
  cacheLoadedAt.clear();
  if (mode === 'mongo') {
    if (!mongoDb) throw new Error('MongoDB persistence is not configured');
    const collections = await mongoDb.listCollections().toArray();
    const tyloCount = collections.filter(({ name }) => name.startsWith('tylo_')).length;
    console.log(
      `[db] Mongo persistence ready (${tyloCount} collection(s) — lazy-loaded, not pre-hydrated)`
    );
    return;
  }

  let fileCount = 0;
  try {
    fileCount = fs.readdirSync(dataDir).filter((f) => f.endsWith('.json')).length;
  } catch {
    fileCount = 0;
  }
  console.log(
    `[db] File persistence ready at ${dataDir} (${fileCount} json file(s) — lazy-loaded, not pre-hydrated)`
  );
}

/**
 * Return the live collection array (cache reference).
 * Callers that need isolation must clone matched documents themselves (Query.exec does).
 * Deep-cloning the full collection on every read caused multi‑GB RSS spikes with large audits.
 *
 * Prefer queryCollection() for paginated lists — it never loads the full Mongo collection.
 */
export async function loadCollection(name) {
  if (mode === 'mongo') {
    if (!mongoDb) throw new Error('MongoDB persistence is not configured');
    // Huge / append-only collections: ephemeral read only — never retain in RSS.
    if (!isCacheableCollection(name)) {
      console.warn(
        `[db] ephemeral full load of ${name} (never-cache) — prefer queryCollection / upsertDocument`,
      );
      return mongoDb.collection(collectionKey(name)).find({}).toArray();
    }
    const ttl = mongoCacheTtlMs();
    const loadedAt = cacheLoadedAt.get(name) || 0;
    const freshEnough = cache.has(name) && (ttl <= 0 || Date.now() - loadedAt < ttl);
    if (freshEnough) return cache.get(name);
    const rows = await mongoDb.collection(collectionKey(name)).find({}).toArray();
    cache.set(name, rows);
    cacheLoadedAt.set(name, Date.now());
    return rows;
  }

  const mtimeMs = currentFileMtime(name);
  if (cache.has(name) && fileMtime.get(name) === mtimeMs) {
    return cache.get(name);
  }
  const rows = readFileCollection(name);
  cache.set(name, rows);
  fileMtime.set(name, mtimeMs);
  return rows;
}

/**
 * Paginated / filtered read without hydrating the entire Mongo collection.
 * File mode falls back to loadCollection + in-memory match/sort/slice.
 *
 * @param {string} name logical collection name (e.g. camp_ops_camps)
 * @param {{ filter?: object, sort?: object|string, skip?: number, limit?: number|null, projection?: object }} [opts]
 * @returns {Promise<{ data: object[], total: number }>}
 */
export async function queryCollection(name, opts = {}) {
  const filter = opts.filter && typeof opts.filter === 'object' ? opts.filter : {};
  const skip = Math.max(0, Number(opts.skip) || 0);
  const limit = opts.limit == null ? null : Math.max(0, Number(opts.limit));
  const projection = opts.projection && typeof opts.projection === 'object' ? opts.projection : null;
  const sortSpec = normalizeSortSpec(opts.sort);

  // count: false skips countDocuments for callers that only use `data`
  // (find/findOne/populate/update paths) — it was a second query on every read.
  const wantTotal = opts.count !== false;

  if (mode === 'mongo' && mongoDb) {
    const col = mongoDb.collection(collectionKey(name));
    const maxTimeMSOpt = Number(opts.maxTimeMS) > 0 ? Number(opts.maxTimeMS) : 0;
    // limit: 0 means "count only". Mongo treats cursor.limit(0) as NO limit, so
    // this used to download every matching document just to return the total.
    if (limit === 0) {
      const total = wantTotal
        ? await col.countDocuments(filter, maxTimeMSOpt ? { maxTimeMS: maxTimeMSOpt } : {})
        : 0;
      return { data: [], total };
    }
    const cursor = col.find(filter);
    if (sortSpec) cursor.sort(sortSpec);
    if (skip) cursor.skip(skip);
    if (limit != null) cursor.limit(limit);
    if (projection) cursor.project(projection);
    const maxTimeMS = Number(opts.maxTimeMS) > 0 ? Number(opts.maxTimeMS) : 0;
    if (maxTimeMS) cursor.maxTimeMS(maxTimeMS);
    const countOpts = maxTimeMS ? { maxTimeMS } : {};
    if (!wantTotal) {
      const data = await cursor.toArray();
      return { data, total: data.length };
    }
    const [data, total] = await Promise.all([
      cursor.toArray(),
      col.countDocuments(filter, countOpts),
    ]);
    return { data, total };
  }

  // File / offline fallback — same semantics as Query.exec (full load once).
  const { matchDocument } = await import('./filedb.js');
  let rows = (await loadCollection(name)).filter((d) => matchDocument(d, filter));
  if (sortSpec) {
    const fields = Object.entries(sortSpec).map(([key, dir]) => ({
      key,
      dir: Number(dir) < 0 ? -1 : 1,
    }));
    rows = rows.slice().sort((a, b) => {
      for (const { key, dir } of fields) {
        const av = key.split('.').reduce((o, k) => (o == null ? o : o[k]), a);
        const bv = key.split('.').reduce((o, k) => (o == null ? o : o[k]), b);
        if (av < bv) return -1 * dir;
        if (av > bv) return 1 * dir;
      }
      return 0;
    });
  }
  const total = rows.length;
  if (skip) rows = rows.slice(skip);
  if (limit != null) rows = rows.slice(0, limit);
  if (projection) {
    rows = rows.map((row) => projectRow(row, projection));
  } else {
    rows = rows.map((row) => clone(row));
  }
  return { data: rows, total };
}

function normalizeSortSpec(sort) {
  if (!sort) return null;
  if (typeof sort === 'object' && !Array.isArray(sort)) {
    const out = {};
    for (const [key, dirVal] of Object.entries(sort)) {
      out[key] = Number(dirVal) < 0 ? -1 : 1;
    }
    return Object.keys(out).length ? out : null;
  }
  const out = {};
  for (const f of String(sort).split(/\s+/).filter(Boolean)) {
    const key = f.replace(/^-/, '');
    out[key] = f.startsWith('-') ? -1 : 1;
  }
  return Object.keys(out).length ? out : null;
}

function projectRow(row, projection) {
  const includeMode = Object.values(projection).some((v) => Number(v) === 1);
  const next = {};
  if (includeMode) {
    if (projection._id !== 0) next._id = row._id;
    for (const [k, v] of Object.entries(projection)) {
      if (k === '_id') continue;
      if (Number(v) === 1 && Object.prototype.hasOwnProperty.call(row, k)) next[k] = row[k];
    }
    return next;
  }
  Object.assign(next, clone(row));
  for (const [k, v] of Object.entries(projection)) {
    if (Number(v) === 0) delete next[k];
  }
  return next;
}

/** Ensure common list indexes (non-blocking; safe to call on boot). */
/** @type {{ ok: boolean, skipped?: boolean, failed: Array<{ collection: string, index: string, error?: string }>, ensuredAt: string | null }} */
let listIndexStatus = {
  ok: true,
  skipped: true,
  failed: [],
  ensuredAt: null,
};

export function getListIndexStatus() {
  return {
    ...listIndexStatus,
    failed: [...listIndexStatus.failed],
    notEnforced: [...(listIndexStatus.notEnforced || [])],
  };
}

/** Options passed to Mongo `createIndex`. Uniqueness indexes must not skip `unique`. */
export function mongoIndexOptions(idx = {}) {
  const options = { name: idx.name, background: true };
  if (idx.unique) options.unique = true;
  if (idx.sparse) options.sparse = true;
  if (idx.partialFilterExpression) options.partialFilterExpression = idx.partialFilterExpression;
  return options;
}

/** Mark indexes degraded when ensure throws before returning. */
export function markListIndexesFailed(errorMessage = 'ensureListIndexes failed') {
  listIndexStatus = {
    ok: false,
    skipped: false,
    failed: [{ collection: '*', index: 'ensure', error: String(errorMessage).slice(0, 200) }],
    ensuredAt: new Date().toISOString(),
  };
  return getListIndexStatus();
}

/** @param {{ only?: string | null }} [options] `only` limits the work to one collection (scripts). */
export async function ensureListIndexes({ only = null } = {}) {
  if (mode !== 'mongo' || !mongoDb) {
    listIndexStatus = {
      ok: true,
      skipped: true,
      failed: [],
      ensuredAt: new Date().toISOString(),
    };
    return { skipped: true, ok: true, results: [] };
  }
  const specs = [
    {
      name: 'camp_ops_camps',
      indexes: [
        { key: { isDeleted: 1, campDate: 1, startTime: 1 }, name: 'list_deleted_date_time' },
        { key: { isDeleted: 1, clientId: 1, campDate: 1 }, name: 'list_deleted_client_date' },
        { key: { isDeleted: 1, status: 1, lifecycleStage: 1 }, name: 'list_deleted_status_stage' },
        {
          key: { campId: 1 },
          name: 'uniq_campId',
          unique: true,
          // Non-blocking so boot survives until gated dedupe clears collisions.
          blocking: false,
        },
      ],
    },
    {
      name: 'camp_ops_consents',
      indexes: [
        { key: { tokenHash: 1 }, name: 'lookup_token' },
        { key: { campRefId: 1, role: 1 }, name: 'lookup_camp_role' },
        { key: { personKey: 1, clientId: 1 }, name: 'lookup_person_client' },
      ],
    },
    {
      name: 'camp_ops_patients',
      indexes: [{ key: { campRefId: 1, isDeleted: 1 }, name: 'lookup_camp_deleted' }],
    },
    {
      name: 'camp_ops_patient_forms',
      indexes: [{ key: { campRefId: 1 }, name: 'lookup_camp' }],
    },
    {
      name: 'camp_ops_feedback',
      indexes: [
        { key: { tokenHash: 1 }, name: 'lookup_token' },
        { key: { contactPhone: 1, requestedAt: 1 }, name: 'lookup_phone_requested' },
        { key: { status: 1, campDate: -1 }, name: 'list_status_date' },
        { key: { doctorKey: 1, submittedAt: -1 }, name: 'lookup_doctor_submitted' },
      ],
    },
    {
      name: 'camp_ops_clients',
      indexes: [{ key: { isDeleted: 1, name: 1 }, name: 'list_deleted_name' }],
    },
    {
      name: 'contacts',
      indexes: [
        { key: { isDeleted: 1, contactCategory: 1, name: 1 }, name: 'list_deleted_category_name' },
        { key: { isDeleted: 1, email: 1 }, name: 'list_deleted_email' },
        { key: { isDeleted: 1, contact: 1 }, name: 'list_deleted_contact_phone' },
      ],
    },
    {
      name: 'assets',
      indexes: [
        { key: { isDeleted: 1, agreementStatus: 1 }, name: 'dash_deleted_agreement_status' },
        { key: { isDeleted: 1, status: 1 }, name: 'dash_deleted_status' },
        { key: { isDeleted: 1, updatedAt: -1 }, name: 'list_deleted_updated' },
        { key: { isDeleted: 1, purchaseDate: 1 }, name: 'list_deleted_purchase_date' },
        { key: { isDeleted: 1, createdAt: 1 }, name: 'list_deleted_created' },
        { key: { isDeleted: 1, serialNumber: 1 }, name: 'list_deleted_serial' },
        { key: { isDeleted: 1, createdAt: -1 }, name: 'review_deleted_created' },
      ],
    },
    {
      name: 'agreements',
      indexes: [
        { key: { isDeleted: 1, status: 1, endDate: 1 }, name: 'dash_deleted_status_end' },
      ],
    },
    {
      name: 'movements',
      indexes: [
        { key: { isDeleted: 1, status: 1 }, name: 'dash_deleted_status' },
      ],
    },
    {
      name: 'verification_records',
      indexes: [
        { key: { isDeleted: 1, status: 1 }, name: 'dash_deleted_status' },
        { key: { campaignId: 1, assetId: 1, isDeleted: 1 }, name: 'lookup_campaign_asset' },
        { key: { periodKey: 1, isDeleted: 1 }, name: 'list_period_deleted' },
      ],
    },
    {
      // Verification board: pending invites for the board's records, in one query.
      name: 'verification_invites',
      indexes: [{ key: { recordId: 1, status: 1, isDeleted: 1 }, name: 'lookup_record_status' }],
    },
    {
      name: 'verification_campaigns',
      indexes: [
        { key: { periodKey: 1, isDeleted: 1 }, name: 'lookup_period_deleted' },
      ],
    },
    {
      name: 'finance_expenses',
      indexes: [
        { key: { isDeleted: 1, status: 1 }, name: 'dash_deleted_status' },
      ],
    },
    {
      name: 'finance_invoices',
      indexes: [
        { key: { isDeleted: 1, status: 1 }, name: 'dash_deleted_status' },
      ],
    },
    {
      name: 'finance_payments',
      indexes: [
        { key: { sourceType: 1, sourceId: 1 }, name: 'lookup_source' },
        { key: { financialYear: 1, pan: 1 }, name: 'lookup_year_pan' },
      ],
    },
    {
      name: 'finance_commercial_documents',
      indexes: [
        { key: { isDeleted: 1, documentType: 1, status: 1 }, name: 'dash_deleted_type_status' },
        {
          key: { documentNumber: 1 },
          name: 'uniq_live_document_number',
          unique: true,
          blocking: false,
          partialFilterExpression: {
            isDeleted: false,
            documentNumber: { $type: 'string', $gt: '' },
          },
        },
        {
          key: { 'documentNumberHistory.from': 1 },
          name: 'uniq_document_number_history_from',
          unique: true,
          sparse: true,
          blocking: false,
        },
      ],
    },
    {
      name: 'finance_org_profile',
      indexes: [
        {
          key: { documentCode: 1 },
          name: 'uniq_live_document_code',
          unique: true,
          blocking: false,
          partialFilterExpression: {
            // Partial indexes reject $ne. null also covers old profiles saved without isDeleted,
            // which the app treats as live. ($in here needs MongoDB 6.0+.)
            isDeleted: { $in: [false, null] },
            documentCode: { $type: 'string', $gt: '' },
          },
        },
      ],
    },
    {
      name: 'asset_requests',
      indexes: [
        { key: { isDeleted: 1, status: 1 }, name: 'dash_deleted_status' },
        { key: { isDeleted: 1, requestType: 1 }, name: 'dash_deleted_type' },
      ],
    },
    {
      name: 'repair_tickets',
      indexes: [
        { key: { isDeleted: 1, status: 1, slaDueAt: 1 }, name: 'dash_deleted_status_sla' },
      ],
    },
    {
      name: 'audit_logs',
      indexes: [
        { key: { at: -1 }, name: 'list_at' },
        { key: { actorEmail: 1, at: -1 }, name: 'list_actor_at' },
        { key: { result: 1, at: -1 }, name: 'list_result_at' },
        // Integrity check reads the log in order, 2,000 entries at a time.
        { key: { seq: 1 }, name: 'list_seq', blocking: false },
      ],
    },
    {
      name: 'geo_pin_codes',
      indexes: [{ key: { pinCode: 1 }, name: 'lookup_pin', blocking: false }],
    },
    {
      // Movement One lists: last changed first, the order parsePagination gives when none is asked for.
      name: 'logistics_in_out_entries',
      indexes: [{ key: { isDeleted: 1, updatedAt: -1 }, name: 'list_deleted_updated', blocking: false }],
    },
    {
      name: 'notifications',
      indexes: [
        { key: { userId: 1, createdAt: -1 }, name: 'list_user_created' },
        { key: { userId: 1, readAt: 1, createdAt: -1 }, name: 'list_user_read_created' },
        { key: { userId: 1, kind: 1, readAt: 1, createdAt: -1 }, name: 'list_user_kind_read' },
        // Badge polls: unread + type fallback when kind is missing on legacy rows.
        { key: { userId: 1, readAt: 1, type: 1, createdAt: -1 }, name: 'list_user_read_type' },
        { key: { userId: 1, groupKey: 1, readAt: 1 }, name: 'group_user_key_read' },
        { key: { userId: 1, archivedAt: 1, createdAt: -1 }, name: 'list_user_archived' },
      ],
    },
    {
      // Chat badge polls + conversation list: by participant, newest first.
      name: 'chat_conversations',
      indexes: [{ key: { participantIds: 1, lastMessageAt: -1 }, name: 'list_participant_last' }],
    },
    {
      // Message pages (conversationId, newest first) and unread counts per conversation.
      name: 'chat_messages',
      indexes: [{ key: { conversationId: 1, createdAt: -1 }, name: 'list_conversation_created' }],
    },
    {
      name: 'stored_files',
      indexes: [
        { key: { objectKey: 1, isDeleted: 1 }, name: 'lookup_object_key' },
      ],
    },
    {
      name: 'qie_verifications',
      indexes: [
        {
          key: { contactId: 1, employeeId: 1, docType: 1, isDeleted: 1 },
          name: 'list_contact_employee_doctype',
        },
        {
          key: { contentHash: 1, isDeleted: 1 },
          name: 'lookup_content_hash',
        },
      ],
    },
  ];
  specs.push({
    name: 'client_mis_runs',
    indexes: [
      { key: { scheduleId: 1, startedAt: -1 }, name: 'list_schedule_started' },
      { key: { status: 1 }, name: 'list_status' },
    ],
  });
  specs.push(...WHATSAPP_INDEX_SPECS);
  const results = [];
  for (const spec of specs) {
    if (only && spec.name !== only) continue;
    const col = mongoDb.collection(collectionKey(spec.name));
    for (const idx of spec.indexes) {
      try {
        await col.createIndex(idx.key, mongoIndexOptions(idx));
        results.push({ collection: spec.name, index: idx.name, ok: true });
      } catch (err) {
        results.push({
          collection: spec.name,
          index: idx.name,
          ok: false,
          blocking: idx.blocking !== false,
          error: String(err?.message || err).slice(0, 200),
        });
      }
    }
  }
  const failed = results.filter((r) => !r.ok && r.blocking !== false).map((r) => ({
    collection: r.collection,
    index: r.index,
    error: r.error,
  }));
  // Non-blocking indexes let the app start, but a missing unique index must never go unnoticed.
  const notEnforced = results
    .filter((r) => !r.ok && r.blocking === false)
    .map((r) => ({ collection: r.collection, index: r.index }));
  listIndexStatus = {
    ok: failed.length === 0,
    skipped: false,
    failed,
    notEnforced,
    ensuredAt: new Date().toISOString(),
  };
  return { ok: failed.length === 0, results, failed, notEnforced };
}

/**
 * Run an aggregation pipeline against a collection (Mongo only).
 * File mode returns null so callers can fall back.
 */
export async function aggregateCollection(name, pipeline = []) {
  if (mode !== 'mongo' || !mongoDb) return null;
  return mongoDb.collection(collectionKey(name)).aggregate(pipeline).toArray();
}

export function mongoCollectionName(logicalName) {
  return collectionKey(logicalName);
}

/**
 * Upsert a single document — avoids rewriting the entire collection to Mongo.
 * Blank/null fields do not erase existing values unless listed in `clearKeys`
 * (or doc.__clearKeys). Use clearKeys for intentional workflow clears
 * (e.g. return camp from Payout Queue → clear submittedToFinanceAt).
 */
export async function upsertDocument(name, doc, { session = null, clearKeys = [] } = {}) {
  if (!doc?._id) throw new Error('upsertDocument requires _id');
  const incoming = normalizeDocumentEntityIds(clone(doc));
  const docClearKeys = Array.isArray(incoming.__clearKeys) ? incoming.__clearKeys : [];
  delete incoming.__clearKeys;
  const mergeOpts = {
    clearKeys: [...new Set([...(clearKeys || []), ...docClearKeys].map((k) => String(k || '').trim()).filter(Boolean))],
  };

  if (mode === 'mongo') {
    if (!mongoDb) throw new Error('MongoDB persistence is not configured');
    const col = mongoDb.collection(collectionKey(name));
    const findOpts = session ? { session } : {};
    const writeOpts = session ? { upsert: true, session } : { upsert: true };
    let existing = await col.findOne({ _id: incoming._id }, findOpts);
    if (!existing && isHexObjectId(incoming._id)) {
      const raw = String(doc._id || '');
      if (raw && raw !== incoming._id) existing = await col.findOne({ _id: raw }, findOpts);
    }
    const plain = mergeDocumentFields(existing || {}, incoming, mergeOpts);
    plain._id = normalizeEntityId(plain._id) || plain._id;
    await col.replaceOne({ _id: plain._id }, plain, writeOpts);
    if (existing && String(existing._id) !== String(plain._id)) {
      await col.deleteOne({ _id: existing._id }, session ? { session } : {});
    }
    // Patch cache only if already hydrated — never find({}).toArray() for one write.
    if (cache.has(name) && isCacheableCollection(name)) {
      const rows = cache.get(name);
      const idx = rows.findIndex((r) => idsEqual(r._id, plain._id));
      if (idx >= 0) rows[idx] = plain;
      else rows.push(plain);
    }
    return plain;
  }

  const rows = await loadCollection(name);
  const idx = rows.findIndex((r) => idsEqual(r._id, incoming._id));
  const plain = mergeDocumentFields(idx >= 0 ? rows[idx] : {}, incoming, mergeOpts);
  plain._id = normalizeEntityId(plain._id) || plain._id;
  if (idx >= 0) rows[idx] = plain;
  else rows.push(plain);
  await saveCollection(name, rows);
  return plain;
}

/**
 * Change only the named fields of several documents, each with its own values.
 * Mongo uses $set / $unset per document, so other fields edited at the same moment are never
 * overwritten (unlike a read-merge-replace). Each document is one step on its own: safe on a
 * single server without transactions. Returns { updated, failed: [{ id, error }] }.
 *
 * @param {string} name logical collection name
 * @param {Array<{ id: string, set?: object, unset?: string[] }>} updates
 */
export async function setFieldsByIds(name, updates = []) {
  const list = (updates || []).filter((u) => u?.id && (Object.keys(u.set || {}).length || u.unset?.length));
  const result = { updated: 0, failed: [] };
  if (!list.length) return result;
  const now = new Date().toISOString();

  if (mode === 'mongo') {
    if (!mongoDb) throw new Error('MongoDB persistence is not configured');
    const col = mongoDb.collection(collectionKey(name));
    const CHUNK = 500;
    for (let i = 0; i < list.length; i += CHUNK) {
      const slice = list.slice(i, i + CHUNK);
      const ops = slice.map((u) => {
        const update = { $set: { ...(u.set || {}), updatedAt: now } };
        if (u.unset?.length) update.$unset = Object.fromEntries(u.unset.map((k) => [k, '']));
        return { updateOne: { filter: { _id: u.id }, update } };
      });
      try {
        const res = await col.bulkWrite(ops, { ordered: false });
        result.updated += Number(res?.modifiedCount ?? res?.nModified ?? slice.length) || 0;
      } catch (err) {
        // ordered:false — the rest still ran; report the ones that failed (e.g. a unique key clash).
        const errors = err?.writeErrors || err?.result?.getWriteErrors?.() || [];
        const failedIdx = new Set(errors.map((e) => e.index));
        for (const e of errors) {
          result.failed.push({ id: slice[e.index]?.id, error: String(e.errmsg || e.message || 'write failed').slice(0, 200) });
        }
        if (!errors.length) {
          slice.forEach((u) => result.failed.push({ id: u.id, error: String(err?.message || err).slice(0, 200) }));
        } else {
          result.updated += slice.length - failedIdx.size;
        }
      }
    }
    if (cache.has(name)) {
      const rows = cache.get(name);
      const failedIds = new Set(result.failed.map((f) => String(f.id)));
      for (const u of list) {
        if (failedIds.has(String(u.id))) continue;
        const row = rows.find((r) => idsEqual(r._id, u.id));
        if (!row) continue;
        Object.assign(row, u.set || {}, { updatedAt: now });
        for (const key of u.unset || []) delete row[key];
      }
    }
    return result;
  }

  const rows = await loadCollection(name);
  for (const u of list) {
    const row = rows.find((r) => idsEqual(r._id, u.id));
    if (!row) continue;
    Object.assign(row, u.set || {}, { updatedAt: now });
    for (const key of u.unset || []) delete row[key];
    result.updated += 1;
  }
  await saveCollection(name, rows);
  return result;
}

/**
 * Creates a document only if its _id is new, as one database step: of several callers, exactly one gets true.
 */
export async function insertDocumentOnce(name, doc) {
  if (mode === 'mongo') {
    if (!mongoDb) throw new Error('MongoDB persistence is not configured');
    try {
      await mongoDb.collection(collectionKey(name)).insertOne(clone(doc));
      return true;
    } catch (error) {
      if (error?.code === 11000) return false;
      throw error;
    }
  }
  const rows = await loadCollection(name);
  if (rows.some((row) => idsEqual(row._id, doc._id))) return false;
  await upsertDocument(name, doc);
  return true;
}

/** Batch upsert — merge each doc with the latest cached/persisted row (no silent field wipe). */
export async function bulkUpsertDocuments(name, docs = [], { session = null, replace = false, clearKeys = [] } = {}) {
  if (!docs.length) return 0;
  const mergeOpts = {
    clearKeys: [...new Set((clearKeys || []).map((k) => String(k || '').trim()).filter(Boolean))],
  };

  if (mode === 'mongo') {
    if (!mongoDb) throw new Error('MongoDB persistence is not configured');
    const col = mongoDb.collection(collectionKey(name));
    const findOpts = session ? { session } : {};
    const cached = cache.has(name) && isCacheableCollection(name) ? cache.get(name) : null;
    const byId = cached
      ? new Map(cached.map((r, i) => [normalizeEntityId(r._id) || String(r._id), i]))
      : null;
    const ops = [];

    for (const doc of docs) {
      if (!doc?._id) continue;
      const incoming = normalizeDocumentEntityIds(clone(doc));
      delete incoming.__clearKeys;
      const key = normalizeEntityId(incoming._id) || String(incoming._id);
      let existing = {};
      if (!replace) {
        if (byId?.has(key)) existing = cached[byId.get(key)] || {};
        else existing = (await col.findOne({ _id: key }, findOpts)) || {};
      }
      const plain = replace
        ? { ...(incoming || {}), _id: key }
        : mergeDocumentFields(existing || {}, incoming, mergeOpts);
      plain._id = key;
      if (cached) {
        if (byId.has(key)) cached[byId.get(key)] = plain;
        else {
          byId.set(key, cached.length);
          cached.push(plain);
        }
      }
      ops.push({
        replaceOne: {
          filter: { _id: plain._id },
          replacement: plain,
          upsert: true,
        },
      });
    }

    const CHUNK = 500;
    const writeOpts = session ? { ordered: true, session } : { ordered: false };
    for (let i = 0; i < ops.length; i += CHUNK) {
      await col.bulkWrite(ops.slice(i, i + CHUNK), writeOpts);
    }
    return ops.length;
  }

  const rows = await loadCollection(name);
  const byId = new Map(rows.map((r, i) => [normalizeEntityId(r._id) || String(r._id), i]));

  for (const doc of docs) {
    if (!doc?._id) continue;
    const incoming = normalizeDocumentEntityIds(clone(doc));
    delete incoming.__clearKeys;
    const key = normalizeEntityId(incoming._id) || String(incoming._id);
    const existing = byId.has(key) ? rows[byId.get(key)] : {};
    const plain = replace
      ? { ...(incoming || {}), _id: key }
      : mergeDocumentFields(existing || {}, incoming, mergeOpts);
    plain._id = key;
    if (byId.has(key)) rows[byId.get(key)] = plain;
    else {
      byId.set(key, rows.length);
      rows.push(plain);
    }
  }

  await saveCollection(name, rows);
  return docs.length;
}

export async function saveCollection(name, rows, { allowDestructiveSync = false } = {}) {
  const live = Array.isArray(rows) ? rows : [];

  if (mode === 'mongo') {
    if (isCacheableCollection(name)) {
      cache.set(name, live);
      cacheLoadedAt.set(name, Date.now());
    } else {
      cache.delete(name);
      cacheLoadedAt.delete(name);
    }
    if (!mongoDb) throw new Error('MongoDB persistence is not configured');
    const col = mongoDb.collection(collectionKey(name));
    if (!allowDestructiveSync) {
      // Upsert only — never deleteMany from a potentially stale in-memory snapshot.
      // Intentional full clears must pass { allowDestructiveSync: true }.
      const CHUNK = 500;
      for (let i = 0; i < live.length; i += CHUNK) {
        const slice = live.slice(i, i + CHUNK).filter((doc) => doc?._id);
        if (!slice.length) continue;
        await col.bulkWrite(
          slice.map((doc) => ({
            replaceOne: {
              filter: { _id: doc._id },
              replacement: doc,
              upsert: true,
            },
          })),
          { ordered: false }
        );
      }
      return;
    }
    const ids = live.map((doc) => doc._id);
    if (ids.length) {
      await col.deleteMany({ _id: { $nin: ids } });
      const CHUNK = 500;
      for (let i = 0; i < live.length; i += CHUNK) {
        const slice = live.slice(i, i + CHUNK);
        await col.bulkWrite(
          slice.map((doc) => ({
            replaceOne: {
              filter: { _id: doc._id },
              replacement: doc,
              upsert: true,
            },
          })),
          { ordered: false }
        );
      }
    } else {
      await col.deleteMany({});
    }
    return;
  }

  return withWriteLock(name, async () => {
    cache.set(name, live);
    const compact = shouldCompactJson(name, live);
    const json = compact ? JSON.stringify(live) : JSON.stringify(live, null, 2);
    const target = filePath(name);
    const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, json);
    try {
      // Prefer atomic replace; on Windows an existing target can EPERM under antivirus/locks.
      fs.renameSync(tmp, target);
    } catch (err) {
      try {
        fs.copyFileSync(tmp, target);
        fs.unlinkSync(tmp);
      } catch (fallbackErr) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* ignore */
        }
        throw fallbackErr || err;
      }
    }
    fileMtime.set(name, currentFileMtime(name));
  });
}

/**
 * Drop in-memory collection caches. When `keep` is set, those logical names stay cached.
 * Required after raw Mongo deleteMany — otherwise the API keeps serving stale rows and
 * may write them back on the next save/seed.
 */
export function clearPersistenceCache({ keep = [] } = {}) {
  const retain = new Set(keep);
  if (!retain.size) {
    cache.clear();
    fileMtime.clear();
    cacheLoadedAt.clear();
  } else {
    for (const name of [...cache.keys()]) {
      if (!retain.has(name)) {
        cache.delete(name);
        fileMtime.delete(name);
        cacheLoadedAt.delete(name);
      }
    }
  }
  // idIndexByCollection holds refs into cached row arrays — must drop or relief is a no-op.
  import('./filedb.js')
    .then((m) => {
      if (typeof m.invalidateIdIndex === 'function') m.invalidateIdIndex();
    })
    .catch(() => {});
}

/** Hard-delete a single document by _id (mongo + file) without wiping sibling docs. */
export async function deleteDocument(name, id) {
  if (!id) return false;

  if (mode === 'mongo') {
    if (!mongoDb) throw new Error('MongoDB persistence is not configured');
    const col = mongoDb.collection(collectionKey(name));
    const result = await col.deleteOne({ _id: id });
    let deleted = (result?.deletedCount || 0) > 0;
    if (!deleted && isHexObjectId(id)) {
      const alt = await col.deleteOne({ _id: String(id) });
      deleted = (alt?.deletedCount || 0) > 0;
    }
    if (cache.has(name)) {
      const rows = cache.get(name);
      const idx = rows.findIndex((r) => String(r._id) === String(id));
      if (idx >= 0) rows.splice(idx, 1);
    }
    return deleted;
  }

  const rows = await loadCollection(name);
  const idx = rows.findIndex((r) => String(r._id) === String(id));
  if (idx < 0) return false;
  rows.splice(idx, 1);
  await saveCollection(name, rows);
  return true;
}

export async function resetAllCollections() {
  cache.clear();
  fileMtime.clear();
  if (mode === 'mongo') {
    if (!mongoDb) return;
    const collections = await mongoDb.listCollections().toArray();
    await Promise.all(
      collections
        .filter(({ name }) => name.startsWith('tylo_'))
        .map(({ name }) => mongoDb.collection(name).drop().catch(() => {}))
    );
    return;
  }
  for (const file of fs.readdirSync(dataDir)) {
    if (file.endsWith('.json')) fs.unlinkSync(path.join(dataDir, file));
  }
}

function readFileCollection(name) {
  const p = filePath(name);
  if (!fs.existsSync(p)) return [];
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return [];
  }
}
