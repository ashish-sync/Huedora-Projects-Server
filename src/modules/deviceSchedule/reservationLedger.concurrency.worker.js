/**
 * Child-process worker for multi-process lock races against a shared file data dir.
 * Invoked by reservationLedger.test.js — do not run directly in CI without payload env.
 */
import { configurePersistence } from '../../store/persistence.js';
import { createLockBatch } from './reservationLedger.js';

async function main() {
  const raw = process.env.DEVICE_SCHEDULE_WORKER_PAYLOAD || '';
  const payload = JSON.parse(raw);
  configurePersistence({ backend: 'file', dataDirectory: payload.dataDirectory });

  try {
    const result = await createLockBatch({
      campId: payload.campId,
      lines: [{ deviceMasterId: payload.deviceMasterId, assetId: payload.assetId }],
      startAt: payload.startAt,
      endAt: payload.endAt,
      clientRequestId: payload.clientRequestId,
      bookingHqId: payload.hqId,
      bookingCityId: payload.cityId,
      actor: { _id: `worker-${payload.label}`, email: `${payload.label}@tylo.test` },
    });
    process.stdout.write(JSON.stringify({
      ok: true,
      label: payload.label,
      batchId: result.batch?._id,
      idempotent: result.idempotent,
    }));
  } catch (err) {
    process.stdout.write(JSON.stringify({
      ok: false,
      label: payload.label,
      code: err?.code || null,
      message: err?.message || String(err),
    }));
    process.exitCode = 0;
  }
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({ ok: false, message: String(err) }));
  process.exitCode = 0;
});
