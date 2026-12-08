/**
 * Reconnect stale In/Out selfie URLs to existing camp-ops GPS selfie masters.
 * Common after jpg→webp optimize, semantic rename, or denormalized URL drift.
 */
import fs from 'fs';
import path from 'path';
import { uploadDir } from '../../config/paths.js';
import { publicUploadPath, toUploadObjectKey } from '../../storage/uploadKeys.js';
import { siblingWebpObjectKey, uploadExists } from '../../storage/serveUpload.js';

const CAMP_ID_RE = /^(\d{2}-\d{2}-\d+)/;
const GS_BASENAME_RE = /GS(?:-\d+)?\.(jpe?g|png|webp|gif)$/i;

export function campIdFromCampOpsObjectKey(objectKey = '') {
  const key = String(objectKey || '').replace(/\\/g, '/');
  const m = key.match(/^camp-ops\/(\d{2}-\d{2}-\d+)__/i);
  return m ? m[1] : '';
}

export function isCampOpsGpsSelfieObjectKey(objectKey = '') {
  const base = path.posix.basename(String(objectKey || '').replace(/\\/g, '/'));
  return GS_BASENAME_RE.test(base);
}

function normalizeCampId(campId = '') {
  const raw = String(campId || '').trim();
  const m = raw.match(CAMP_ID_RE);
  return m ? m[1] : '';
}

/** Local camp-ops GPS selfie object keys for a campId (newest mtime first). */
export function listLocalCampOpsGpsSelfieKeys(campId = '') {
  const id = normalizeCampId(campId);
  if (!id) return [];
  const dir = uploadDir('camp-ops');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];

  const prefix = `${id}__`;
  const rows = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(prefix) || !GS_BASENAME_RE.test(name)) continue;
    const abs = path.join(dir, name);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || !st.size) continue;
      rows.push({ key: `camp-ops/${name}`, mtimeMs: st.mtimeMs });
    } catch {
      /* skip */
    }
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows.map((r) => r.key);
}

async function listRegistryCampOpsGpsSelfieKeys(campId = '') {
  const id = normalizeCampId(campId);
  if (!id) return [];
  try {
    const { StoredFile } = await import('../files/storedFile.model.js');
    const needle = `camp-ops/${id}__`;
    const rows = await StoredFile.find({ isDeleted: false });
    return (rows || [])
      .map((row) => String(row?.objectKey || '').replace(/\\/g, '/'))
      .filter((key) => key.startsWith(needle) && isCampOpsGpsSelfieObjectKey(key));
  } catch {
    return [];
  }
}

/**
 * Candidate alternate keys when a camp-ops GPS selfie master is missing.
 * Prefer local disk (mtime), then registry keys.
 */
export async function alternateCampOpsGpsSelfieKeys(objectKey = '', campIdHint = '') {
  const primary = toUploadObjectKey(objectKey);
  const campId = campIdFromCampOpsObjectKey(primary) || normalizeCampId(campIdHint);
  if (!campId) return [];
  if (primary && !isCampOpsGpsSelfieObjectKey(primary) && !campIdHint) return [];

  const seen = new Set();
  const out = [];
  const push = (key) => {
    const k = toUploadObjectKey(key);
    if (!k || k === primary || seen.has(k) || !isCampOpsGpsSelfieObjectKey(k)) return;
    seen.add(k);
    out.push(k);
  };

  for (const key of listLocalCampOpsGpsSelfieKeys(campId)) push(key);
  for (const key of await listRegistryCampOpsGpsSelfieKeys(campId)) push(key);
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

async function resolveExistingSelfieUrl(camp = {}, { urlKey, docType } = {}) {
  const candidates = collectSelfieCandidateUrls(camp, { urlKey, docType });
  for (const url of candidates) {
    if (await uploadExists(url)) return publicUploadPath(toUploadObjectKey(url)) || url;
    const webp = siblingWebpObjectKey(toUploadObjectKey(url));
    if (webp && (await uploadExists(webp))) return publicUploadPath(webp);
  }

  const campId = normalizeCampId(camp?.campId);
  const altKeys = await alternateCampOpsGpsSelfieKeys(candidates[0] || '', campId);
  for (const key of altKeys) {
    if (await uploadExists(key)) return publicUploadPath(key);
  }
  return candidates[0] || '';
}

/**
 * Mutates camp in memory: point denormalized selfie URLs (+ matching docs) at a
 * file that still exists on disk/R2 when the stored path 404s.
 * @returns {{ changed: boolean, inTimeSelfieUrl: string, outTimeSelfieUrl: string }}
 */
export async function healCampSelfieRefs(camp = {}) {
  if (!camp || camp.isDeleted) {
    return { changed: false, inTimeSelfieUrl: '', outTimeSelfieUrl: '' };
  }

  const beforeIn = String(camp.inTimeSelfieUrl || '').trim();
  const beforeOut = String(camp.outTimeSelfieUrl || '').trim();

  const inUrl = await resolveExistingSelfieUrl(camp, {
    urlKey: 'inTimeSelfieUrl',
    docType: 'gps_selfie',
  });
  const outUrl = await resolveExistingSelfieUrl(camp, {
    urlKey: 'outTimeSelfieUrl',
    docType: 'gps_selfie_out',
  });

  let changed = false;
  if (inUrl && inUrl !== beforeIn) {
    camp.inTimeSelfieUrl = inUrl;
    changed = true;
    const docs = Array.isArray(camp.executionDocuments) ? camp.executionDocuments : [];
    for (const doc of docs) {
      if (doc?.docType !== 'gps_selfie') continue;
      const key = toUploadObjectKey(doc.url || doc.storedName || '');
      if (!key || !(await uploadExists(key))) {
        doc.url = inUrl;
        doc.storedName = path.posix.basename(toUploadObjectKey(inUrl));
      }
    }
  }
  if (outUrl && outUrl !== beforeOut) {
    camp.outTimeSelfieUrl = outUrl;
    changed = true;
  }

  return {
    changed,
    inTimeSelfieUrl: String(camp.inTimeSelfieUrl || '').trim(),
    outTimeSelfieUrl: String(camp.outTimeSelfieUrl || '').trim(),
  };
}
