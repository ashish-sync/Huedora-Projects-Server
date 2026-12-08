/**
 * Reconnect stale In/Out selfie URLs to existing camp-ops GPS selfie masters.
 * Common after signed JWTs were persisted, jpg→webp optimize, or rename drift.
 */
import fs from 'fs';
import path from 'path';
import { uploadDir } from '../../config/paths.js';
import { publicUploadPath, toUploadObjectKey } from '../../storage/uploadKeys.js';
import { siblingWebpObjectKey, uploadExists } from '../../storage/serveUpload.js';

/** Durable key from /uploads path or signed JWT (case-insensitive /files/signed). */
function durableUploadRelativePath(urlOrPath = '') {
  const raw = String(urlOrPath || '').trim();
  if (!raw) return '';
  const direct = toUploadObjectKey(raw);
  if (direct) return direct;
  if (!/\/files\/signed/i.test(raw)) return '';
  try {
    let token = '';
    if (/^https?:\/\//i.test(raw) || raw.startsWith('/')) {
      const u = new URL(raw, 'http://local.invalid');
      token = u.searchParams.get('token') || '';
    }
    if (!token && /token=/i.test(raw)) {
      token = decodeURIComponent(String(raw.split(/token=/i)[1] || '').split('&')[0] || '');
    }
    if (!token) return '';
    const payload = JSON.parse(
      Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8'),
    );
    if (payload?.kind !== 'file' || !payload?.path) return '';
    return toUploadObjectKey(String(payload.path));
  } catch {
    return '';
  }
}

const CAMP_ID_RE = /^(\d{2}-\d{2}-\d+)/;
const GS_BASENAME_RE = /GS(?:-\d+)?\.(jpe?g|png|webp|gif)$/i;
const GO_BASENAME_RE = /GO(?:-\d+)?\.(jpe?g|png|webp|gif)$/i;

export function campIdFromCampOpsObjectKey(objectKey = '') {
  const key = String(objectKey || '').replace(/\\/g, '/');
  const m = key.match(/^camp-ops\/(\d{2}-\d{2}-\d+)__/i);
  return m ? m[1] : '';
}

export function isCampOpsGpsSelfieObjectKey(objectKey = '') {
  const base = path.posix.basename(String(objectKey || '').replace(/\\/g, '/'));
  return GS_BASENAME_RE.test(base);
}

export function isCampOpsGpsOutSelfieObjectKey(objectKey = '') {
  const base = path.posix.basename(String(objectKey || '').replace(/\\/g, '/'));
  return GO_BASENAME_RE.test(base);
}

function normalizeCampId(campId = '') {
  const raw = String(campId || '').trim();
  const m = raw.match(CAMP_ID_RE);
  return m ? m[1] : '';
}

const CAMP_OPS_DIR_CACHE_MS = 20_000;
let campOpsDirCache = { at: 0, names: null };
let campOpsDirInflight = null;

/** Drop the shared camp-ops directory listing (tests write files between calls). */
export function resetCampOpsUploadDirCache() {
  campOpsDirCache = { at: 0, names: null };
  campOpsDirInflight = null;
}

/**
 * One shared directory read. Parallel selfie lookups must not each call readdirSync
 * — that blocks the event loop and stalls every other API request.
 */
async function listCampOpsUploadNames() {
  const now = Date.now();
  if (campOpsDirCache.names && now - campOpsDirCache.at < CAMP_OPS_DIR_CACHE_MS) {
    return campOpsDirCache.names;
  }
  if (campOpsDirInflight) return campOpsDirInflight;
  const dir = uploadDir('camp-ops');
  campOpsDirInflight = fs.promises.readdir(dir).then(
    (names) => {
      campOpsDirCache = { at: Date.now(), names: Array.isArray(names) ? names : [] };
      return campOpsDirCache.names;
    },
    () => {
      campOpsDirCache = { at: Date.now(), names: [] };
      return campOpsDirCache.names;
    },
  ).finally(() => {
    campOpsDirInflight = null;
  });
  return campOpsDirInflight;
}

function escapeRegExp(value = '') {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Prefix query for one camp's selfie masters.
 * Must stay keyed by objectKey — `{ isDeleted: false }` loads the entire registry.
 */
export function storedFileQueryForCampSelfies(campId = '') {
  const id = normalizeCampId(campId);
  if (!id) return null;
  return {
    isDeleted: false,
    objectKey: { $regex: `^camp-ops/${escapeRegExp(id)}__` },
  };
}

async function listLocalCampOpsKeys(campId = '', kind = 'gs') {
  const id = normalizeCampId(campId);
  if (!id) return [];
  const names = await listCampOpsUploadNames();
  const prefix = `${id}__`;
  const re = kind === 'go' ? GO_BASENAME_RE : GS_BASENAME_RE;
  const dir = uploadDir('camp-ops');
  const rows = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !re.test(name)) continue;
    const abs = path.join(dir, name);
    try {
      const st = await fs.promises.stat(abs);
      if (!st.isFile() || !st.size) continue;
      rows.push({ key: `camp-ops/${name}`, mtimeMs: st.mtimeMs });
    } catch {
      /* skip */
    }
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows.map((r) => r.key);
}

/** Local camp-ops In-selfie (GS) object keys for a campId (newest mtime first). */
export async function listLocalCampOpsGpsSelfieKeys(campId = '') {
  return listLocalCampOpsKeys(campId, 'gs');
}

async function listRegistryCampOpsKeys(campId = '', kind = 'gs') {
  const id = normalizeCampId(campId);
  const filter = storedFileQueryForCampSelfies(id);
  if (!filter) return [];
  try {
    const { StoredFile } = await import('../files/storedFile.model.js');
    const needle = `camp-ops/${id}__`;
    const match = kind === 'go' ? isCampOpsGpsOutSelfieObjectKey : isCampOpsGpsSelfieObjectKey;
    const rows = await StoredFile.find(filter).select('objectKey').limit(40);
    return (rows || [])
      .map((row) => String(row?.objectKey || '').replace(/\\/g, '/'))
      .filter((key) => key.startsWith(needle) && match(key));
  } catch {
    return [];
  }
}

/**
 * Candidate alternate keys when a camp-ops GPS selfie master is missing.
 * Prefer local disk (mtime), then registry keys.
 */
export async function alternateCampOpsGpsSelfieKeys(objectKey = '', campIdHint = '', kind = 'gs') {
  const primary = toUploadObjectKey(objectKey) || durableUploadRelativePath(objectKey);
  const campId = campIdFromCampOpsObjectKey(primary) || normalizeCampId(campIdHint);
  if (!campId) return [];

  const match = kind === 'go' ? isCampOpsGpsOutSelfieObjectKey : isCampOpsGpsSelfieObjectKey;
  if (primary && !match(primary) && !campIdHint) return [];

  const seen = new Set();
  const out = [];
  const push = (key) => {
    const k = toUploadObjectKey(key);
    if (!k || k === primary || seen.has(k) || !match(k)) return;
    seen.add(k);
    out.push(k);
  };

  for (const key of await listLocalCampOpsKeys(campId, kind)) push(key);
  for (const key of await listRegistryCampOpsKeys(campId, kind)) push(key);
  return out;
}

function collectSelfieCandidateUrls(camp = {}, { urlKey, docType } = {}) {
  const urls = [];
  const push = (url) => {
    const raw = String(url || '').trim();
    if (raw && !urls.includes(raw)) urls.push(raw);
  };
  push(camp?.[urlKey]);
  const docs = Array.isArray(camp?.executionDocuments) ? camp.executionDocuments : [];
  const selfies = docs
    .filter((d) => d?.docType === docType)
    .sort((a, b) => String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')));
  for (const doc of selfies) {
    push(doc?.url);
    if (doc?.storedName) push(`/uploads/camp-ops/${doc.storedName}`);
  }
  return urls;
}

function durablePublicUrl(urlOrKey = '') {
  const relative = durableUploadRelativePath(urlOrKey);
  return relative ? publicUploadPath(relative) : '';
}

function isCompatibleSelfieKey(objectKey = '', docType = 'gps_selfie') {
  const key = toUploadObjectKey(objectKey) || durableUploadRelativePath(objectKey);
  if (!key) return false;
  if (docType === 'gps_selfie_out') return isCampOpsGpsOutSelfieObjectKey(key);
  return isCampOpsGpsSelfieObjectKey(key);
}

async function resolveExistingSelfieUrl(camp = {}, { urlKey, docType } = {}) {
  const candidates = collectSelfieCandidateUrls(camp, { urlKey, docType });
  // Never invent a selfie URL when the camp has no prior In/Out reference for this slot.
  if (!candidates.length) return '';

  for (const url of candidates) {
    const durable = durablePublicUrl(url);
    // Ignore cross-slot links (e.g. GS master wrongly stored on outTimeSelfieUrl).
    if (durable && isCompatibleSelfieKey(durable, docType) && (await uploadExists(durable))) {
      return durable;
    }
    const webp = siblingWebpObjectKey(durableUploadRelativePath(url));
    if (webp && isCompatibleSelfieKey(webp, docType) && (await uploadExists(webp))) {
      return publicUploadPath(webp);
    }
  }

  const kind = docType === 'gps_selfie_out' ? 'go' : 'gs';
  const campId = normalizeCampId(camp?.campId);
  const altKeys = await alternateCampOpsGpsSelfieKeys(candidates[0] || '', campId, kind);
  for (const key of altKeys) {
    if (await uploadExists(key)) return publicUploadPath(key);
  }
  return '';
}

/**
 * Mutates camp in memory: point denormalized selfie URLs (+ matching docs) at a
 * durable /uploads key that still exists on disk/R2.
 * @returns {{ changed: boolean, inTimeSelfieUrl: string, outTimeSelfieUrl: string }}
 */
export async function healCampSelfieRefs(camp = {}) {
  if (!camp || camp.isDeleted) {
    return { changed: false, inTimeSelfieUrl: '', outTimeSelfieUrl: '' };
  }

  const beforeIn = String(camp.inTimeSelfieUrl || '').trim();
  const beforeOut = String(camp.outTimeSelfieUrl || '').trim();
  const beforeInDurable = durablePublicUrl(beforeIn) || beforeIn;
  const beforeOutDurable = durablePublicUrl(beforeOut) || beforeOut;

  const inUrl = await resolveExistingSelfieUrl(camp, {
    urlKey: 'inTimeSelfieUrl',
    docType: 'gps_selfie',
  });
  const outUrl = await resolveExistingSelfieUrl(camp, {
    urlKey: 'outTimeSelfieUrl',
    docType: 'gps_selfie_out',
  });

  let changed = false;
  if (inUrl && inUrl !== beforeInDurable) {
    camp.inTimeSelfieUrl = inUrl;
    changed = true;
    const docs = Array.isArray(camp.executionDocuments) ? camp.executionDocuments : [];
    for (const doc of docs) {
      if (doc?.docType !== 'gps_selfie') continue;
      const key = durableUploadRelativePath(doc.url || '') || toUploadObjectKey(doc.url || doc.storedName || '');
      if (!key || !(await uploadExists(key))) {
        doc.url = inUrl;
        doc.storedName = path.posix.basename(toUploadObjectKey(inUrl));
      }
    }
  } else if (inUrl && beforeIn !== inUrl) {
    // Same durable file, but DB still held a signed JWT — rewrite to durable.
    camp.inTimeSelfieUrl = inUrl;
    changed = true;
  }

  if (outUrl && outUrl !== beforeOutDurable) {
    camp.outTimeSelfieUrl = outUrl;
    changed = true;
  } else if (outUrl && beforeOut !== outUrl) {
    camp.outTimeSelfieUrl = outUrl;
    changed = true;
  } else if (!outUrl && beforeOut) {
    // Clear empty/wrong-slot Out values (including accidental GS copied onto outTime).
    const beforeOutKey = durableUploadRelativePath(beforeOut) || beforeOutDurable;
    if (!beforeOutKey || !isCompatibleSelfieKey(beforeOutKey, 'gps_selfie_out')) {
      camp.outTimeSelfieUrl = '';
      changed = true;
    }
  }

  return {
    changed,
    inTimeSelfieUrl: String(camp.inTimeSelfieUrl || '').trim(),
    outTimeSelfieUrl: String(camp.outTimeSelfieUrl || '').trim(),
  };
}
