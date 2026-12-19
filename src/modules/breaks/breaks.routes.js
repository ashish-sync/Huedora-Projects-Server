import { Router } from 'express';
import { z } from 'zod';
import { authenticate, hasPermission, requireAdmin, requireSuperAdmin, userIsSuperAdmin } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../config/constants.js';
import { AppError, asyncHandler } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { User } from '../users/user.model.js';
import { hash, isAtOffice, isEnabled, newCode, officeIps, requireEnabled, requireOffice, setOfficeIp } from './breaks.access.js';
import { DAILY_LIMIT_MS, MAX_ON_BREAK, describe, istDate, shiftsOpenNow, suggestShift } from './breaks.rules.js';
import {
  acknowledge, approveDevice, changeShift, findDay, findDevice, freeStaleSlots, listDays, listDevices, purgeOldDays, removeDevice, startDay,
} from './breaks.store.js';

const CODE_LIFE_MS = 24 * 60 * 60_000;
const router = Router();

// While switched off this answers without touching the database.
router.get('/me', (_req, res, next) => (isEnabled() ? next() : res.json({ data: { enabled: false } })));
router.use(requireEnabled, authenticate);

const send = (handler) => asyncHandler(async (req, res) => res.json({ data: await handler(req) }));

function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw new AppError(result.error.issues[0]?.message || 'Check the details', 400, 'VALIDATION_ERROR');
  return result.data;
}

const audit = (req, action, userId, message) =>
  writeAudit({
    actorId: req.user._id, actorEmail: req.user.email, action, entityType: 'BreakMonitoring', entityId: userId, message, module: 'access',
    ip: req.ip, userAgent: req.headers['user-agent'], requestId: req.requestId,
  });

/** Shifts to offer this person now: they have an approved PC, are at the office and have not started today. */
async function shiftsToOffer(req, now) {
  const open = shiftsOpenNow(now);
  if (!open.length) return [];
  const device = await findDevice(req.user._id);
  if (!device?.keyHash || !(await isAtOffice(req))) return [];
  return (await findDay(String(req.user._id), now)) ? [] : open;
}

router.get('/me', send(async (req) => {
  const now = Date.now();
  const shifts = await shiftsToOffer(req, now);
  return {
    enabled: true,
    canManage: hasPermission(req, PERMISSIONS.ALL),
    shifts: shifts.map(({ id, label }) => ({ id, label })),
    suggested: shifts.length ? suggestShift(now) : null,
  };
}));

router.post('/start', requireOffice, send(async (req) => {
  const now = Date.now();
  const shift = String(req.body?.shift || '');
  const userId = String(req.user._id);
  if (await findDay(userId, now)) return { started: true };
  if (!(await shiftsToOffer(req, now)).some((s) => s.id === shift)) throw new AppError('This shift cannot be started now', 400, 'SHIFT_CLOSED');
  await startDay({ userId, shift, now });
  return { started: true };
}));

// Everything below is for admins.
router.use(requireAdmin);

/** Also answers away from the office, so a Super Admin can fix a changed office address. */
router.get('/office', send(async (req) => ({
  atOffice: await isAtOffice(req),
  ip: String(req.ip || '').replace(/^::ffff:/i, ''),
  officeIps: await officeIps(),
  canChange: userIsSuperAdmin(req.user),
})));

router.put('/office', requireSuperAdmin, send(async (req) => {
  const ip = await setOfficeIp(req.body?.ip);
  await audit(req, 'BREAKS.OFFICE_ADDRESS_UPDATE', null, `Office internet address set to ${ip}`);
  return { officeIps: [ip] };
}));

router.use(requireOffice);

async function namesOf(ids) {
  const users = ids.length ? await User.find({ _id: { $in: ids } }) : [];
  return new Map(users.map((u) => [String(u._id), u.fullName || u.email]));
}

const LEVEL = { not_registered: 0, on_break: 1, no_contact: 2, not_started: 3, working: 4, signed_off: 5, shift_over: 6, away: 7 };

router.get('/board', send(async (req) => {
  const now = Date.now();
  const today = istDate(now);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : today;
  const isToday = date === today;
  if (isToday) {
    await freeStaleSlots(now);
    purgeOldDays(now).catch((err) => console.error('[breaks] purge failed:', err.message));
  }
  const [devices, days] = await Promise.all([isToday ? listDevices() : [], listDays(date)]);
  const dayOf = new Map(days.map((d) => [d.userId, d]));
  const ids = [...new Set([...devices.map((d) => d._id), ...dayOf.keys()])];
  const names = await namesOf(ids);
  const deviceOf = new Map(devices.map((d) => [d._id, d]));
  const rows = ids
    .map((id) => describe({ device: deviceOf.get(id), day: dayOf.get(id), name: names.get(id) || 'Former employee', now }))
    .sort((a, b) => b.alerts.length - a.alerts.length || LEVEL[a.status] - LEVEL[b.status] || a.name.localeCompare(b.name));
  return {
    now, date, isToday, maxOnBreak: MAX_ON_BREAK, limitMs: DAILY_LIMIT_MS,
    shifts: isToday ? shiftsOpenNow(now).map(({ id, label }) => ({ id, label })) : [],
    onBreak: rows.filter((r) => r.status === 'on_break').length,
    rows,
  };
}));

router.post('/acknowledge', send(async (req) => {
  const { userId, alert } = parse(z.object({ userId: z.string().min(1), alert: z.enum(['over_limit', 'not_registered']) }), req.body);
  if (!(await acknowledge(userId, alert, Date.now()))) throw new AppError('This alert is no longer active', 404, 'NOT_FOUND');
  await audit(req, 'BREAKS.ALERT_ACKNOWLEDGE', userId, alert === 'over_limit' ? 'Over 1 hour' : 'Locked, not registered');
  return { ok: true };
}));

router.put('/shift', send(async (req) => {
  const now = Date.now();
  const { userId, shift } = parse(z.object({ userId: z.string().min(1), shift: z.string() }), req.body);
  const chosen = shiftsOpenNow(now).find((s) => s.id === shift);
  if (!chosen) throw new AppError('This shift is already over', 400, 'SHIFT_CLOSED');
  if (!(await changeShift({ userId, shift, now }))) throw new AppError('This person has not started a shift today', 404, 'NOT_FOUND');
  await audit(req, 'BREAKS.SHIFT_CHANGE', userId, `Shift changed to ${chosen.label}`);
  return { ok: true };
}));

router.get('/devices', send(async () => {
  const [devices, users] = await Promise.all([listDevices(), User.find({ isDeleted: false, isActive: true })]);
  const people = users.map((u) => ({ id: String(u._id), name: u.fullName || u.email })).sort((a, b) => a.name.localeCompare(b.name));
  const names = new Map(people.map((p) => [p.id, p.name]));
  return {
    people,
    devices: devices
      .map((d) => ({ userId: d._id, name: names.get(d._id) || 'Former employee', pcName: d.pcName, joined: Boolean(d.keyHash), lastSeenAt: d.lastSeenAt || null }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}));

const deviceInput = z.object({
  userId: z.string().min(1, 'Choose an employee'),
  pcName: z.string().trim().min(1, 'Enter a name for the PC').max(60),
});

router.post('/devices', send(async (req) => {
  const { userId, pcName } = parse(deviceInput, req.body);
  const user = await User.findOne({ _id: userId, isDeleted: false, isActive: true });
  if (!user) throw new AppError('Choose an active employee', 400, 'VALIDATION_ERROR');
  const code = newCode();
  await approveDevice({ userId: String(user._id), pcName, codeHash: hash(code), codeUntil: Date.now() + CODE_LIFE_MS });
  await audit(req, 'BREAKS.DEVICE_APPROVE', String(user._id), `Approved PC "${pcName}"`);
  return { code };
}));

router.delete('/devices/:userId', send(async (req) => {
  const device = await removeDevice(req.params.userId, Date.now());
  if (!device) throw new AppError('This PC was already removed', 404, 'NOT_FOUND');
  await audit(req, 'BREAKS.DEVICE_REMOVE', device._id, `Removed PC "${device.pcName}"`);
  return { ok: true };
}));

export default router;
