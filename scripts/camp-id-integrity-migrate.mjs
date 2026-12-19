/**
 * Camp ID integrity migration — inventory, counter init, optional gated dedupe.
 *
 * Usage:
 *   node scripts/camp-id-integrity-migrate.mjs
 *   node scripts/camp-id-integrity-migrate.mjs --init-counters
 *   node scripts/camp-id-integrity-migrate.mjs --dedupe          # dry-run report
 *   TYLO_CAMP_ID_DEDUP=1 node scripts/camp-id-integrity-migrate.mjs --dedupe --apply
 *
 * Default is inventory-only (read-only). Never renumbers unique historical IDs.
 * Dedupe keeps the ID on the live camp and gives NEW IDs to its deleted copies. Two live camps
 * sharing an ID are only reported; add --include-live to renumber the newer one.
 * Camps with no Camp ID are given one. --apply first saves every camp and counter to a file in the
 * home folder, and stops if it cannot. Add --summary to print only counts and Camp IDs.
 * After a clean --apply the unique index uniq_campId is built and checked straight away.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connectDb, disconnectDb } from '../src/config/db.js';
import { queryCollection } from '../src/store/persistence.js';
import {
  assignMissingCampIds,
  inventoryCampIds,
  initializeAllCampIdCounters,
  dedupeDuplicateCampIds,
  findDuplicateCampIdGroups,
} from '../src/modules/campOps/campIdSequence.js';

const args = new Set(process.argv.slice(2));
const initCounters = args.has('--init-counters');
const dedupe = args.has('--dedupe');
const apply = args.has('--apply');
const allowLive = args.has('--include-live');
const summary = args.has('--summary');
const detail = (value) => {
  if (!summary) console.log(JSON.stringify(value, null, 2));
};

/** Every camp and counter as they are now, readable only by the user running this. */
async function saveBackup() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(os.homedir(), `camp-id-backup-${stamp}.json`);
  const { data: camps } = await queryCollection('camp_ops_camps', { filter: {} });
  const { data: counters } = await queryCollection('counters', { filter: {} });
  fs.writeFileSync(file, JSON.stringify({ camps, counters }), { mode: 0o600, flag: 'wx' });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')).camps.length;
  if (saved !== camps.length) throw new Error('The backup file is incomplete. Nothing was changed.');
  console.log(`[camp-id-integrity] Backup of ${saved} camps: ${file}`);
  return saved;
}

function printSummary({ inventory, result, missing }) {
  const count = (list, applied) => list.filter((c) => c.applied === applied).length;
  console.log([
    '',
    '===== SUMMARY =====',
    `Camps checked:                     ${inventory.totalCamps}`,
    `Camp IDs used more than once:      ${inventory.duplicates.length}`,
    `Camps with no Camp ID:             ${inventory.missingCampId}`,
    apply
      ? `Deleted copies given a new ID:     ${count(result.changes, true)}`
      : `Copies that would get a new ID:    ${result.changes.length}`,
    apply
      ? `Camps given a missing ID:          ${count(missing.changes, true)}`
      : `Camps that would get an ID:        ${missing.changes.length}`,
    `Live camps sharing an ID (decide): ${result.needsDecision.length}${
      result.needsDecision.length ? ` (${result.needsDecision.map((g) => g.campId).join(', ')})` : ''}`,
    apply ? '' : 'Nothing was changed.',
  ].join('\n'));
}

async function main() {
  await connectDb();
  await import('../src/modules/campOps/campOps.model.js');

  console.log('[camp-id-integrity] Inventory…');
  const inventory = await inventoryCampIds();
  detail({
    totalCamps: inventory.totalCamps,
    missingCampId: inventory.missingCampId,
    indexReady: inventory.indexReady,
    duplicateGroups: inventory.duplicates.length,
    months: inventory.months,
    duplicates: inventory.duplicates,
  });

  if (initCounters) {
    console.log('[camp-id-integrity] Initializing counters from existing camps…');
    const results = await initializeAllCampIdCounters();
    console.log(JSON.stringify({ counters: results }, null, 2));
  }

  if (dedupe) {
    if (apply && String(process.env.TYLO_CAMP_ID_DEDUP || '') !== '1') {
      console.error(
        '[camp-id-integrity] Refusing --apply without TYLO_CAMP_ID_DEDUP=1 (gated remediation).'
      );
      process.exitCode = 2;
      await disconnectDb();
      return;
    }
    console.log(
      apply
        ? '[camp-id-integrity] Applying gated dedupe…'
        : '[camp-id-integrity] Dedupe dry-run (no writes)…'
    );
    if (apply && (await saveBackup()) !== inventory.totalCamps) {
      console.log('[camp-id-integrity] Camps were added or removed since the count above; continuing from the backup.');
    }
    const result = await dedupeDuplicateCampIds({
      dryRun: !apply,
      apply,
      allowLive,
      actorId: 'script:camp-id-integrity-migrate',
    });
    const missing = await assignMissingCampIds({ apply });
    detail({ ...result, missingCampIds: missing.changes });
    printSummary({ inventory, result, missing });

    if (apply) {
      const remaining = await findDuplicateCampIdGroups();
      console.log(
        JSON.stringify(
          {
            remainingDuplicates: remaining.length,
            indexReady: remaining.length === 0,
          },
          null,
          2
        )
      );
      if (remaining.length === 0) {
        const { ensureListIndexes } = await import('../src/store/persistence.js');
        const ensured = await ensureListIndexes({ only: 'camp_ops_camps' });
        const index = (ensured.results || []).find((r) => r.index === 'uniq_campId');
        if (index?.ok) {
          console.log('[camp-id-integrity] Done: the database now enforces one record per Camp ID.');
        } else if (!ensured.skipped) {
          console.error('[camp-id-integrity] uniq_campId could not be built:', index?.error);
          process.exitCode = 1;
        }
      }
    }
  } else if (!inventory.indexReady) {
    console.log(
      '[camp-id-integrity] Duplicates present. Run with --dedupe for a dry-run plan, then TYLO_CAMP_ID_DEDUP=1 --dedupe --apply after approval.'
    );
  }

  await disconnectDb();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
