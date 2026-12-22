/**
 * One shared way to carry a master-data correction (case, spelling, wording) into the
 * records that keep a copy of that master's name.
 *
 * - Records are found by the master's stable id. Only when a record stores no id is an
 *   exact old-name match used, and only inside the same scope (e.g. the same client).
 * - Every run is safe to repeat: a record is touched only while its copy still differs from
 *   the master, so a run that stopped part-way is finished by running it again.
 * - Each correction is written to master_rename_jobs before the master is saved, so a
 *   server stop between the two is finished on the next boot.
 * - Only named fields are changed ($set per record) — other edits made at the same moment stay.
 * - Protected records (issued finance documents, signed agreements, verifications, sent
 *   emails, audit and deletion history) are never listed as targets, so they keep the
 *   name they were issued with.
 *
 * Targets per master live in masterRename.targets.js.
 */
import { defineCollection, invalidateIdIndex } from '../../store/filedb.js';
import { queryCollection, setFieldsByIds } from '../../store/persistence.js';
import { writeAudit } from '../../utils/audit.js';
import { normalizeEntityId } from '../../utils/entityIds.js';
import { MASTER_RENAME_TARGETS, MASTER_RENAME_LABELS } from './masterRename.targets.js';

export const MasterRenameJob = defineCollection('master_rename_jobs', {
  kind: '',
  masterId: '',
  /** Context the targets need (from/to names, scope ids). */
  context: null,
  /** pending | done | failed */
  status: 'pending',
  counts: null,
  total: 0,
  failed: [],
  actorId: null,
  actorEmail: '',
  startedAt: null,
  finishedAt: null,
});

export function trimText(value) {
  return String(value ?? '').trim();
}

/** Lowercase, single spaces, unified dashes — how names are compared for "the same". */
export function nameKey(value) {
  return trimText(value)
    .toLowerCase()
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ');
}

export function idVariants(id) {
  const raw = trimText(id);
  if (!raw) return [];
  return [...new Set([raw, normalizeEntityId(raw)].filter(Boolean))];
}

export function isBlankId(value) {
  return value == null || trimText(value) === '' || trimText(value) === 'null';
}

/** True when this master id/name pair describes a real change worth carrying over. */
export function isRename(from, to) {
  return Boolean(trimText(to)) && trimText(from) !== trimText(to);
}

function emptyResult(kind) {
  return { kind, label: MASTER_RENAME_LABELS[kind] || kind, total: 0, counts: {}, areas: [], failed: [] };
}

/**
 * Find (and unless dryRun, update) every linked record for one master correction.
 * @returns {Promise<{ kind, label, total, counts, areas: Array<{key,label,count}>, failed }>}
 */
export async function runMasterRename(kind, context = {}, { dryRun = false } = {}) {
  const targets = MASTER_RENAME_TARGETS[kind];
  if (!targets) throw new Error(`Unknown master kind: ${kind}`);
  const result = emptyResult(kind);
  const ctx = { ...context, dryRun };
  if (typeof targets.prepare === 'function') Object.assign(ctx, await targets.prepare(ctx));

  for (const target of targets.list) {
    let count = 0;
    try {
      const filters = (target.queries(ctx) || []).filter(Boolean);
      const seen = new Set();
      const updates = [];
      for (const filter of filters) {
        const { data } = await queryCollection(target.collection, {
          count: false,
          filter,
          projection: target.projection || null,
        });
        for (const doc of data) {
          const key = String(doc._id);
          if (seen.has(key)) continue;
          seen.add(key);
          if (target.protect?.(doc, ctx)) continue;
          const patch = target.patch(doc, ctx);
          if (!patch) continue;
          const set = patch.set || {};
          const unset = patch.unset || [];
          if (!Object.keys(set).length && !unset.length) continue;
          updates.push({ id: doc._id, set, unset, doc });
        }
      }
      if (typeof target.checkConflicts === 'function' && updates.length) {
        const blocked = await target.checkConflicts(updates, ctx);
        for (const item of blocked || []) {
          result.failed.push({ area: target.key, id: String(item.id), error: item.error });
        }
        const blockedIds = new Set((blocked || []).map((b) => String(b.id)));
        for (let i = updates.length - 1; i >= 0; i -= 1) {
          if (blockedIds.has(String(updates[i].id))) updates.splice(i, 1);
        }
      }
      if (dryRun) {
        count = updates.length;
      } else if (updates.length) {
        const written = await setFieldsByIds(
          target.collection,
          updates.map(({ id, set, unset }) => ({ id, set, unset })),
        );
        invalidateIdIndex(target.collection);
        count = updates.length - written.failed.length;
        for (const f of written.failed) result.failed.push({ area: target.key, id: String(f.id), error: f.error });
      }
    } catch (err) {
      result.failed.push({ area: target.key, id: '', error: String(err?.message || err).slice(0, 200) });
    }
    result.counts[target.key] = count;
    if (count) result.areas.push({ key: target.key, label: target.label, count });
    result.total += count;
  }
  return result;
}

/** Write the job before the master is saved, so a stop in between can be finished later. */
export async function startRenameJob(kind, masterId, context, actor = {}) {
  return MasterRenameJob.create({
    kind,
    masterId: String(masterId || ''),
    context,
    status: 'pending',
    actorId: actor.id || null,
    actorEmail: actor.email || '',
    startedAt: new Date().toISOString(),
  });
}

async function finishRenameJob(job, result) {
  if (!job?.save) return;
  job.status = result.failed.length ? 'failed' : 'done';
  job.counts = result.counts;
  job.total = result.total;
  job.failed = result.failed.slice(0, 50);
  job.finishedAt = new Date().toISOString();
  await job.save();
}

/** Drop a job whose master save was refused (nothing changed). */
export async function cancelRenameJob(job) {
  if (!job?.save) return;
  job.status = 'done';
  job.total = 0;
  job.counts = {};
  job.finishedAt = new Date().toISOString();
  await job.save();
}

async function auditRename(kind, masterId, context, result, { actor = {}, req = null, source = 'rename' } = {}) {
  await writeAudit({
    actorId: actor.id || req?.user?._id || null,
    actorEmail: actor.email || req?.user?.email || null,
    action: `MASTER_RENAME.${String(kind).toUpperCase()}`,
    entityType: MASTER_RENAME_LABELS[kind] || kind,
    entityId: masterId ? String(masterId) : null,
    before: { name: context.from ?? null },
    after: {
      name: context.to ?? null,
      source,
      linkedRecordsUpdated: result.total,
      counts: result.counts,
      failed: result.failed.length,
    },
    requestId: req?.requestId || req?.id || null,
    source: 'UI',
    module: 'masters',
  }).catch(() => {});
}

/**
 * Carry one correction over to linked records and finish its job.
 * Never throws for a target failure: the master save already succeeded, and the
 * failure is reported in `failed` (the job stays "failed" so a boot rerun can retry).
 */
export async function completeMasterRename(job, kind, masterId, context, { actor = {}, req = null, source } = {}) {
  let result;
  try {
    result = await runMasterRename(kind, context);
  } catch (err) {
    result = emptyResult(kind);
    result.failed.push({ area: '', id: '', error: String(err?.message || err).slice(0, 200) });
  }
  await finishRenameJob(job, result).catch(() => {});
  await auditRename(kind, masterId, context, result, { actor, req, source });
  return result;
}

/**
 * One call for routes: job → (caller saves master inside `saveMaster`) → linked records.
 * If saveMaster throws, the job is closed and the error rethrown.
 */
export async function renameMasterWithLinks({ kind, masterId, context, actor = {}, req = null, saveMaster }) {
  const job = await startRenameJob(kind, masterId, context, actor);
  try {
    await saveMaster();
  } catch (err) {
    await cancelRenameJob(job).catch(() => {});
    throw err;
  }
  return completeMasterRename(job, kind, masterId, context, { actor, req });
}

/** Boot: finish corrections that stopped between the master save and the linked records. */
export async function resumePendingRenameJobs() {
  const { data } = await queryCollection('master_rename_jobs', {
    count: false,
    filter: { status: { $in: ['pending', 'failed'] } },
    limit: 200,
  });
  let resumed = 0;
  for (const plain of data) {
    if (!MASTER_RENAME_TARGETS[plain.kind]) continue;
    const job = await MasterRenameJob.findById(plain._id);
    if (!job) continue;
    const attempts = Number(job.attempts) || 0;
    if (attempts >= 5) continue;
    job.attempts = attempts + 1;
    const result = await completeMasterRename(job, job.kind, job.masterId, job.context || {}, {
      actor: { id: job.actorId, email: job.actorEmail },
      source: 'resume',
    });
    resumed += result.total;
  }
  return resumed;
}

/** Short sentence for screens: "Also updated 104 linked records (Camps 100, Programs 4)." */
export function describeRenameResult(result) {
  if (!result) return '';
  const parts = (result.areas || []).map((a) => `${a.label} ${a.count}`);
  const base = result.total
    ? `Also updated ${result.total} linked record${result.total === 1 ? '' : 's'}${parts.length ? ` (${parts.join(', ')})` : ''}.`
    : '';
  const failed = result.failed?.length
    ? ` ${result.failed.length} could not be updated; they will be retried automatically.`
    : '';
  return `${base}${failed}`.trim();
}

/** Response shape shared by every route that renames a master. */
export function renameSummary(result) {
  if (!result) return null;
  return {
    total: result.total,
    areas: result.areas,
    failed: result.failed.length,
    message: describeRenameResult(result),
  };
}
