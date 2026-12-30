import { randomBytes } from 'crypto';
import {
  loadCollection,
  saveCollection,
  upsertDocument,
  bulkUpsertDocuments,
  deleteDocument,
  getPersistenceMode,
  getMongoDb,
  mongoCollectionName,
  resetAllCollections,
  registerCollection,
  getRegisteredCollections,
  mergeDocumentFields,
  isBlankValue,
  queryCollection,
  aggregateCollection,
} from './persistence.js';
import { entityIdMapKey, idsEqual } from '../utils/entityIds.js';

/** Keys that $set blanks / $unset — must pass clearKeys so upsert merge does not resurrect them. */
function clearKeysFromUpdate(update = {}) {
  const keys = [];
  if (update.$set && typeof update.$set === 'object') {
    for (const [k, v] of Object.entries(update.$set)) {
      if (isBlankValue(v)) keys.push(k);
    }
  }
  if (update.$unset && typeof update.$unset === 'object') {
    keys.push(...Object.keys(update.$unset));
  }
  return [...new Set(keys)];
}

/** Ensure $unset keys exist as null on the doc so merge clearKeys can apply. */
function materializeUnsetKeys(doc, update = {}) {
  if (!update.$unset || typeof update.$unset !== 'object') return doc;
  for (const k of Object.keys(update.$unset)) {
    setPath(doc, k, null);
  }
  return doc;
}

function oid() {
  return randomBytes(12).toString('hex');
}

function clone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

/**
 * Give a record fresh from MongoDB the same shape clone() would (dates and ids become text,
 * undefined is dropped), without copying it. Only for records nothing else holds.
 */
export function toPlain(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object') return clone(value);
  if (typeof value.toJSON === 'function') return toPlain(value.toJSON());
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      value[i] = value[i] === undefined ? null : toPlain(value[i]);
    }
    return value;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return clone(value);
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (child === undefined) delete value[key];
    else if (child !== null && typeof child !== 'string') value[key] = toPlain(child);
  }
  return value;
}

function get(obj, key) {
  return key.split('.').reduce((a, k) => (a == null ? a : a[k]), obj);
}

function resolveAggregateExpression(expression, document) {
  if (typeof expression === 'string') {
    return expression.startsWith('$') ? get(document, expression.slice(1)) : expression;
  }
  if (Array.isArray(expression)) {
    return expression.map((item) => resolveAggregateExpression(item, document));
  }
  if (!expression || typeof expression !== 'object') return expression;

  if (Object.hasOwn(expression, '$ifNull')) {
    const candidates = expression.$ifNull;
    for (const candidate of candidates) {
      const value = resolveAggregateExpression(candidate, document);
      if (value != null) return value;
    }
    return null;
  }
  if (Object.hasOwn(expression, '$in')) {
    const [needleExpr, haystackExpr] = expression.$in;
    const needle = resolveAggregateExpression(needleExpr, document);
    const haystack = resolveAggregateExpression(haystackExpr, document);
    return Array.isArray(haystack) && haystack.some((value) => value === needle);
  }
  if (Object.hasOwn(expression, '$cond')) {
    const condition = expression.$cond;
    const [ifExpr, thenExpr, elseExpr] = Array.isArray(condition)
      ? condition
      : [condition.if, condition.then, condition.else];
    return resolveAggregateExpression(
      resolveAggregateExpression(ifExpr, document) ? thenExpr : elseExpr,
      document,
    );
  }
  return Object.fromEntries(
    Object.entries(expression).map(([key, value]) => [
      key,
      resolveAggregateExpression(value, document),
    ]),
  );
}

/**
 * Collect leaf values for a dotted path, expanding arrays (Mongo-like:
 * { 'providerEmployees.name': /x/ } matches any element).
 */
function collectPathValues(obj, key) {
  const parts = String(key || '').split('.').filter(Boolean);
  if (!parts.length) return [];
  let nodes = [obj];
  for (const part of parts) {
    const next = [];
    for (const node of nodes) {
      if (node == null) continue;
      if (Array.isArray(node)) {
        for (const item of node) {
          if (item == null) continue;
          if (typeof item === 'object') next.push(item[part]);
        }
      } else if (typeof node === 'object') {
        next.push(node[part]);
      }
    }
    nodes = next;
  }
  return nodes;
}

function pathMatchesRegex(doc, key, regex) {
  const values = collectPathValues(doc, key);
  if (!values.length) return regex.test('');
  return values.some((v) => {
    if (Array.isArray(v)) return v.some((item) => regex.test(String(item ?? '')));
    return regex.test(String(v ?? ''));
  });
}

function match(doc, filter = {}) {
  if (!filter || !Object.keys(filter).length) return true;
  return Object.entries(filter).every(([key, val]) => {
    if (key === '$or') return Array.isArray(val) && val.some((f) => match(doc, f));
    if (key === '$and') return Array.isArray(val) && val.every((f) => match(doc, f));
    if (key === '$nor') return Array.isArray(val) && !val.some((f) => match(doc, f));
    if (key === '$not') return !match(doc, val);
    if (val && typeof val === 'object' && !(val instanceof Date) && !Array.isArray(val)) {
      if (val.$in) {
        const current = get(doc, key);
        const values = val.$in;
        return Array.isArray(current)
          ? current.some((item) => values.some((expected) => idsEqual(item, expected)))
          : values.some((expected) => idsEqual(current, expected));
      }
      if (val.$nin) {
        const current = get(doc, key);
        const values = val.$nin;
        return Array.isArray(current)
          ? current.every((item) => values.every((expected) => !idsEqual(item, expected)))
          : values.every((expected) => !idsEqual(current, expected));
      }
      if (Object.prototype.hasOwnProperty.call(val, '$ne')) {
        const current = get(doc, key);
        const expected = val.$ne;
        // Match Mongo semantics: null/undefined are unequal to any concrete value.
        if (expected == null) return current != null && current !== '';
        if (current == null) return expected != null;
        return !idsEqual(current, expected);
      }
      if (Object.prototype.hasOwnProperty.call(val, '$not')) {
        const notExpr = val.$not;
        // Mongo: { action: { $not: /USER\.(LOGIN|…)/i } } — used by Activity Log routine exclusion
        if (notExpr instanceof RegExp) {
          return !pathMatchesRegex(doc, key, notExpr);
        }
        if (notExpr && typeof notExpr === 'object' && !Array.isArray(notExpr)) {
          return !match(doc, { [key]: notExpr });
        }
        return !idsEqual(get(doc, key), notExpr);
      }
      if (val.$exists !== undefined) {
        const parts = key.split('.');
        let cur = doc;
        let exists = true;
        for (const part of parts) {
          if (cur == null || !Object.prototype.hasOwnProperty.call(cur, part)) {
            exists = false;
            break;
          }
          cur = cur[part];
        }
        return val.$exists ? exists : !exists;
      }
      if (val.$gte || val.$gt || val.$lte || val.$lt) {
        const cur = get(doc, key);
        const t = cur instanceof Date || !Number.isNaN(Date.parse(cur)) ? new Date(cur).getTime() : Number(cur);
        if (val.$gte && t < new Date(val.$gte).getTime()) return false;
        if (val.$gt && t <= new Date(val.$gt).getTime()) return false;
        if (val.$lte && t > new Date(val.$lte).getTime()) return false;
        if (val.$lt && t >= new Date(val.$lt).getTime()) return false;
        return true;
      }
      if (val instanceof RegExp) return pathMatchesRegex(doc, key, val);
      if (val.$regex) {
        const r = new RegExp(val.$regex, val.$options || 'i');
        return pathMatchesRegex(doc, key, r);
      }
    }
    if (val instanceof RegExp) return pathMatchesRegex(doc, key, val);
    const cur = get(doc, key);
    if (cur && typeof cur === 'object' && cur._id) return idsEqual(cur._id, val);
    return idsEqual(cur, val);
  });
}

function applyUpdate(doc, update) {
  const next = clone(doc);
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) setPath(next, k, v);
  } else if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) setPath(next, k, Number(get(next, k) || 0) + v);
  } else if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      const parts = k.split('.');
      let cur = next;
      for (let i = 0; i < parts.length - 1; i++) {
        if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') return;
        cur = cur[parts[i]];
      }
      delete cur[parts[parts.length - 1]];
    }
  } else {
    // Partial merge — blank/omitted fields must not wipe existing data.
    Object.assign(next, mergeDocumentFields(next, update), { _id: doc._id });
  }
  next.updatedAt = new Date().toISOString();
  return next;
}

function setPath(obj, key, value) {
  const parts = key.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

const SENSITIVE_POPULATE_FIELDS = new Set([
  'passwordHash',
  'refreshToken',
  'refreshTokens',
  'refreshTokenHash',
  'accessToken',
  'tokenHash',
  'secret',
  'secrets',
]);

function unsetPath(obj, key) {
  const parts = key.split('.');
  const leaf = parts.pop();
  const parent = parts.reduce((value, part) => value?.[part], obj);
  if (parent && leaf) delete parent[leaf];
}

function sanitizePopulated(value) {
  if (Array.isArray(value)) return value.map(sanitizePopulated);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_POPULATE_FIELDS.has(key) || /password|secret|^refresh/i.test(key)) continue;
    out[key] = sanitizePopulated(child);
  }
  return out;
}

function parseSelect(select) {
  const spec =
    typeof select === 'string'
      ? Object.fromEntries(
          select
            .split(/\s+/)
            .filter(Boolean)
            .map((field) => [field.replace(/^-/, ''), field.startsWith('-') ? 0 : 1]),
        )
      : select;
  const entries = Object.entries(spec || {});
  return {
    included: entries.filter(([, flag]) => Boolean(flag)).map(([field]) => field),
    excluded: entries.filter(([, flag]) => !flag).map(([field]) => field),
    keepId: spec?._id !== 0,
  };
}

/** Keep only the selected fields. Changes `source`, so pass a copy the caller owns. */
function pickSelected(source, { included, excluded, keepId }) {
  if (!included.length) {
    for (const field of excluded) unsetPath(source, field);
    return source;
  }
  const out = {};
  if (source._id != null && keepId) out._id = source._id;
  for (const field of included) {
    if (field === '_id') continue;
    const value = get(source, field);
    if (value !== undefined) setPath(out, field, value);
  }
  return out;
}

/** Query rows are already our own copies, so they are not copied again here. */
function selectRows(rows, select) {
  const spec = parseSelect(select);
  return rows.map((row) => pickSelected(row, spec));
}

function project(doc, select, { sanitize = false } = {}) {
  const source = sanitize ? sanitizePopulated(clone(doc)) : clone(doc);
  if (!select) return source;
  const out = pickSelected(source, parseSelect(select));
  return sanitize ? sanitizePopulated(out) : out;
}

class Query {
  constructor(model, filter = {}) {
    this.model = model;
    this.filter = filter;
    this._sort = null;
    this._skip = 0;
    this._limit = null;
    this._populate = [];
    this._select = null;
    this._maxTimeMS = 0;
  }

  sort(s) {
    this._sort = s;
    return this;
  }

  skip(n) {
    this._skip = n || 0;
    return this;
  }

  limit(n) {
    this._limit = n;
    return this;
  }

  populate(field, select) {
    this._populate.push({ field, select });
    return this;
  }

  select(fields) {
    this._select = fields;
    return this;
  }

  lean() {
    return this;
  }

  /** Mongo server-side time limit so a stuck read releases the pool. Ignored in file mode. */
  maxTime(ms) {
    const n = Number(ms);
    this._maxTimeMS = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    return this;
  }

  async then(resolve, reject) {
    try {
      resolve(await this.exec());
    } catch (e) {
      reject?.(e);
    }
  }

  async exec() {
    // Mongo pushdown for filter/limit — then populate. Avoids full-collection hydrate
    // on login (User.findOne().populate('roleIds')) and other populated finds.
    if (getPersistenceMode() === 'mongo') {
      const sort =
        typeof this._sort === 'object' && this._sort && !Array.isArray(this._sort)
          ? this._sort
          : this._sort;
      let projection = null;
      if (this._select) {
        projection = {};
        for (const f of String(this._select).split(/\s+/).filter(Boolean)) {
          if (f.startsWith('-')) projection[f.slice(1)] = 0;
          else projection[f] = 1;
        }
      }
      const { data } = await queryCollection(this.model.modelName, {
        count: false,
        filter: this.filter,
        sort,
        skip: this._skip,
        // Mongo semantics: find().limit(0) means "no limit" (queryCollection's
        // limit: 0 is count-only).
        limit: this._limit === 0 ? null : this._limit,
        projection: this._populate.length ? null : projection,
        maxTimeMS: this._maxTimeMS || undefined,
      });
      let rows = data.map(toPlain);
      for (const p of this._populate) {
        await this.model._populateMany(rows, p.field, p.select);
      }
      if (this._select) rows = selectRows(rows, this._select);
      return rows.map((r) => this.model._wrap(r, { alreadyCloned: true }));
    }

    // Match/sort on cache refs — clone only after skip/limit (avoids OOM on paginated finds).
    let rows = (await this.model._all()).filter((d) => match(d, this.filter));
    if (this._sort) {
      const fields = [];
      if (typeof this._sort === 'object' && !Array.isArray(this._sort)) {
        for (const [key, dirVal] of Object.entries(this._sort)) {
          fields.push({ key, dir: Number(dirVal) < 0 ? -1 : 1 });
        }
      } else {
        for (const f of String(this._sort).split(/\s+/).filter(Boolean)) {
          fields.push({
            key: f.replace(/^-/, ''),
            dir: f.startsWith('-') ? -1 : 1,
          });
        }
      }
      rows = rows.slice();
      rows.sort((a, b) => {
        for (const { key, dir } of fields) {
          const av = get(a, key);
          const bv = get(b, key);
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
        }
        return 0;
      });
    }
    if (this._skip) rows = rows.slice(this._skip);
    if (this._limit != null) rows = rows.slice(0, this._limit);
    rows = rows.map(clone);
    for (const p of this._populate) {
      await this.model._populateMany(rows, p.field, p.select);
    }
    if (this._select) rows = selectRows(rows, this._select);
    return rows.map((r) => this.model._wrap(r, { alreadyCloned: true }));
  }
}

/** Build _id → doc Map for a collection (rebuilt when the live array reference changes). */
const idIndexByCollection = new Map();

async function idIndexFor(name) {
  const rows = await loadCollection(name);
  let entry = idIndexByCollection.get(name);
  if (!entry || entry.rows !== rows || entry.size !== rows.length) {
    const map = new Map();
    for (const row of rows) {
      const key = entityIdMapKey(row._id);
      if (key) map.set(key, row);
      // Keep raw key too so exact lookups still work during transition.
      const raw = String(row._id ?? '');
      if (raw && raw !== key) map.set(raw, row);
    }
    entry = { rows, map, size: rows.length };
    idIndexByCollection.set(name, entry);
  }
  return entry.map;
}

/**
 * Load only the requested ids — never full-hydrate contacts/users/assets for populate.
 * Full idIndexFor() was retaining entire collections in the process cache (Render heap growth).
 */
async function loadDocsByIds(name, ids = []) {
  const unique = [
    ...new Set(
      (ids || [])
        .map((id) => String(id?._id || id || '').trim())
        .filter(Boolean),
    ),
  ];
  if (!unique.length) return new Map();

  if (getPersistenceMode() === 'mongo') {
    const { data } = await queryCollection(name, {
      count: false,
      filter: { _id: { $in: unique } },
      limit: unique.length,
    });
    const map = new Map();
    for (const row of data) {
      const raw = String(row._id ?? '');
      if (raw) map.set(raw, row);
      const key = entityIdMapKey(row._id);
      if (key && key !== raw) map.set(key, row);
    }
    // Retry missing ids as strings vs normalized forms already covered by $in unique list.
    return map;
  }

  const byId = await idIndexFor(name);
  const map = new Map();
  for (const id of unique) {
    const found = byId.get(entityIdMapKey(id)) || byId.get(id);
    if (found) map.set(id, found);
  }
  return map;
}

/** A worker inside a Service Provider's record is saved as `spe:<providerId>:<workerId>` (see contactWorkers.js). */
async function fillProviderWorkers(rows, field, select) {
  const refs = rows
    .map((row) => ({ row, id: row[field] }))
    .filter(({ id }) => typeof id === 'string' && id.startsWith('spe:'))
    .map(({ row, id }) => {
      const [, providerId, ...rest] = id.split(':');
      return { row, id, providerId, workerId: rest.join(':') };
    });
  if (!refs.length) return;
  const providers = await loadDocsByIds('contacts', refs.map((ref) => ref.providerId));
  for (const { row, id, providerId, workerId } of refs) {
    const provider = providers.get(providerId);
    const worker = (provider?.providerEmployees || []).find((emp) =>
      (String(emp?.id || '').trim() || `${String(emp?.name || '').trim()}:${String(emp?.mobile || emp?.contact || '').trim()}`) === workerId);
    if (!worker) continue;
    const mobile = worker.mobile || worker.contact || '';
    row[field] = project({
      _id: id,
      name: worker.name || '',
      contact: mobile,
      mobile,
      profession: worker.profession || '',
      contactCategory: 'Healthcare Worker',
      city: worker.city || provider.city || '',
      state: (worker.city ? worker.state : provider.state) || '',
    }, select, { sanitize: true });
  }
}

export function invalidateIdIndex(name) {
  if (name) idIndexByCollection.delete(name);
  else idIndexByCollection.clear();
}

/**
 * Scan a collection without cloning and without retaining a process-wide full cache in Mongo mode.
 * @returns {Promise<number>} number of matching docs visited
 */
export async function scanCollection(name, { filter = {}, forEach, projection = null } = {}) {
  if (getPersistenceMode() === 'mongo') {
    const db = getMongoDb();
    if (!db) throw new Error('MongoDB persistence is not configured');
    const cursor = db.collection(mongoCollectionName(name)).find(filter || {});
    if (projection && typeof projection === 'object') cursor.project(projection);
    cursor.batchSize(250);
    let n = 0;
    for await (const doc of cursor) {
      n += 1;
      if (forEach) forEach(doc);
    }
    return n;
  }

  const all = await loadCollection(name);
  let n = 0;
  for (const d of all) {
    if (!match(d, filter)) continue;
    n += 1;
    if (forEach) forEach(d);
  }
  return n;
}

export { match as matchDocument };
export { loadCollection };

/**
 * Activity Log hook: { tracks(name), record(name, op, before, after) }. Set once at start-up by
 * the audit module, so this file never imports it (that would be a circle).
 */
let recordChangeHook = null;
export function setRecordChangeHook(hook) {
  recordChangeHook = hook;
}
function hookTracks(name) {
  try {
    return Boolean(recordChangeHook?.tracks(name));
  } catch {
    return false;
  }
}
function notifyChange(name, op, before, after) {
  if (!recordChangeHook) return;
  try {
    recordChangeHook.record(name, op, before, after);
  } catch (err) {
    console.error('[activity] record change hook failed', err?.message);
  }
}

export function defineCollection(name, defaults = {}) {
  registerCollection(name);
  const model = {
    modelName: name,
    async _all() {
      return loadCollection(name);
    },
    async _write(rows, { allowDestructiveSync = false } = {}) {
      await saveCollection(name, rows, { allowDestructiveSync });
    },
    _wrap(doc, { alreadyCloned = false } = {}) {
      const o = alreadyCloned ? doc : clone(doc);
      o.toObject = () => {
        const plain = { ...o };
        delete plain.toObject;
        delete plain.save;
        delete plain.populate;
        return clone(plain);
      };
      o.save = async (opts = {}) => {
        const plain = { ...o };
        delete plain.toObject;
        delete plain.save;
        delete plain.populate;
        plain.updatedAt = new Date().toISOString();
        const clearKeys = [
          ...((opts && opts.clearKeys) || []),
          ...(Array.isArray(plain.__clearKeys) ? plain.__clearKeys : []),
        ];
        const tracked = hookTracks(name);
        const previous = tracked && plain._id != null
          ? (await loadDocsByIds(name, [plain._id])).get(String(plain._id)) || null
          : null;
        const before = previous ? clone(previous) : null;
        // Single-doc upsert in mongo mode — avoids rewriting entire collections (OOM risk).
        const saved = await upsertDocument(name, plain, { clearKeys });
        if (tracked) notifyChange(name, before ? 'update' : 'create', before, saved);
        invalidateIdIndex(name);
        Object.assign(o, saved);
        delete o.__clearKeys;
        return o;
      };
      o.populate = async (field, select) => {
        await model._populateMany([o], field, select);
        return o;
      };
      return o;
    },
    async _populateMany(rows, field, select) {
      if (!rows?.length) return;
      if (field === 'roleIds') {
        const allIds = [];
        for (const row of rows) {
          if (!Array.isArray(row.roleIds)) continue;
          for (const id of row.roleIds) allIds.push(id?._id || id);
        }
        const byId = await loadDocsByIds('roles', allIds);
        for (const row of rows) {
          if (!Array.isArray(row.roleIds)) continue;
          row.roleIds = row.roleIds.map((id) => {
            const key = entityIdMapKey(id?._id || id) || String(id?._id || id);
            const found = byId.get(key) || byId.get(String(id?._id || id));
            return found ? project(found, select, { sanitize: true }) : id;
          });
        }
        return;
      }
      if (field === 'assets' || field === 'assets.assetId') {
        const allIds = [];
        for (const row of rows) {
          if (!Array.isArray(row.assets)) continue;
          for (const a of row.assets) allIds.push(a.assetId?._id || a.assetId);
        }
        const byId = await loadDocsByIds('assets', allIds);
        for (const row of rows) {
          if (!Array.isArray(row.assets)) continue;
          row.assets = row.assets.map((a) => ({
            ...a,
            assetId: (() => {
              const key = String(a.assetId?._id || a.assetId);
              const found = byId.get(key);
              return found ? project(found, select, { sanitize: true }) : a.assetId;
            })(),
          }));
        }
        return;
      }
      if (field === 'to.contactId') {
        const holders = rows.filter((row) => row.to?.contactId).map((row) => ({ row, contactId: row.to.contactId }));
        await model._populateMany(holders, 'contactId', select);
        for (const { row, contactId } of holders) row.to = { ...row.to, contactId };
        return;
      }
      if (field === 'to.hcwId') {
        const allIds = rows.map((row) => row.to?.hcwId?._id || row.to?.hcwId).filter(Boolean);
        const byId = await loadDocsByIds('hcws', allIds);
        for (const row of rows) {
          if (!row.to) continue;
          const key = String(row.to.hcwId?._id || row.to.hcwId);
          const found = byId.get(key);
          if (found) row.to = { ...row.to, hcwId: project(found, select, { sanitize: true }) };
        }
        return;
      }
      const map = {
        deviceMasterId: 'device_masters',
        hcwId: 'hcws',
        contactId: 'contacts',
        fromContactId: 'contacts',
        toContactId: 'contacts',
        preferredVendorContactId: 'contacts',
        traineeContactId: 'contacts',
        activeAgreementId: 'agreements',
        assetId: 'assets',
        requestorId: 'users',
        approverId: 'users',
        createdById: 'users',
        createdBy: 'users',
        updatedBy: 'users',
        actorId: 'users',
        requestId: 'asset_requests',
        campaignId: 'verification_campaigns',
        userId: 'users',
        reportedByUserId: 'users',
        receivedByUserId: 'users',
        reportingManagerId: 'users',
      };
      const col = map[field];
      if (!col) return;
      const allIds = rows.map((row) => row[field]?._id || row[field]).filter((id) => id != null);
      const byId = await loadDocsByIds(col, allIds);
      for (const row of rows) {
        const val = row[field];
        if (val == null) continue;
        const found = byId.get(String(val?._id || val));
        if (found) row[field] = project(found, select, { sanitize: true });
      }
      if (col === 'contacts') await fillProviderWorkers(rows, field, select);
    },
    async _populateOne(row, field, select) {
      await model._populateMany([row], field, select);
    },
    find(filter = {}) {
      return new Query(model, filter);
    },
    findOne(filter = {}) {
      const q = new Query(model, filter);
      q.limit(1);
      const orig = q.exec.bind(q);
      q.exec = async () => {
        const rows = await orig();
        return rows[0] || null;
      };
      return q;
    },
    findById(id) {
      return model.findOne({ _id: String(id) });
    },
    async findOneAndUpdate(filter, update, opts = {}) {
      const clearKeys = clearKeysFromUpdate(update);
      if (getPersistenceMode() === 'mongo') {
        const { data } = await queryCollection(name, { count: false, filter, limit: 1 });
        if (!data[0]) {
          if (opts.upsert) {
            return model.create({ ...filter, ...(update.$set || update) });
          }
          return null;
        }
        const next = materializeUnsetKeys(applyUpdate(clone(data[0]), update), update);
        const saved = await upsertDocument(name, next, { clearKeys });
        invalidateIdIndex(name);
        if (hookTracks(name)) notifyChange(name, 'update', data[0], saved);
        return model._wrap(saved);
      }
      const rows = await model._all();
      const idx = rows.findIndex((d) => match(d, filter));
      if (idx < 0) {
        if (opts.upsert) {
          const created = await model.create({ ...filter, ...(update.$set || update) });
          return created;
        }
        return null;
      }
      const beforeRow = hookTracks(name) ? clone(rows[idx]) : null;
      rows[idx] = materializeUnsetKeys(applyUpdate(rows[idx], update), update);
      const saved = await upsertDocument(name, rows[idx], { clearKeys });
      rows[idx] = saved;
      invalidateIdIndex(name);
      if (beforeRow) notifyChange(name, 'update', beforeRow, saved);
      return model._wrap(saved);
    },
    async findByIdAndUpdate(id, update, opts = {}) {
      return model.findOneAndUpdate({ _id: String(id) }, update, opts);
    },
    async create(doc) {
      const now = new Date().toISOString();
      const base = typeof defaults === 'function' ? defaults() : clone(defaults);
      const row = {
        ...base,
        ...clone(doc),
        _id: doc._id || oid(),
        createdAt: doc.createdAt || now,
        updatedAt: now,
      };
      await upsertDocument(name, row);
      invalidateIdIndex(name);
      if (hookTracks(name)) notifyChange(name, 'create', null, row);
      return model._wrap(row);
    },
    async insertMany(docs) {
      if (!docs?.length) return [];
      const now = new Date().toISOString();
      const base = typeof defaults === 'function' ? defaults() : clone(defaults);
      const rows = docs.map((doc) => ({
        ...base,
        ...clone(doc),
        _id: doc._id || oid(),
        createdAt: doc.createdAt || now,
        updatedAt: now,
      }));
      await bulkUpsertDocuments(name, rows);
      invalidateIdIndex(name);
      if (hookTracks(name)) rows.forEach((row) => notifyChange(name, 'create', null, row));
      return rows.map((row) => model._wrap(row));
    },
    async countDocuments(filter = {}) {
      if (getPersistenceMode() === 'mongo') {
        const { total } = await queryCollection(name, { filter, limit: 0 });
        return total;
      }
      return scanCollection(name, { filter });
    },
    async updateOne(filter, update) {
      const clearKeys = clearKeysFromUpdate(update);
      if (getPersistenceMode() === 'mongo') {
        const { data } = await queryCollection(name, { count: false, filter, limit: 1 });
        if (!data[0]) return { matchedCount: 0, modifiedCount: 0 };
        const next = materializeUnsetKeys(applyUpdate(clone(data[0]), update), update);
        await upsertDocument(name, next, { clearKeys });
        invalidateIdIndex(name);
        if (hookTracks(name)) notifyChange(name, 'update', data[0], next);
        return { matchedCount: 1, modifiedCount: 1 };
      }
      const rows = await model._all();
      const idx = rows.findIndex((d) => match(d, filter));
      if (idx < 0) return { matchedCount: 0, modifiedCount: 0 };
      const beforeRow = hookTracks(name) ? clone(rows[idx]) : null;
      rows[idx] = materializeUnsetKeys(applyUpdate(rows[idx], update), update);
      rows[idx] = await upsertDocument(name, rows[idx], { clearKeys });
      invalidateIdIndex(name);
      if (beforeRow) notifyChange(name, 'update', beforeRow, rows[idx]);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async updateMany(filter, update) {
      const clearKeys = clearKeysFromUpdate(update);
      if (getPersistenceMode() === 'mongo') {
        const { data } = await queryCollection(name, { count: false, filter });
        if (!data.length) return { matchedCount: 0, modifiedCount: 0 };
        const changed = data.map((row) => materializeUnsetKeys(applyUpdate(clone(row), update), update));
        await bulkUpsertDocuments(name, changed, { clearKeys });
        invalidateIdIndex(name);
        if (hookTracks(name)) changed.forEach((row, i) => notifyChange(name, 'update', data[i], row));
        return { matchedCount: changed.length, modifiedCount: changed.length };
      }
      const rows = await model._all();
      const changed = [];
      const befores = [];
      const tracked = hookTracks(name);
      for (let i = 0; i < rows.length; i++) {
        if (match(rows[i], filter)) {
          if (tracked) befores.push(clone(rows[i]));
          rows[i] = materializeUnsetKeys(applyUpdate(rows[i], update), update);
          changed.push(rows[i]);
        }
      }
      if (changed.length) {
        await bulkUpsertDocuments(name, changed, { clearKeys });
        invalidateIdIndex(name);
        if (tracked) changed.forEach((row, i) => notifyChange(name, 'update', befores[i], row));
      }
      return { matchedCount: changed.length, modifiedCount: changed.length };
    },
    async deleteOne(filter = {}) {
      if (getPersistenceMode() === 'mongo') {
        const { data } = await queryCollection(name, { count: false, filter, limit: 1 });
        if (!data[0]) return { deletedCount: 0 };
        await deleteDocument(name, data[0]._id);
        invalidateIdIndex(name);
        if (hookTracks(name)) notifyChange(name, 'delete', data[0], null);
        return { deletedCount: 1, deletedId: data[0]._id };
      }
      const rows = await model._all();
      const idx = rows.findIndex((d) => match(d, filter));
      if (idx < 0) return { deletedCount: 0 };
      const removed = rows[idx];
      await deleteDocument(name, removed._id);
      invalidateIdIndex(name);
      if (hookTracks(name)) notifyChange(name, 'delete', clone(removed), null);
      return { deletedCount: 1, deletedId: removed._id };
    },
    async deleteMany() {
      await model._write([], { allowDestructiveSync: true });
      invalidateIdIndex(name);
    },
    async aggregate(pipeline = []) {
      // Mongo: push down to native aggregate — never loadCollection (dashboard OOM root cause).
      if (getPersistenceMode() === 'mongo') {
        const rows = await aggregateCollection(name, pipeline);
        return Array.isArray(rows) ? rows : [];
      }
      // File fallback: aggregate over refs until $group; only clone grouped result docs.
      let rows = await model._all();
      for (const stage of pipeline) {
        if (stage.$match) rows = rows.filter((d) => match(d, stage.$match));
        if (stage.$group) {
          const map = new Map();
          const idExpr = stage.$group._id;
          const accumulators = Object.entries(stage.$group)
            .filter(([field]) => field !== '_id')
            .map(([field, accumulator]) => {
              if (!accumulator || typeof accumulator !== 'object' || !Object.hasOwn(accumulator, '$sum')) {
                throw new Error(`File aggregation does not support the $group accumulator for "${field}"`);
              }
              return [field, accumulator.$sum];
            });
          for (const r of rows) {
            const keyVal = resolveAggregateExpression(idExpr, r);
            const k = JSON.stringify(keyVal);
            if (!map.has(k)) {
              map.set(k, {
                _id: keyVal,
                ...Object.fromEntries(accumulators.map(([field]) => [field, 0])),
              });
            }
            const grouped = map.get(k);
            for (const [field, expression] of accumulators) {
              const value = resolveAggregateExpression(expression, r);
              if (typeof value === 'number' && Number.isFinite(value)) grouped[field] += value;
            }
          }
          rows = [...map.values()];
        }
      }
      return rows.map(clone);
    },
  };
  return model;
}

export async function resetAllData() {
  await resetAllCollections();
}

export { getRegisteredCollections };
