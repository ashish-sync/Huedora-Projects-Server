import { createApp } from './app.js';
import { connectDb, getDbInfo } from './config/db.js';
import { env } from './config/env.js';
import { ensureSeed } from './seed.js';
import { forceReseedGeoMasters } from './modules/geo/geo.seed.js';
import { healOrphanPinDistrictLinks } from './modules/geo/pinCodeHeal.js';
import { resetApplicationData } from './utils/resetApplicationData.js';
import { freshStartKeepUsers } from './utils/freshStartKeepUsers.js';
import { hydrateEmailIngestState } from './modules/campOps/communications/services/emailIngestSince.js';
import { ensureUploadDirs } from './config/paths.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { configureSharpForLowMemory } from './storage/media/sharpConfig.js';
import { installGracefulShutdown } from './boot/gracefulShutdown.js';

configureSharpForLowMemory();

function reportCrash(error) {
  import('./modules/emailCenter/systemAlerts.js')
    .then(({ recordCrash }) => recordCrash(error))
    .catch(() => {});
}

process.on('uncaughtException', (err) => {
  console.error('[process] Uncaught Exception:', err);
  reportCrash(err);
  // After an uncaught exception the process may be half-broken: give the alert a
  // moment to go out, then exit so PM2 starts a clean process.
  setTimeout(() => process.exit(1), 3000).unref();
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('[process] Unhandled Rejection at:', promise, 'reason:', reason);
  reportCrash(reason);
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const freshStartTrigger = path.resolve(__dirname, '../.fresh-start');

async function runOneShotBootJob({
  envFlag,
  lockId,
  job,
  run,
  forceEnv = '',
}) {
  const flag = String(process.env[envFlag] || '').trim().toLowerCase();
  if (!flag || flag === 'false' || flag === '0' || flag === 'off') return null;

  const force = forceEnv
    ? String(process.env[forceEnv] || '').toLowerCase() === 'true'
    : flag === 'true';
  const { loadCollection, upsertDocument } = await import('./store/persistence.js');
  const locks = await loadCollection('system_boot_locks');
  const existing = locks.find((row) => String(row._id) === lockId) || null;
  if (!force && existing?.status === 'completed') {
    console.warn(
      `[boot] ${envFlag} skipped — already completed (${lockId}). Set ${forceEnv || `${envFlag}_FORCE`}=true to re-run.`,
    );
    return null;
  }

  await upsertDocument('system_boot_locks', {
    _id: lockId,
    ...(existing || {}),
    job,
    status: 'running',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  try {
    const result = await run();
    await upsertDocument('system_boot_locks', {
      _id: lockId,
      job,
      status: 'completed',
      completedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      result: result || null,
    });
    console.warn(`[boot] ${envFlag} completed — set ${envFlag}=false after this deploy`);
    return result;
  } catch (err) {
    await upsertDocument('system_boot_locks', {
      _id: lockId,
      job,
      status: 'failed',
      error: String(err?.message || err),
      updatedAt: new Date().toISOString(),
    });
    throw err;
  }
}

async function maybeFreshStart() {
  const keepUsersBoot =
    String(process.env.FRESH_START_KEEP_USERS_ON_BOOT || '').toLowerCase() === 'true';
  if (keepUsersBoot) {
    await runOneShotBootJob({
      envFlag: 'FRESH_START_KEEP_USERS_ON_BOOT',
      forceEnv: 'FRESH_START_KEEP_USERS_ON_BOOT_FORCE',
      lockId: 'fresh_start_keep_users:v1',
      job: 'fresh_start_keep_users',
      run: async () => freshStartKeepUsers(),
    });
    return;
  }

  const fromEnv = String(process.env.RESET_ALL_DATA_ON_BOOT || '').toLowerCase() === 'true';
  const fromMarker = fs.existsSync(freshStartTrigger);
  if (!fromEnv && !fromMarker) return;

  await resetApplicationData();
  if (fromMarker) {
    fs.unlinkSync(freshStartTrigger);
    console.warn('[reset] Fresh-start marker consumed (.fresh-start removed)');
  }
  if (fromEnv) {
    console.warn('[reset] RESET_ALL_DATA_ON_BOOT=true — set it back to false after this deploy');
  }
}

/** One-shot soft-delete of every Camp One camp (all stages). Safe for production. */
async function maybePurgeAllCampsOnBoot() {
  if (String(process.env.PURGE_ALL_CAMPS_ON_BOOT || '').toLowerCase() !== 'true') return;
  const campaignPurge = String(process.env.PURGE_CAMPS_BY_CAMPAIGN_TYPE_ON_BOOT || '').trim();
  if (campaignPurge && campaignPurge.toLowerCase() !== 'false') {
    console.warn(
      '[camps] PURGE_ALL_CAMPS_ON_BOOT skipped — PURGE_CAMPS_BY_CAMPAIGN_TYPE_ON_BOOT is also set',
    );
    return;
  }
  await runOneShotBootJob({
    envFlag: 'PURGE_ALL_CAMPS_ON_BOOT',
    forceEnv: 'PURGE_ALL_CAMPS_ON_BOOT_FORCE',
    lockId: 'purge_all_camps:v1',
    job: 'purge_all_camps',
    run: async () => {
      const { purgeAllCamps } = await import('./utils/purgeAllCamps.js');
      return purgeAllCamps({ actorId: 'boot:PURGE_ALL_CAMPS_ON_BOOT' });
    },
  });
}

/**
 * Legacy soft-delete boot purge by Division/Therapy (campaignType).
 * Not invoked from main() — production MOM cleanup uses hard delete via
 * maybeHardDeleteCampsByCampaignTypeOnBoot() and PURGE_CAMPS_BY_CAMPAIGN_TYPE_ON_BOOT.
 */
async function maybePurgeCampsByCampaignTypeOnBoot() {
  const raw = String(process.env.PURGE_CAMPS_BY_CAMPAIGN_TYPE_ON_BOOT || '').trim();
  if (!raw || raw.toLowerCase() === 'false') return;
  const {
    parseCampaignTypesEnv,
    purgeCampsByCampaignTypes,
  } = await import('./utils/purgeAllCamps.js');
  const campaignTypes = parseCampaignTypesEnv(raw);
  if (!campaignTypes.length) return;
  const result = await purgeCampsByCampaignTypes(campaignTypes, {
    actorId: 'boot:PURGE_CAMPS_BY_CAMPAIGN_TYPE_ON_BOOT',
  });
  console.warn(
    `[camps] PURGE_CAMPS_BY_CAMPAIGN_TYPE_ON_BOOT=${campaignTypes.join(',')} — soft-deleted:`,
    result,
  );
  console.warn('[camps] Clear PURGE_CAMPS_BY_CAMPAIGN_TYPE_ON_BOOT after this deploy');
}

/** One-shot soft-delete of duplicate Asset One rows that share a serial number.
 * Runs once automatically after deploy (completion lock), unless disabled.
 * Force again: DEDUPE_ASSET_SERIALS_ON_BOOT=true
 * Disable: DEDUPE_ASSET_SERIALS_ON_BOOT=false
 * Preview: DEDUPE_ASSET_SERIALS_ON_BOOT_DRY_RUN=true
 */
async function maybeDedupeAssetSerialsOnBoot() {
  const flag = String(process.env.DEDUPE_ASSET_SERIALS_ON_BOOT || 'auto').trim().toLowerCase();
  if (flag === 'false' || flag === '0' || flag === 'off') return;

  const dryRun = String(process.env.DEDUPE_ASSET_SERIALS_ON_BOOT_DRY_RUN || '').toLowerCase() === 'true';
  const force = flag === 'true';
  const lockId = 'dedupe_asset_serials:v1';

  const { loadCollection, upsertDocument } = await import('./store/persistence.js');
  const locks = await loadCollection('system_boot_locks');
  const existing = locks.find((row) => String(row._id) === lockId) || null;
  if (!force && !dryRun && existing?.status === 'completed') {
    return;
  }

  if (!dryRun) {
    await upsertDocument('system_boot_locks', {
      _id: lockId,
      ...(existing || {}),
      job: 'dedupe_asset_serials',
      status: 'running',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  try {
    const { dedupeAssetsBySerialNumber } = await import('./utils/dedupeAssetsBySerial.js');
    const result = await dedupeAssetsBySerialNumber({
      actorId: 'boot:DEDUPE_ASSET_SERIALS_ON_BOOT',
      dryRun,
    });
    console.warn(
      `[assets] serial dedupe ${dryRun ? 'dry-run' : 'complete'}:`,
      result,
    );

    if (!dryRun) {
      await upsertDocument('system_boot_locks', {
        _id: lockId,
        job: 'dedupe_asset_serials',
        status: 'completed',
        completedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...result,
      });
      if (force) {
        console.warn('[assets] Clear DEDUPE_ASSET_SERIALS_ON_BOOT after this deploy');
      }
    } else {
      console.warn('[assets] Dry-run only — no assets deleted, completion lock not set');
    }
  } catch (err) {
    if (!dryRun) {
      await upsertDocument('system_boot_locks', {
        _id: lockId,
        job: 'dedupe_asset_serials',
        status: 'failed',
        error: String(err?.message || err),
        updatedAt: new Date().toISOString(),
      });
    }
    console.error('[assets] serial dedupe failed:', err.message);
  }
}

/**
 * One-shot normalization of every active Asset One lifecycle stage to Available.
 * Force once: SET_ALL_ASSETS_AVAILABLE_ON_BOOT=true
 * Preview only: SET_ALL_ASSETS_AVAILABLE_ON_BOOT_DRY_RUN=true
 */
async function maybeSetAllAssetsAvailableOnBoot() {
  const flag = String(process.env.SET_ALL_ASSETS_AVAILABLE_ON_BOOT || '').trim().toLowerCase();
  if (!flag || flag === 'false' || flag === '0' || flag === 'off') return;

  const dryRun = String(process.env.SET_ALL_ASSETS_AVAILABLE_ON_BOOT_DRY_RUN || '').toLowerCase() === 'true';
  const lockId = 'set_all_assets_available:v1';

  const { loadCollection, upsertDocument } = await import('./store/persistence.js');
  const locks = await loadCollection('system_boot_locks');
  const existing = locks.find((row) => String(row._id) === lockId) || null;
  if (!dryRun && existing?.status === 'completed') return;

  if (!dryRun) {
    await upsertDocument('system_boot_locks', {
      _id: lockId,
      ...(existing || {}),
      job: 'set_all_assets_available',
      status: 'running',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  try {
    const { setAllAssetsAvailable } = await import('./utils/setAllAssetsAvailable.js');
    const result = await setAllAssetsAvailable({
      actorId: 'boot:SET_ALL_ASSETS_AVAILABLE_ON_BOOT',
      dryRun,
    });
    console.warn(`[assets] set-all-available ${dryRun ? 'dry-run' : 'complete'}:`, result);

    if (!dryRun) {
      await upsertDocument('system_boot_locks', {
        _id: lockId,
        job: 'set_all_assets_available',
        status: 'completed',
        completedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...result,
      });
      console.warn('[assets] Clear SET_ALL_ASSETS_AVAILABLE_ON_BOOT after this deploy');
    } else {
      console.warn('[assets] Dry-run only — no asset lifecycle stages changed');
    }
  } catch (err) {
    if (!dryRun) {
      await upsertDocument('system_boot_locks', {
        _id: lockId,
        job: 'set_all_assets_available',
        status: 'failed',
        error: String(err?.message || err),
        updatedAt: new Date().toISOString(),
      });
    }
    console.error('[assets] set-all-available failed:', err.message);
  }
}

/**
 * One-shot permanent delete of Camp One camps by Division/Therapy (campaignType).
 * Exact match only (trim + case fold) — e.g. MOM matches "MOM"/" mom " but not "MOM Camp".
 * Example: PURGE_CAMPS_BY_CAMPAIGN_TYPE_ON_BOOT=MOM
 * Dry-run: PURGE_CAMPS_BY_CAMPAIGN_TYPE_ON_BOOT_DRY_RUN=true
 */
async function maybeHardDeleteCampsByCampaignTypeOnBoot() {
  const { maybeHardDeleteCampsByCampaignTypeOnBoot: runHardDeleteCampsByCampaignTypeOnBoot } =
    await import('./utils/hardDeleteCampsByCampaignTypeOnBoot.js');
  await runHardDeleteCampsByCampaignTypeOnBoot();
}

async function maybeReseedGeoOnBoot() {
  if (String(process.env.RESEED_GEO_ON_BOOT || '').toLowerCase() !== 'true') return;
  const result = await forceReseedGeoMasters();
  console.warn('[geo] RESEED_GEO_ON_BOOT=true — masters reloaded:', result.counts);
  console.warn('[geo] Set RESEED_GEO_ON_BOOT=false after this deploy');
}

async function main() {
  if (env.isProd) {
    if (String(process.env.RESET_ALL_DATA_ON_BOOT || '').toLowerCase() === 'true') {
      throw new Error('[config] RESET_ALL_DATA_ON_BOOT is not allowed in production');
    }
    if (env.bootstrapAdminReset) {
      throw new Error('[config] BOOTSTRAP_ADMIN_RESET is not allowed in production');
    }
  }
  await connectDb();
  const db = getDbInfo();
  console.log(`[api] Persistence: ${db.mode}${db.useMongoose ? ' (MongoDB)' : ' (local JSON — not for production)'}`);
  await maybeHardDeleteCampsByCampaignTypeOnBoot();
  await maybeDedupeAssetSerialsOnBoot();
  await maybeSetAllAssetsAvailableOnBoot();
  try {
    const { maybeCanonicalizeDieticianSpellingOnBoot } = await import(
      './utils/canonicalizeDieticianSpelling.js'
    );
    await maybeCanonicalizeDieticianSpellingOnBoot();
  } catch (err) {
    console.error('[spelling] Dietician boot canonicalize failed:', err.message);
  }
  try {
    const {
      maybeRecomputeCampDuplicateKeysOnBoot,
      maybeRefreshDocumentTemplateDatePlaceholdersOnBoot,
      maybeBackfillExistingCampBusinessLogicOnBoot,
      maybeCorrectRoundedOvertimeOnBoot,
      maybeCorrectStuckOvertimeOnBoot,
      maybeRestoreLostHcwsOnBoot,
    } = await import('./utils/applyRulesToExistingDataOnBoot.js');
    await maybeRecomputeCampDuplicateKeysOnBoot();
    await maybeRefreshDocumentTemplateDatePlaceholdersOnBoot();
    await maybeBackfillExistingCampBusinessLogicOnBoot();
    await maybeCorrectRoundedOvertimeOnBoot();
    await maybeCorrectStuckOvertimeOnBoot();
    await maybeRestoreLostHcwsOnBoot();
  } catch (err) {
    console.error('[rules-boot] existing-data rules apply failed:', err.message);
  }
  // Finish master-name corrections that stopped between the master save and its linked records.
  import('./modules/masters/masterRename.js')
    .then(({ resumePendingRenameJobs }) => resumePendingRenameJobs())
    .then((n) => { if (n) console.log(`[master-rename] finished ${n} linked record(s) left from an earlier stop`); })
    .catch((err) => console.error('[master-rename] resume failed:', err.message));
  ensureUploadDirs();
  try {
    const { getR2Env, describeR2Config } = await import('./storage/r2Env.js');
    const { probeObjectStore } = await import('./storage/objectStore.js');
    const cfg = getR2Env();
    const summary = describeR2Config(cfg);
    if (cfg.enabled) {
      const probe = await probeObjectStore({ force: true });
      if (probe.ok) {
        console.log(
          `[storage] Cloudflare R2 ready bucket=${summary.bucket} host=${summary.endpointHost}`,
        );
        try {
          const { probeObjectStoreWrite } = await import('./storage/objectStore.js');
          const write = await probeObjectStoreWrite({ force: true });
          if (write.ok) {
            console.log(`[storage] Cloudflare R2 write probe ok key=${write.probeKey}`);
          } else {
            console.error(`[storage] Cloudflare R2 write probe failed: ${write.reason}`);
            if (cfg.required || env.r2Required) {
              throw new Error(`R2_REQUIRED but write probe failed: ${write.reason}`);
            }
          }
        } catch (writeErr) {
          if (cfg.required || env.r2Required) throw writeErr;
          console.error('[storage] Cloudflare R2 write probe error:', writeErr.message);
        }
      } else {
        console.error(`[storage] Cloudflare R2 probe failed: ${probe.reason}`);
        if (cfg.required || env.r2Required) {
          throw new Error(`R2_REQUIRED but HeadBucket failed: ${probe.reason}`);
        }
      }
    } else if (env.isProd) {
      if (cfg.credentialProblem) {
        console.error(`[storage] ${cfg.credentialProblem}`);
      } else {
        console.warn(
          `[storage] R2 not enabled — uploads use ephemeral disk only. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET (tylo-one-files). missing=${summary.missing.join(',') || 'none'} accessKeyIdLength=${summary.accessKeyIdLength}`,
        );
      }
    }
  } catch (err) {
    if (env.r2Required) throw err;
    console.error('[storage] R2 boot check failed:', err.message);
  }
  await hydrateEmailIngestState();
  await maybeFreshStart();
  await maybePurgeAllCampsOnBoot();
  await ensureSeed();
  try {
    const { ensureListIndexes } = await import('./store/persistence.js');
    const idx = await ensureListIndexes();
    if (idx?.skipped) {
      console.log('[db] list indexes skipped (non-mongo)');
    } else if (idx?.failed?.length) {
      console.error(
        '[db] REQUIRED list indexes failed:',
        idx.failed.map((f) => `${f.collection}.${f.index}`).join(', '),
      );
      if (env.isProd && String(process.env.INDEX_ENSURE_STRICT || 'true').toLowerCase() !== 'false') {
        throw new Error(
          `List index ensure failed (${idx.failed.length}). Fix Mongo indexes or set INDEX_ENSURE_STRICT=false to boot degraded.`,
        );
      }
      console.warn('[db] continuing with degraded index status — /ready will report not_ready in production');
    } else if (idx?.results?.length) {
      console.log('[db] list indexes ensured');
    }
    for (const r of idx?.results || []) {
      if (!r.ok && r.blocking === false) {
        console.error(`[db] Index NOT enforced: ${r.collection}.${r.index} — ${r.error}`);
      }
    }
    if (idx?.notEnforced?.some((r) => r.index === 'uniq_campId')) {
      console.error(
        '[camp-id] Camp ID uniqueness is NOT enforced by the database. Run: node scripts/camp-id-integrity-migrate.mjs --dedupe',
      );
    }
  } catch (err) {
    console.error('[db] ensureListIndexes failed:', err.message);
    try {
      const { markListIndexesFailed } = await import('./store/persistence.js');
      markListIndexesFailed(err.message);
    } catch {
      /* ignore */
    }
    if (env.isProd && String(process.env.INDEX_ENSURE_STRICT || 'true').toLowerCase() !== 'false') {
      throw err;
    }
  }
  try {
    const {
      promoteDueAssignedCampsToExecution,
      repairCancelledClosureCampsToFinancial,
    } = await import('./modules/campOps/campOps.lifecycle.js');
    const promoted = await promoteDueAssignedCampsToExecution();
    const repaired = await repairCancelledClosureCampsToFinancial();
    if (promoted || repaired) {
      console.log(`[camp-ops] boot promote/repair done`);
    }
  } catch (err) {
    console.error('[camp-ops] boot promote/repair failed:', err.message);
  }
  await maybeReseedGeoOnBoot();
  try {
    const pinHeal = await healOrphanPinDistrictLinks();
    if (pinHeal.healed) {
      console.warn(`[geo] Healed ${pinHeal.healed} PIN row(s) with orphan district links`);
    }
  } catch (err) {
    console.error('[geo] PIN orphan heal failed:', err.message);
  }
  const app = createApp();
  const server = app.listen(env.port, () => {
    console.log(`[api] TYLO One listening on http://localhost:${env.port}`);
    const m = process.memoryUsage();
    console.warn(
      `[memory] boot rss=${(m.rss / 1024 / 1024).toFixed(1)}MB heap=${(m.heapUsed / 1024 / 1024).toFixed(1)}MB`
    );
    import('./utils/memory.js')
      .then(({ startMemoryWatch }) => startMemoryWatch({ intervalMs: 180_000, rssWarnMb: 400 }))
      .catch(() => {});
    import('./jobs/heavyJobQueue.js')
      .then(async ({ ensureHeavyJobPump }) => {
        try {
          const { registerCollection } = await import('./store/persistence.js');
          registerCollection('heavy_jobs');
        } catch {
          /* ignore */
        }
        ensureHeavyJobPump();
        console.log('[heavy-queue] pump started on web process');
      })
      .catch((err) => console.warn('[heavy-queue] pump failed to start:', err?.message || err));
    import('./modules/whatsapp/engine/pump.js')
      .then(({ startWhatsAppPump }) => {
        if (startWhatsAppPump()) console.log('[whatsapp] outbox/webhook pump started on web process');
      })
      .catch((err) => console.warn('[whatsapp] pump failed to start:', err?.message || err));
    import('./modules/emailCenter/emailCenter.service.js')
      .then(async ({ ensureEmailCenterDefaults, ensureEmailQueuePump }) => {
        await ensureEmailCenterDefaults();
        ensureEmailQueuePump();
        console.log('[email-center] queue pump started on web process');
      })
      .catch((err) => console.warn('[email-center] failed to start:', err?.message || err));
    import('./modules/emailCenter/systemAlerts.js')
      .then(({ startSystemAlerts }) => startSystemAlerts())
      .catch((err) => console.warn('[system-alert] failed to start:', err?.message || err));
    import('./modules/clientMis/clientMis.sender.js')
      .then(({ startClientMisSender }) => startClientMisSender())
      .catch((err) => console.error('[client-mis] failed to start:', err?.message || err));
    import('./modules/imports/streaming/tempUpload.js')
      .then(({ cleanupStaleImportTemps }) => {
        cleanupStaleImportTemps();
        const t = setInterval(() => cleanupStaleImportTemps(), 30 * 60 * 1000);
        if (typeof t.unref === 'function') t.unref();
      })
      .catch(() => {});
    import('./modules/finance/purgeStaleCommercialDrafts.js')
      .then(({ purgeStaleCommercialDrafts }) => {
        const run = () =>
          purgeStaleCommercialDrafts()
            .then((r) => {
              if (r.warned || r.deleted) {
                console.warn(
                  `[finance] stale draft purge: scanned=${r.scanned} warned=${r.warned} deleted=${r.deleted}`,
                );
              }
            })
            .catch((err) => console.error('[finance] stale draft purge failed:', err.message));
        run();
        // Every 6 hours — drafts are purged after 30 days idle; warn ~2 days prior.
        const t = setInterval(run, 6 * 60 * 60 * 1000);
        if (typeof t.unref === 'function') t.unref();
      })
      .catch(() => {});
    import('./modules/retention/ninetyDayArchive.js')
      .then(({ runNinetyDayArchive }) => {
        const run = () =>
          runNinetyDayArchive()
            .then((r) => {
              if (r.warned || r.archived) {
                console.warn(
                  `[retention] 90-day archive: scanned=${r.scanned} warned=${r.warned} archived=${r.archived}`,
                );
              }
            })
            .catch((err) => console.error('[retention] 90-day archive failed:', err.message));
        run();
        const t = setInterval(run, 6 * 60 * 60 * 1000);
        if (typeof t.unref === 'function') t.unref();
      })
      .catch(() => {});
    import('./modules/buzz/buzzQuarterlyCleanup.js')
      .then(({ startBuzzQuarterlyCleanup }) => startBuzzQuarterlyCleanup())
      .catch((err) => console.warn('[buzz] quarterly clean-up failed to start:', err?.message || err));
    import('./storage/media/coldStorageJob.js')
      .then(({ runFileColdStorageJob }) => {
        const run = () =>
          runFileColdStorageJob()
            .then((r) => {
              if (r.archived || r.errors || r.thumbsRemoved) {
                console.warn(
                  `[media] cold storage: scanned=${r.scanned} archived=${r.archived} errors=${r.errors} thumbsRemoved=${r.thumbsRemoved}`,
                );
              }
            })
            .catch((err) => console.error('[media] cold storage job failed:', err.message));
        run();
        const t = setInterval(run, 6 * 60 * 60 * 1000);
        if (typeof t.unref === 'function') t.unref();
      })
      .catch(() => {});
    import('./storage/media/mediaQueue.js')
      .then(({ requeueStuckMediaJobs }) => {
        const run = () =>
          requeueStuckMediaJobs({ olderThanMs: 60_000, limit: 50 })
            .then((r) => {
              if (r.enqueued) {
                console.warn(
                  `[media] requeue stuck R2 puts: enqueued=${r.enqueued} skipped=${r.skipped}`,
                );
              }
            })
            .catch((err) => console.error('[media] requeue stuck failed:', err.message));
        // After boot settle, then hourly — in-memory queue is lost on restart.
        setTimeout(run, 15_000);
        const t = setInterval(run, 60 * 60 * 1000);
        if (typeof t.unref === 'function') t.unref();
      })
      .catch(() => {});
    import('./modules/users/rmSweeps.js')
      .then(({ runRmSweeps }) => {
        const run = () =>
          runRmSweeps()
            .then((r) => {
              if (r.unsigned.notified || r.info.notified || r.links.notified || r.monthly.sent) {
                console.warn(
                  `[rm-sweeps] unsigned=${r.unsigned.notified} info=${r.info.notified} links=${r.links.notified} monthly=${r.monthly.sent}`,
                );
              }
            })
            .catch((err) => console.error('[rm-sweeps] failed:', err.message));
        setTimeout(run, 20_000);
        const t = setInterval(run, 60 * 60 * 1000);
        if (typeof t.unref === 'function') t.unref();
      })
      .catch(() => {});
    import('./modules/campOps/campOps.monitoringDigest.js')
      .then(({ runCampMonitoringDigest }) => {
        const run = () =>
          runCampMonitoringDigest()
            .then((r) => {
              if (r.skipped) return;
              console.warn(
                `[camp-monitoring-digest] date=${r.date} queued=${r.queued} recipients=${r.recipients} attention=${r.attentionCount}`,
              );
            })
            .catch((err) => console.error('[camp-monitoring-digest] failed:', err.message));
        setTimeout(run, 45_000);
        const t = setInterval(run, 60 * 60 * 1000);
        if (typeof t.unref === 'function') t.unref();
      })
      .catch(() => {});
    import('./modules/weather/weatherAlerts.js')
      .then(({ startWeatherSweep }) => startWeatherSweep())
      .catch((err) => console.warn('[weather] failed to start:', err?.message || err));
    import('./modules/campOps/campWhatsAppAlerts.js')
      .then(({ startCampWhatsAppAlerts }) => startCampWhatsAppAlerts())
      .catch((err) => console.warn('[camp-whatsapp] failed to start:', err?.message || err));
    import('./modules/campOps/campOneMessages.js')
      .then(async ({ startCampOneMessages }) => {
        if (!startCampOneMessages()) return;
        (await import('./modules/campOps/campClosedMessages.js')).startCampClosedMessages();
        (await import('./modules/campOps/campOneReplies.js')).startCampOneReplies();
        (await import('./modules/campOps/campFeedbackMessages.js')).startCampFeedback();
      })
      .catch((err) => console.warn('[camp-one] failed to start:', err?.message || err));
    import('./modules/campOps/campCoordinatorAlerts.js')
      .then(({ startCoordinatorAlerts }) => startCoordinatorAlerts())
      .catch((err) => console.warn('[coordinator-alerts] failed to start:', err?.message || err));
    import('./modules/greetings/birthdayGreetings.js')
      .then(({ startBirthdayGreetings }) => startBirthdayGreetings())
      .catch((err) => console.warn('[birthday] failed to start:', err?.message || err));
    import('./modules/notifications/notificationArchive.js')
      .then(({ archiveExpiredNotifications }) => {
        const run = () =>
          archiveExpiredNotifications({ limit: 1000 })
            .then((r) => {
              if (r.archived) {
                console.warn(
                  `[notifications] 7-day TTL archive: scanned=${r.scanned} archived=${r.archived}`,
                );
              }
            })
            .catch((err) => console.error('[notifications] 7-day TTL archive failed:', err.message));
        run();
        const t = setInterval(run, 6 * 60 * 60 * 1000);
        if (typeof t.unref === 'function') t.unref();
      })
      .catch(() => {});
  });
  // Restarts (every deploy) let requests in progress finish, then close the database.
  installGracefulShutdown(server, {
    onClose: async () => {
      const { disconnectDb } = await import('./config/db.js');
      await disconnectDb();
    },
  });
}

main().catch((err) => {
  console.error('Failed to start API', err);
  process.exit(1);
});
