/**
 * Keeps the Activity Log light: entries older than the live period (12 months by default) are
 * packed into one compressed file per month, then removed from the database.
 *
 * Each month file is gzip'd JSON lines, written to `<data folder>/activity-archive/` (never
 * touched by deploys) and copied to object storage when it is set up. A small summary file
 * beside it keeps the first and last entry numbers and fingerprints, so the chain can still be
 * proven across months, and the whole month can be put back into the live log on request.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import {
  bulkUpsertDocuments,
  deleteDocument,
  getDataDirectory,
  queryCollection,
} from '../../store/persistence.js';
import { writeAudit } from '../../utils/audit.js';
import { entryFingerprint } from '../../utils/auditChain.js';

export const ACTIVITY_LIVE_MONTHS = 12;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const BATCH = 1000;

export function archiveDirectory() {
  return process.env.ACTIVITY_ARCHIVE_DIR || path.join(getDataDirectory(), 'activity-archive');
}

function monthFile(month) {
  return path.join(archiveDirectory(), `activity-${month}.jsonl.gz`);
}

function summaryFile(month) {
  return path.join(archiveDirectory(), `activity-${month}.json`);
}

/** First day of the month `months` before `now`, as an ISO string: older entries are archived. */
export function archiveCutoff(now = new Date(), months = ACTIVITY_LIVE_MONTHS) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1)).toISOString();
}

function atText(row) {
  const at = row.at instanceof Date ? row.at.toISOString() : String(row.at || row.createdAt || '');
  return at;
}

function readMonth(month) {
  const file = monthFile(month);
  if (!fs.existsSync(file)) return [];
  const text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** True when each entry's fingerprint follows from the one before it (within these rows). */
export function chainHolds(rows) {
  const hashed = rows.filter((row) => row.hash && row.seq);
  for (let i = 0; i < hashed.length; i += 1) {
    const row = hashed[i];
    const prev = i === 0 ? row.prevHash : hashed[i - 1].hash;
    if (i > 0 && Number(row.seq) !== Number(hashed[i - 1].seq) + 1) return false;
    if (entryFingerprint(row, prev) !== row.hash) return false;
  }
  return true;
}

async function uploadCopy(file, key) {
  try {
    const { isObjectStoreEnabled, putLocalFile } = await import('../../storage/objectStore.js');
    if (!isObjectStoreEnabled()) return false;
    await putLocalFile(file, key, { contentType: 'application/gzip' });
    return true;
  } catch (err) {
    console.error('[activity-archive] copy to object storage failed:', err?.message);
    return false;
  }
}

async function writeMonth(month, rows) {
  fs.mkdirSync(archiveDirectory(), { recursive: true });
  const byId = new Map(readMonth(month).map((row) => [String(row._id), row]));
  for (const row of rows) byId.set(String(row._id), row);
  const all = [...byId.values()].sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0) || atText(a).localeCompare(atText(b)));
  const gz = zlib.gzipSync(Buffer.from(all.map((row) => JSON.stringify(row)).join('\n'), 'utf8'), { level: 9 });
  const tmp = `${monthFile(month)}.tmp`;
  fs.writeFileSync(tmp, gz);
  // Read back before anything is removed from the database.
  const check = zlib.gunzipSync(fs.readFileSync(tmp)).toString('utf8').split('\n').filter(Boolean).length;
  if (check !== all.length) throw new Error(`archive check failed for ${month}`);
  fs.renameSync(tmp, monthFile(month));
  const hashed = all.filter((row) => row.hash);
  const summary = {
    month,
    count: all.length,
    firstSeq: hashed[0]?.seq ?? null,
    lastSeq: hashed[hashed.length - 1]?.seq ?? null,
    firstPrevHash: hashed[0]?.prevHash ?? null,
    lastHash: hashed[hashed.length - 1]?.hash ?? null,
    chainHolds: chainHolds(all),
    fileSha256: createHash('sha256').update(gz).digest('hex'),
    bytes: gz.length,
    archivedAt: new Date().toISOString(),
  };
  summary.copiedToObjectStorage = await uploadCopy(monthFile(month), `activity-archive/activity-${month}.jsonl.gz`);
  fs.writeFileSync(summaryFile(month), JSON.stringify(summary, null, 2));
  await uploadCopy(summaryFile(month), `activity-archive/activity-${month}.json`);
  return summary;
}

/**
 * Move entries older than the live period into monthly archive files.
 * Safe to run again: a month already archived is merged, never duplicated.
 */
export async function archiveOldActivity({ now = new Date(), months = ACTIVITY_LIVE_MONTHS } = {}) {
  const cutoff = archiveCutoff(now, months);
  const filter = { at: { $lt: cutoff } };
  const result = { cutoff, months: [], archived: 0 };
  for (;;) {
    const { data } = await queryCollection('audit_logs', { filter, sort: { at: 1 }, limit: BATCH, count: false });
    const rows = (data || []).filter((row) => atText(row) < cutoff);
    if (!rows.length) break;
    const byMonth = new Map();
    for (const row of rows) {
      const month = atText(row).slice(0, 7);
      if (!MONTH_RE.test(month)) continue;
      if (!byMonth.has(month)) byMonth.set(month, []);
      byMonth.get(month).push(row);
    }
    if (!byMonth.size) break;
    for (const [month, monthRows] of byMonth) {
      const summary = await writeMonth(month, monthRows);
      for (const row of monthRows) await deleteDocument('audit_logs', row._id);
      result.archived += monthRows.length;
      const known = result.months.find((m) => m.month === month);
      if (known) Object.assign(known, summary);
      else result.months.push(summary);
    }
    if (rows.length < BATCH) break;
  }
  if (result.archived) {
    await writeAudit({
      action: 'ACTIVITY.ARCHIVE',
      actorType: 'SYSTEM',
      source: 'Automation',
      entityType: 'activity_archive',
      message: `Archived ${result.archived} entries older than ${cutoff.slice(0, 10)} into ${result.months.length} month file(s)`,
      after: { months: result.months.map((m) => ({ month: m.month, count: m.count })) },
    });
  }
  return result;
}

/** Month files on disk with their summaries, newest first. */
export function listActivityArchives() {
  const dir = archiveDirectory();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .map((name) => /^activity-(\d{4}-\d{2})\.json$/.exec(name)?.[1])
    .filter(Boolean)
    .map((month) => {
      try {
        return JSON.parse(fs.readFileSync(summaryFile(month), 'utf8'));
      } catch {
        return { month, count: null };
      }
    })
    .sort((a, b) => String(b.month).localeCompare(String(a.month)));
}

/** Put one archived month back into the live log (entries keep their numbers and fingerprints). */
export async function restoreActivityMonth(month, { actor = null } = {}) {
  if (!MONTH_RE.test(String(month || ''))) {
    const err = new Error('Choose a month like 2025-11');
    err.statusCode = 400;
    throw err;
  }
  const rows = readMonth(month);
  if (!rows.length) {
    const err = new Error(`No archive found for ${month}`);
    err.statusCode = 404;
    throw err;
  }
  for (let i = 0; i < rows.length; i += BATCH) {
    await bulkUpsertDocuments('audit_logs', rows.slice(i, i + BATCH), { replace: true });
  }
  await writeAudit({
    action: 'ACTIVITY.ARCHIVE_RESTORE',
    actorId: actor?._id || null,
    actorEmail: actor?.email || null,
    entityType: 'activity_archive',
    entityId: month,
    message: `Restored ${rows.length} archived entries for ${month}`,
  });
  return { month, restored: rows.length };
}

let timer = null;
/** Check once a day (first run 10 minutes after start-up). Not started under the test runner. */
export function startActivityArchiveSchedule() {
  if (timer || process.env.NODE_TEST_CONTEXT || process.env.VITEST) return;
  if (String(process.env.ACTIVITY_ARCHIVE || '').toLowerCase() === 'off') return;
  const run = () => archiveOldActivity()
    .then((r) => { if (r.archived) console.warn(`[activity-archive] archived ${r.archived} entries older than ${r.cutoff.slice(0, 10)}`); })
    .catch((err) => console.error('[activity-archive] failed:', err?.message));
  const first = setTimeout(run, 10 * 60 * 1000);
  if (typeof first.unref === 'function') first.unref();
  timer = setInterval(run, 24 * 60 * 60 * 1000);
  if (typeof timer.unref === 'function') timer.unref();
}
