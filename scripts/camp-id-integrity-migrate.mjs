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
 * After a clean --apply the unique index uniq_campId is built and checked straight away.
 */
import { connectDb, disconnectDb } from '../src/config/db.js';
import {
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

async function main() {
  await connectDb();
  await import('../src/modules/campOps/campOps.model.js');

  console.log('[camp-id-integrity] Inventory…');
  const inventory = await inventoryCampIds();
  console.log(
    JSON.stringify(
      {
        totalCamps: inventory.totalCamps,
        missingCampId: inventory.missingCampId,
        indexReady: inventory.indexReady,
        duplicateGroups: inventory.duplicates.length,
        months: inventory.months,
        duplicates: inventory.duplicates,
      },
      null,
      2
    )
  );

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
    const result = await dedupeDuplicateCampIds({
      dryRun: !apply,
      apply,
      allowLive,
      actorId: 'script:camp-id-integrity-migrate',
    });
    console.log(JSON.stringify(result, null, 2));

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
