import { createHash } from 'node:crypto';

/**
 * Tamper evidence: every Activity Log entry stores a number (`seq`) and a fingerprint (`hash`)
 * made from its own content plus the previous entry's fingerprint. Editing or deleting an
 * entry breaks every fingerprint after it, which the integrity check reports.
 */
export const HASHED_FIELDS = [
  'seq', 'at', 'actorId', 'actorType', 'actorEmail', 'action', 'entityType', 'entityId',
  'before', 'after', 'result', 'message', 'reason', 'ip',
];

function stable(value) {
  if (value === undefined) return null;
  if (value == null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(stable);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = stable(value[key]);
  }
  return out;
}

export function entryFingerprint(row, prevHash) {
  const content = {};
  for (const key of HASHED_FIELDS) {
    const v = row[key];
    content[key] = v instanceof Date ? v.toISOString() : (v ?? null);
  }
  return createHash('sha256')
    .update(String(prevHash || ''))
    .update('\n')
    .update(JSON.stringify(stable(content)))
    .digest('hex');
}
