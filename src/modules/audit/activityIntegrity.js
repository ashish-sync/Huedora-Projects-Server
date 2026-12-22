/**
 * "Check integrity": walks the live Activity Log in order and recomputes every fingerprint.
 * A changed entry shows as "changed", a removed one as "missing" (a gap in the numbers).
 * Archived months are checked by their summaries: each must hand over to the next.
 */
import { queryCollection } from '../../store/persistence.js';
import { entryFingerprint } from '../../utils/auditChain.js';
import { listActivityArchives } from './activityArchive.js';

const BATCH = 2000;
const MAX_PROBLEMS = 25;

export async function verifyActivityChain() {
  const report = {
    checkedAt: new Date().toISOString(),
    checked: 0,
    firstSeq: null,
    lastSeq: null,
    problems: [],
    archives: [],
    unnumbered: 0,
  };
  let prev = null;
  let lastSeq = 0;
  for (;;) {
    const { data } = await queryCollection('audit_logs', {
      filter: { seq: { $gte: lastSeq + 1 } },
      sort: { seq: 1 },
      limit: BATCH,
      count: false,
    });
    if (!data?.length) break;
    for (const row of data) {
      const seq = Number(row.seq);
      if (report.firstSeq == null) report.firstSeq = seq;
      if (prev && seq !== Number(prev.seq) + 1 && report.problems.length < MAX_PROBLEMS) {
        report.problems.push({
          kind: 'missing',
          seq: Number(prev.seq) + 1,
          toSeq: seq - 1,
          note: `Entries ${Number(prev.seq) + 1}${seq - 1 > Number(prev.seq) + 1 ? `–${seq - 1}` : ''} are missing`,
        });
      }
      const expected = entryFingerprint(row, prev ? prev.hash : row.prevHash);
      if (expected !== row.hash && report.problems.length < MAX_PROBLEMS) {
        report.problems.push({ kind: 'changed', seq, id: row._id, at: row.at, action: row.action, note: `Entry ${seq} was changed after it was written` });
      }
      prev = row;
      lastSeq = seq;
      report.checked += 1;
    }
    if (data.length < BATCH) break;
  }
  report.lastSeq = report.checked ? lastSeq : null;

  try {
    const { total } = await queryCollection('audit_logs', { filter: { seq: { $exists: false } }, limit: 0 });
    report.unnumbered = total || 0;
  } catch {
    report.unnumbered = 0;
  }

  // Archived months, oldest first: each month's first entry must follow the previous month's last.
  const archives = listActivityArchives().slice().reverse();
  let handOver = null;
  for (const a of archives) {
    const linked = handOver == null || !a.firstPrevHash || a.firstPrevHash === handOver;
    report.archives.push({ month: a.month, count: a.count, ok: Boolean(a.chainHolds !== false && linked) });
    if (a.lastHash) handOver = a.lastHash;
  }
  report.ok = report.problems.length === 0 && report.archives.every((a) => a.ok);
  return report;
}
