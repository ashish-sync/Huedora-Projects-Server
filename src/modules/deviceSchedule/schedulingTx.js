import fs from 'fs';
import path from 'path';
import { runAtomic } from '../../store/runAtomic.js';
import {
  getDataDirectory,
  getMongoDb,
  getPersistenceMode,
  mongoCollectionName,
} from '../../store/persistence.js';
import { requireMongoTransactionsForScheduling } from './deviceSchedule.config.js';
import { AppError } from '../../utils/helpers.js';
import { Asset } from '../assets/asset.model.js';

/**
 * Cross-process mutex for file-mode scheduling tests / local multi-process.
 * Mongo mode relies on genuine transactions instead.
 */
async function withFileScheduleMutex(fn) {
  if (getPersistenceMode() !== 'file') return fn();
  const lockPath = path.join(getDataDirectory(), '.device-schedule.lock');
  const started = Date.now();
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (Date.now() - started > 20000) {
        const timeout = new Error('Device schedule file lock timeout');
        timeout.code = 'SCHEDULE_LOCK_TIMEOUT';
        throw timeout;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 + Math.floor(Math.random() * 30)));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Single entry for Device Scheduling + Camp coordinator writes.
 * Never opens a nested transaction — callers pass work into one prepare.
 * Production fail-closed without genuine Mongo transactions for allocate/confirm.
 * Release / terminal paths may set allowFallback so camp cancel still works when
 * the cluster rejects replica-set transactions.
 *
 * @param {(ctx: { mode: string, session: any }) => Promise<object>} prepare
 * @param {{ allowFallback?: boolean }} [options]
 */
export async function runSchedulingAtomic(prepare, options = {}) {
  const allowFallback = options.allowFallback === true;
  const preferTransaction = requireMongoTransactionsForScheduling();
  try {
    return await withFileScheduleMutex(async () => {
      // Dev/test may allow file-mode atomic rollback when TX is not required.
      if (!preferTransaction) {
        return runAtomic(prepare, { requireTransaction: false });
      }
      try {
        return await runAtomic(prepare, { requireTransaction: true });
      } catch (err) {
        // Release / terminal callers may degrade when Mongo rejects replica-set TX.
        if (allowFallback && err?.code === 'SCHEDULE_TX_REQUIRED') {
          return runAtomic(prepare, { requireTransaction: false });
        }
        throw err;
      }
    });
  } catch (err) {
    if (err?.code === 'SCHEDULE_TX_REQUIRED') {
      throw new AppError(
        err.message || 'Device scheduling requires MongoDB transactions',
        503,
        'SCHEDULE_TX_REQUIRED',
      );
    }
    throw err;
  }
}

/**
 * CAS read for scheduleVersion — uses the active Mongo session when present
 * so Camp + Device coordinator work stays on one snapshot.
 */
export async function findAssetForScheduleCas(assetId, session = null) {
  if (session && getPersistenceMode() === 'mongo') {
    const db = getMongoDb();
    if (db) {
      const col = db.collection(mongoCollectionName('assets'));
      const row = await col.findOne(
        { _id: assetId, isDeleted: { $ne: true } },
        { session },
      );
      if (row) return row;
      const asString = await col.findOne(
        { _id: String(assetId), isDeleted: { $ne: true } },
        { session },
      );
      if (asString) return asString;
    }
  }
  return Asset.findOne({ _id: assetId, isDeleted: false });
}
