/** Calls from the Windows helper. It signs in with the PC's own key, never as a person. */
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { AppError, asyncHandler } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { hash, isAtOffice, newSecret, requireDevice, requireEnabled, requireOffice } from './breaks.access.js';
import { recordReport, redeemCode } from './breaks.store.js';

const router = Router();
router.use(requireEnabled);

const limit = (max, windowMs) => rateLimit({
  windowMs, max, standardHeaders: true, legacyHeaders: false,
  message: { error: { message: 'Too many requests. Try again later.', code: 'RATE_LIMIT' } },
});

router.post('/join', limit(30, 15 * 60_000), requireOffice, asyncHandler(async (req, res) => {
  const code = String(req.body?.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const secret = newSecret();
  const device = code ? await redeemCode({ codeHash: hash(code), keyHash: hash(secret), now: Date.now() }) : null;
  if (!device) throw new AppError('This code is wrong, already used or more than a day old', 400, 'INVALID_CODE');
  await writeAudit({ actorType: 'SYSTEM', action: 'BREAKS.DEVICE_JOIN', entityType: 'BreakMonitoring', entityId: device._id, message: `PC "${device.pcName}" joined`, module: 'access', ip: req.ip });
  res.json({ data: { key: `${device._id}.${secret}` } });
}));

const state = z.enum(['locked', 'unlocked', 'off']);
const report = z.object({
  run: z.string().min(1).max(64),
  seq: z.number().int().min(1),
  state,
  asleep: z.boolean().default(false),
  changes: z.array(z.object({ seq: z.number().int().min(1), state, ago: z.number().min(0).max(7 * 86_400_000) })).max(200).default([]),
});

router.post('/report', limit(1500, 60_000), requireDevice, asyncHandler(async (req, res) => {
  const body = report.safeParse(req.body);
  if (!body.success) throw new AppError('Invalid report', 400, 'VALIDATION_ERROR');
  // A laptop used away from the office is ignored, not counted.
  const counted = await isAtOffice(req);
  if (counted) await recordReport(req.device, body.data, Date.now());
  res.json({ data: { ok: true } });
}));

export default router;
