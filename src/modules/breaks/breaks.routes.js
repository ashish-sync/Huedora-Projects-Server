import { Router } from 'express';
import { z } from 'zod';
import { authenticate, hasPermission, requireAdmin, requireSuperAdmin, userIsSuperAdmin } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../config/constants.js';
import { AppError, asyncHandler } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { sendMultiSheetExcel } from '../../utils/excelExport.js';
import { MAX_EXPORT_ROWS } from '../../utils/spreadsheetLimits.js';
import { User } from '../users/user.model.js';
import { hash, isAtOffice, isEnabled, newCode, officeIps, requireEnabled, requireOffice, setOfficeIp } from './breaks.access.js';
import {
  DAILY_LIMIT_MS, EVERYONE, MARK_TYPES, MAX_ON_BREAK, datesBetween, dayId, describe, istDate, shiftLabel, shiftsOpenNow,
} from './breaks.rules.js';
import { attendance, exportSheets, summaryOf } from './breaks.report.js';
import {
  acknowledge, approveDevice, findDay, findDevice, freeStaleSlots, listDays, listDevices, purgeOldDays, removeDevice, setMark, startUsualDay, takeGreeting,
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

/** Starts the day if it is due, and says once whether Zen should say good morning. Only with an approved PC, at the office. */
async function greetingFor(req, now) {
  if (!shiftsOpenNow(now).length) return null;
  const device = await findDevice(req.user._id);
  if (!device?.keyHash || !(await isAtOffice(req))) return null;
  await startUsualDay(device._id, now);
  const day = await findDay(device._id, now);
  return day && now < day.to && (await takeGreeting(device._id, now)) ? { shift: shiftLabel(day.shift) } : null;
}

router.get('/me', send(async (req) => ({
  enabled: true,
  canManage: hasPermission(req, PERMISSIONS.ALL),
  greeting: await greetingFor(req, Date.now()),
})));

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

const MAX_MARK_DAYS = 92;
const MAX_RANGE_DAYS = 366;
/** A real date: 31 February would otherwise quietly become 3 March. */
const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value || '') && datesBetween(value, value)[0] === value;

function rangeOf({ from, to }) {
  if (!isDate(from) || !isDate(to)) throw new AppError('Choose a From and To date', 400, 'VALIDATION_ERROR');
  if (to < from) throw new AppError('The To date must be on or after the From date', 400, 'VALIDATION_ERROR');
  if (datesBetween(from, to).length > MAX_RANGE_DAYS) throw new AppError('Choose one year or less', 400, 'VALIDATION_ERROR');
  return [from, to];
}

const LEVEL = { not_registered: 0, on_break: 1, no_contact: 2, not_started: 3, working: 4, signed_off: 5, shift_over: 6, away: 7, absent: 8, leave: 9, holiday: 10 };

router.get('/board', send(async (req) => {
  const now = Date.now();
  const today = istDate(now);
  const date = isDate(req.query.date) ? req.query.date : today;
  const isToday = date === today;
  if (isToday) {
    await freeStaleSlots(now);
    purgeOldDays(now).catch((err) => console.error('[breaks] purge failed:', err.message));
  }
  const { people, holidays } = await attendance(date, date, now);
  const rows = people
    .filter((p) => p.dates.length)
    .map((p) => describe({ device: p.device, usualShift: p.usualShift, ...p.dates[0], name: p.name, now }))
    .sort((a, b) => b.alerts.length - a.alerts.length || LEVEL[a.status] - LEVEL[b.status] || a.name.localeCompare(b.name));
  return {
    now, date, isToday, maxOnBreak: MAX_ON_BREAK, limitMs: DAILY_LIMIT_MS,
    isHoliday: holidays.length > 0,
    onBreak: rows.filter((r) => r.status === 'on_break').length,
    rows,
  };
}));

router.get('/summary', send(async (req) => {
  const now = Date.now();
  const { people, holidays } = await attendance(...rangeOf(req.query), now);
  return { holidays, limitMs: DAILY_LIMIT_MS, rows: people.map((p) => summaryOf(p, now)) };
}));

router.get('/export', asyncHandler(async (req, res) => {
  const now = Date.now();
  const [from, to] = rangeOf(req.query);
  const { people, holidays } = await attendance(from, to, now);
  const sheets = exportSheets(people, holidays, now);
  if (sheets.some((sheet) => sheet.rows.length > MAX_EXPORT_ROWS)) throw new AppError('This is too much for one file. Choose fewer days.', 400, 'EXPORT_TOO_LARGE');
  await audit(req, 'BREAKS.EXPORT', null, `Exported ${from} to ${to}`);
  sendMultiSheetExcel(res, `Break_Monitoring_${from}_to_${to}.xlsx`, sheets);
}));

const markInput = z.object({
  userId: z.string().min(1),
  mark: z.enum([...MARK_TYPES, 'none']),
  from: z.string().refine(isDate, 'Choose a valid date'),
  to: z.string().refine(isDate, 'Choose a valid date'),
});

/** Marks someone absent, on leave or on holiday, or everyone on holiday. Days with recorded work are left alone. */
router.put('/marks', send(async (req) => {
  const { userId, mark, from, to } = parse(markInput, req.body);
  const forAll = userId === EVERYONE;
  if (forAll && !['holiday', 'none'].includes(mark)) throw new AppError('Only a holiday can be set for everyone', 400, 'VALIDATION_ERROR');
  if (!forAll && !(await User.findOne({ _id: userId, isDeleted: false }))) throw new AppError('Choose an active employee', 400, 'VALIDATION_ERROR');
  if (to < from) throw new AppError('The To date must be on or after the From date', 400, 'VALIDATION_ERROR');
  const dates = datesBetween(from, to);
  if (dates.length > MAX_MARK_DAYS) throw new AppError(`Choose ${MAX_MARK_DAYS} days or fewer`, 400, 'VALIDATION_ERROR');
  const worked = new Set(forAll || mark === 'none' ? [] : (await listDays(from, to)).filter((d) => d.userId === userId).map((d) => d._id));
  const free = dates.filter((date) => !worked.has(dayId(date, userId)));
  if (!free.length) throw new AppError('This person worked then, so there is nothing to mark', 400, 'ALREADY_WORKED');
  for (const date of free) await setMark({ date, userId, mark: mark === 'none' ? '' : mark });
  await audit(req, 'BREAKS.MARK', forAll ? null : userId, `${mark === 'none' ? 'Mark cleared' : `Marked ${mark}`}${forAll ? ' for everyone' : ''}: ${from} to ${to}`);
  return { marked: free.length, skipped: dates.length - free.length };
}));

router.post('/acknowledge', send(async (req) => {
  const { userId, alert } = parse(z.object({ userId: z.string().min(1), alert: z.enum(['over_limit', 'not_registered']) }), req.body);
  if (!(await acknowledge(userId, alert, Date.now()))) throw new AppError('This alert is no longer active', 404, 'NOT_FOUND');
  await audit(req, 'BREAKS.ALERT_ACKNOWLEDGE', userId, alert === 'over_limit' ? 'Over 1 hour' : 'Locked, not registered');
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
