import fs from 'fs';
import { absoluteUploadPath } from '../../storage/uploadKeys.js';
import { sha256File } from '../../storage/media/contentHash.js';
import { StoredFile } from '../files/storedFile.model.js';
import { QIE_STATUSES } from './qieStatus.js';

/** Statuses that already hold a usable machine-analysis payload. */
export const QIE_ANALYSIS_COMPLETE_STATUSES = new Set([
  QIE_STATUSES.HR_REVIEW,
  QIE_STATUSES.VERIFIED,
  QIE_STATUSES.REJECTED,
  QIE_STATUSES.DISCREPANCY,
  QIE_STATUSES.HELD,
  QIE_STATUSES.ESCALATED,
]);

/**
 * Resolve SHA-256 for a QIE upload. Prefer StoredFile registry; fall back to local file.
 */
export async function resolveQieContentHash({ objectKey = '', storedPath = '' } = {}) {
  const key = String(objectKey || '').trim();
  if (key) {
    try {
      const row = await StoredFile.findOne({ objectKey: key, isDeleted: false });
      const hash = String(row?.contentHash || '').trim();
      if (hash) return hash;
    } catch {
      /* registry optional */
    }
  }

  let absPath = '';
  try {
    absPath = absoluteUploadPath(key || storedPath) || '';
  } catch {
    absPath = '';
  }
  if (absPath && fs.existsSync(absPath)) {
    try {
      return await sha256File(absPath);
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Clone machine-analysis fields only. Never copies hrDecision (fresh HR required).
 */
function cloneJson(value, fallback) {
  if (!value || typeof value !== 'object') return fallback;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return fallback;
  }
}

export function cloneQieAnalysisFields(fromRecord = {}) {
  return {
    extracted: cloneJson(fromRecord.extracted, {}),
    ocr: cloneJson(fromRecord.ocr, {}),
    forensic: cloneJson(fromRecord.forensic, {}),
    credentialVerification: cloneJson(
      fromRecord.credentialVerification,
      { passed: false, cleanScanInsufficient: true },
    ),
    risk: cloneJson(fromRecord.risk, {}),
    forensicMode: String(fromRecord.forensicMode || ''),
    analysisReused: true,
  };
}

/**
 * Strip bulky analysis blobs from superseded rows while keeping audit breadcrumbs.
 */
export function pruneSupersededQiePayload(row) {
  if (!row || typeof row !== 'object') return row;
  const forensicAt = row.forensic?.analyzedAt || '';
  const authenticityScore = row.forensic?.authenticityScore;
  row.forensic = {
    pruned: true,
    reason: 'superseded',
    analyzedAt: forensicAt,
    authenticityScore: authenticityScore ?? null,
    findings: [],
    previewRegions: [],
  };
  row.ocr = {
    pruned: true,
    engine: row.ocr?.engine || '',
    accuracyScore: row.ocr?.accuracyScore ?? 0,
  };
  row.extracted = {
    pruned: true,
    holderName: row.extracted?.holderName || '',
    institution: row.extracted?.institution || '',
    qualification: row.extracted?.qualification || '',
  };
  return row;
}
