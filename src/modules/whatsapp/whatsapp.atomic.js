/**
 * Atomic primitives for WhatsApp hot paths (audit §3, ADR-003/004/005).
 *
 * The shared persistence facade is read-modify-write and merges blank values, so it cannot
 * express "insert only if absent" or "update only if still in state X". These helpers do:
 * - mongo: native insertOne (unique _id / unique indexes) and findOneAndUpdate.
 * - file (local dev, single process): a per-collection in-process mutex around
 *   load → mutate → save, which is atomic for one Node process.
 *
 * Updates are explicit { set, unset, inc } — they never merge, so clearing a field works.
 */
import {
  getMongoDb,
  getPersistenceMode,
  loadCollection,
  mongoCollectionName,
  saveCollection,
} from '../../store/persistence.js';
import { matchDocument, invalidateIdIndex } from '../../store/filedb.js';

const fileLocks = new Map();

function withFileLock(name, fn) {
  const prev = fileLocks.get(name) || Promise.resolve();
  const run = prev.then(fn, fn);
  fileLocks.set(
    name,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

function clone(value) {
  return value == null ? value : structuredClone(value);
}

function col(name) {
  const db = getMongoDb();
  if (!db) throw new Error('MongoDB persistence is not configured');
  return db.collection(mongoCollectionName(name));
}

function isMongo() {
  return getPersistenceMode() === 'mongo';
}

export function isDuplicateKeyError(err) {
  return Number(err?.code) === 11000 || /E11000/.test(String(err?.message || ''));
}

function setPath(obj, key, value) {
  const parts = key.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function getPath(obj, key) {
  return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function unsetPath(obj, key) {
  const parts = key.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') return;
    cur = cur[parts[i]];
  }
  delete cur[parts[parts.length - 1]];
}

function toMongoUpdate({ set = {}, unset = [], inc = {}, push = {} } = {}) {
  const update = {};
  const $set = { ...set, updatedAt: set.updatedAt || new Date().toISOString() };
  update.$set = $set;
  if (unset.length) update.$unset = Object.fromEntries(unset.map((k) => [k, '']));
  if (Object.keys(inc).length) update.$inc = inc;
  if (Object.keys(push).length) {
    update.$push = Object.fromEntries(
      Object.entries(push).map(([k, v]) => [k, Array.isArray(v) ? { $each: v } : v]),
    );
  }
  return update;
}

function applyFileUpdate(doc, { set = {}, unset = [], inc = {}, push = {} } = {}) {
  for (const [k, v] of Object.entries(set)) setPath(doc, k, clone(v));
  for (const k of unset) unsetPath(doc, k);
  for (const [k, v] of Object.entries(inc)) setPath(doc, k, Number(getPath(doc, k) || 0) + Number(v));
  for (const [k, v] of Object.entries(push)) {
    const cur = Array.isArray(getPath(doc, k)) ? getPath(doc, k) : [];
    setPath(doc, k, cur.concat(Array.isArray(v) ? clone(v) : [clone(v)]));
  }
  doc.updatedAt = set.updatedAt || new Date().toISOString();
  return doc;
}

function sortRows(rows, sort) {
  if (!sort) return rows;
  const fields = Object.entries(sort);
  return rows.slice().sort((a, b) => {
    for (const [key, dir] of fields) {
      const av = getPath(a, key);
      const bv = getPath(b, key);
      if (av === bv) continue;
      if (av == null) return -1 * dir;
      if (bv == null) return 1 * dir;
      return (av < bv ? -1 : 1) * dir;
    }
    return 0;
  });
}

/**
 * Insert `doc` unless a document with the same _id (or violating a unique index) exists.
 * @returns {Promise<{ inserted: boolean, doc: object }>}
 */
export async function insertIfAbsent(name, doc, { uniqueBy = [] } = {}) {
  if (!doc?._id) throw new Error('insertIfAbsent requires _id');
  const now = new Date().toISOString();
  const row = { createdAt: now, updatedAt: now, ...clone(doc) };

  if (isMongo()) {
    try {
      await col(name).insertOne(row);
      return { inserted: true, doc: row };
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      const or = [{ _id: row._id }, ...uniqueBy.filter((k) => row[k] != null).map((k) => ({ [k]: row[k] }))];
      const existing = await col(name).findOne(or.length > 1 ? { $or: or } : or[0]);
      return { inserted: false, doc: existing };
    }
  }

  return withFileLock(name, async () => {
    const rows = await loadCollection(name);
    const existing = rows.find(
      (r) => String(r._id) === String(row._id)
        || uniqueBy.some((k) => row[k] != null && r[k] === row[k]),
    );
    if (existing) return { inserted: false, doc: clone(existing) };
    rows.push(row);
    await saveCollection(name, rows);
    invalidateIdIndex(name);
    return { inserted: true, doc: clone(row) };
  });
}

/**
 * Compare-and-set: update the first document matching `filter` (optionally by `sort`).
 * Returns the updated document, or null when nothing matched (e.g. state already moved).
 */
export async function transition(name, filter, update, { sort = null } = {}) {
  if (isMongo()) {
    const result = await col(name).findOneAndUpdate(filter, toMongoUpdate(update), {
      returnDocument: 'after',
      ...(sort ? { sort } : {}),
    });
    // Driver v4 returns { value }, v5+/v6 returns the document.
    const doc = result && Object.prototype.hasOwnProperty.call(result, 'value') && result.ok !== undefined
      ? result.value
      : result;
    return doc || null;
  }

  return withFileLock(name, async () => {
    const rows = await loadCollection(name);
    const candidates = sortRows(rows.filter((r) => matchDocument(r, filter)), sort);
    const target = candidates[0];
    if (!target) return null;
    applyFileUpdate(target, update);
    await saveCollection(name, rows);
    invalidateIdIndex(name);
    return clone(target);
  });
}

export function updateById(name, id, update, extraFilter = {}) {
  return transition(name, { ...extraFilter, _id: String(id) }, update);
}

/** Update every document matching `filter`. Returns the modified count. */
export async function updateWhere(name, filter, update) {
  if (isMongo()) {
    const res = await col(name).updateMany(filter, toMongoUpdate(update));
    return res?.modifiedCount || 0;
  }
  return withFileLock(name, async () => {
    const rows = await loadCollection(name);
    let n = 0;
    for (const r of rows) {
      if (matchDocument(r, filter)) {
        applyFileUpdate(r, update);
        n += 1;
      }
    }
    if (n) {
      await saveCollection(name, rows);
      invalidateIdIndex(name);
    }
    return n;
  });
}

export async function findById(name, id) {
  if (id == null || id === '') return null;
  if (isMongo()) return col(name).findOne({ _id: String(id) });
  const rows = await loadCollection(name);
  return clone(rows.find((r) => String(r._id) === String(id)) || null);
}

export async function findOneWhere(name, filter, { sort = null } = {}) {
  if (isMongo()) return col(name).findOne(filter, sort ? { sort } : {});
  const rows = await loadCollection(name);
  return clone(sortRows(rows.filter((r) => matchDocument(r, filter)), sort)[0] || null);
}

/**
 * Paged read. File mode sorts in memory (dev only); mongo pushes down with indexes.
 * @returns {Promise<{ data: object[], total: number }>}
 */
export async function findMany(name, filter = {}, { sort = null, skip = 0, limit = 50, withTotal = true } = {}) {
  if (isMongo()) {
    const c = col(name);
    let cursor = c.find(filter);
    if (sort) cursor = cursor.sort(sort);
    if (skip) cursor = cursor.skip(skip);
    if (limit != null) cursor = cursor.limit(limit);
    const [data, total] = await Promise.all([
      cursor.toArray(),
      withTotal ? c.countDocuments(filter) : Promise.resolve(null),
    ]);
    return { data, total };
  }
  const rows = sortRows((await loadCollection(name)).filter((r) => matchDocument(r, filter)), sort);
  const total = rows.length;
  const page = rows.slice(skip, limit == null ? undefined : skip + limit).map(clone);
  return { data: page, total: withTotal ? total : null };
}

/** Every different value of one field among the matching documents, blanks left out. */
export async function distinctValues(name, field, filter = {}) {
  const values = isMongo()
    ? await col(name).distinct(field, filter)
    : (await loadCollection(name)).filter((r) => matchDocument(r, filter)).map((r) => r[field]);
  return [...new Set(values)].filter(Boolean);
}

export async function countWhere(name, filter = {}) {
  if (isMongo()) return col(name).countDocuments(filter);
  return (await loadCollection(name)).filter((r) => matchDocument(r, filter)).length;
}
