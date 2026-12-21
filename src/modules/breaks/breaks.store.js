/**
 * Break Monitoring data. Small collections, never mixed with existing records:
 * - break_devices: one approved PC per employee (_id = user id)
 * - break_days: one document per employee per day, holding all their breaks (_id = date:user id)
 * - break_marks: absent, leave or holiday, for one person or everyone (_id = date:user id, or date:all)
 * - break_slots: exactly three documents, each free or held by one break
 * Every change is one atomic database step, so several server processes cannot disagree.
 */
import { getMongoDb, getPersistenceMode, mongoCollectionName } from '../../store/persistence.js';
import { findById, findMany, findOneWhere, insertIfAbsent, transition, updateById } from '../whatsapp/whatsapp.atomic.js';
import { User } from '../users/user.model.js';
import { CONTACT_MS, EVERYONE, MAX_ON_BREAK, SILENT_MS, datesBetween, dayId, isOpen, istDate, shiftTimes, shiftsOpenNow } from './breaks.rules.js';

export const DEVICES = 'break_devices';
export const DAYS = 'break_days';
export const SLOTS = 'break_slots';
export const MARKS = 'break_marks';
export const SETTINGS = 'break_settings';
const KEEP_DAYS = 365;

const all = async (name, filter = {}) => (await findMany(name, filter, { limit: null, withTotal: false })).data;

export const listDevices = () => all(DEVICES, { active: true });
/** Ids start with the date: read the months the range touches, then keep the exact dates. */
async function between(name, from, to) {
  const months = [...new Set(datesBetween(from, to).map((date) => date.slice(0, 7)))];
  const docs = await all(name, { _id: new RegExp(`^(${months.join('|')})-`) });
  return docs.filter((d) => d._id.slice(0, 10) >= from && d._id.slice(0, 10) <= to);
}
export const listDays = (from, to = from) => between(DAYS, from, to);
export const listMarks = async (from, to = from) => (await between(MARKS, from, to)).filter((m) => m.mark);
const listSlots = () => all(SLOTS);

async function claimSlot(breakId, now) {
  const claim = () => transition(SLOTS, { holder: 'free' }, { set: { holder: breakId } });
  const slot = await claim();
  if (slot) return true;
  const slots = await listSlots();
  if (slots.length < MAX_ON_BREAK) {
    for (let i = 1; i <= MAX_ON_BREAK; i += 1) await insertIfAbsent(SLOTS, { _id: `slot-${i}`, holder: 'free' });
  }
  await freeStaleSlots(now);
  return Boolean(await claim());
}

const freeSlot = (breakId) => transition(SLOTS, { holder: breakId }, { set: { holder: 'free' } });

/** Frees slots whose break has ended, whose shift is over, or whose PC went silent. */
export async function freeStaleSlots(now) {
  // Slots are read first: a break is always saved before it takes a slot.
  for (const { holder } of await listSlots()) {
    if (holder === 'free') continue;
    const id = holder.split(':').slice(0, 2).join(':');
    const day = await findById(DAYS, id);
    if (!day || day.openId !== holder || now >= day.to) {
      await freeSlot(holder);
      continue;
    }
    const device = await findById(DEVICES, day.userId);
    const seenAt = device?.active ? device.lastSeenAt || 0 : 0;
    if (device?.asleep || now - seenAt < SILENT_MS) continue;
    await updateById(DAYS, id, { set: { lostAt: Math.max(day.openAt, seenAt) } }, { openId: holder });
    await freeSlot(holder);
  }
}

async function openBreak(day, at, now) {
  const lastEnd = day.breaks.at(-1)?.endAt || 0;
  const openAt = Math.max(at, day.from, day.startedAt, lastEnd);
  // Locked before the shift began: the next check-in opens the break once it has.
  if (openAt >= day.to || openAt > now) return;
  const openId = `${day._id}:${openAt}`;
  const opened = await updateById(
    DAYS,
    day._id,
    { set: { openId, openAt, registered: false, lostAt: 0, ackedLock: false } },
    { openId: 'none' },
  );
  if (opened && (await claimSlot(openId, now))) {
    const kept = await updateById(DAYS, day._id, { set: { registered: true } }, { openId });
    if (!kept) await freeSlot(openId);
  }
}

async function closeBreak(day, at, reason) {
  const endAt = Math.max(day.openAt, Math.min(at, day.to));
  await updateById(
    DAYS,
    day._id,
    {
      set: { openId: 'none', openAt: 0, registered: false, lostAt: 0 },
      push: { breaks: { startAt: day.openAt, endAt, registered: day.registered, reason } },
    },
    { openId: day.openId },
  );
  await freeSlot(day.openId);
}

/** Makes one person's day match what their PC reported at `at`. Safe to repeat. */
async function applyState(userId, state, at, now) {
  const day = await findById(DAYS, dayId(istDate(at), userId));
  if (!day) return;
  if (state !== 'locked') {
    if (isOpen(day)) await closeBreak(day, at, state === 'off' ? 'signed_off' : 'unlocked');
    return;
  }
  if (!isOpen(day)) {
    if (at < day.to) await openBreak(day, at, now);
    return;
  }
  // The PC was silent, lost its slot, and is back still locked: try for a slot again.
  if (day.lostAt) {
    const registered = await claimSlot(day.openId, now);
    const kept = await updateById(DAYS, day._id, { set: { lostAt: 0, registered } }, { openId: day.openId });
    if (!kept) await freeSlot(day.openId);
  }
}

/**
 * A message from a PC. `changes` holds lock changes it has not had confirmed, each with how long ago
 * it happened, so the PC's own clock is never used. `seq` goes up with every change; older ones are skipped.
 */
export async function recordReport(device, { run, seq, state, changes, asleep }, now) {
  const isNew = (n) => device.run !== run || n > device.seq;
  const fresh = changes.filter((c) => isNew(c.seq) && c.seq <= seq).sort((a, b) => a.seq - b.seq);
  for (const change of fresh) {
    if (change.state === 'unlocked') await startUsualDay(device._id, now - change.ago);
    await applyState(device._id, change.state, now - change.ago, now);
  }
  const last = fresh.at(-1);
  const stateAt = last ? now - last.ago : device.run === run ? device.stateAt : now;
  const saved = await updateById(
    DEVICES,
    device._id,
    { set: { run, seq, state, stateAt, asleep, lastSeenAt: now } },
    { active: true, $or: [{ run: { $ne: run } }, { seq: { $lte: seq } }] },
  );
  // Every check-in repeats the current state, so a missed step repairs itself.
  if (saved && state === 'locked' && now >= stateAt) {
    const day = await findById(DAYS, dayId(istDate(now), device._id));
    if (day && now >= day.from && now < day.to && (!isOpen(day) || day.lostAt)) {
      await applyState(device._id, 'locked', isOpen(day) ? now : Math.max(stateAt, day.from, day.startedAt), now);
    }
  }
}

export async function startDay({ userId, shift, now }) {
  const date = istDate(now);
  const { inserted } = await insertIfAbsent(DAYS, {
    _id: dayId(date, userId),
    userId,
    shift,
    ...shiftTimes(date, shift),
    startedAt: now,
    greeted: false,
    breaks: [],
    openId: 'none',
    openAt: 0,
    registered: false,
    lostAt: 0,
    ackedLock: false,
    ackedLimit: false,
  });
  return inserted;
}

/** Starts the day by itself with the shift set in Access Control, when someone unlocks their PC or opens TYLO ONE. */
export async function startUsualDay(userId, now) {
  const open = shiftsOpenNow(now);
  if (!open.length || (await findDay(userId, now)) || (await isOfficeHoliday(now))) return;
  const { shift } = (await User.findOne({ _id: userId, isDeleted: false })) || {};
  if (open.some((s) => s.id === shift)) await startDay({ userId, shift, now });
}

/** An admin set someone's shift: correct today if it is still running, or start it if they are already at their PC. */
export async function applyUsualShift(userId, shift, now) {
  if (!shiftsOpenNow(now).some((s) => s.id === shift)) return;
  const day = await findDay(userId, now);
  if (day) {
    if (now < day.to) await changeShift({ userId, shift, now });
    return;
  }
  const device = await findDevice(userId);
  if (device?.state === 'unlocked' && now - device.lastSeenAt < CONTACT_MS) await startUsualDay(userId, now);
}

/** True once a day, for the first visit after the day started by itself. */
export const takeGreeting = async (userId, now) =>
  Boolean(await updateById(DAYS, dayId(istDate(now), userId), { set: { greeted: true } }, { greeted: false }));

export const isOfficeHoliday = async (now) => Boolean((await findById(MARKS, dayId(istDate(now), EVERYONE)))?.mark);

/** An empty `mark` clears it. */
export async function setMark({ date, userId, mark }) {
  const { inserted, doc } = await insertIfAbsent(MARKS, { _id: dayId(date, userId), userId, mark });
  if (!inserted) await updateById(MARKS, doc._id, { set: { mark } });
}

/** Moves today to another shift. Breaks already recorded stay. */
export const changeShift = ({ userId, shift, now }) =>
  updateById(DAYS, dayId(istDate(now), userId), { set: { shift, ...shiftTimes(istDate(now), shift) } });

export const findDay = (userId, now) => findById(DAYS, dayId(istDate(now), userId));
export const findDevice = (userId) => findOneWhere(DEVICES, { _id: String(userId), active: true });

/** Approves a PC for a person, or replaces their PC. The old PC's key stops working once the new one joins. */
export async function approveDevice({ userId, pcName, codeHash, codeUntil }) {
  const set = { active: true, pcName, codeHash, codeUntil };
  const { inserted } = await insertIfAbsent(DEVICES, {
    _id: userId, keyHash: '', run: '', seq: 0, state: 'off', stateAt: 0, asleep: false, lastSeenAt: 0, ...set,
  });
  if (!inserted) await updateById(DEVICES, userId, { set });
}

/** Swaps a one-time code for a key. Returns the device, or null when the code is wrong, used or old. */
export const redeemCode = ({ codeHash, keyHash, now }) =>
  transition(
    DEVICES,
    { codeHash, active: true, codeUntil: { $gt: now } },
    { set: { codeHash: '', keyHash, run: '', seq: 0, state: 'off', stateAt: now, asleep: false, lastSeenAt: now } },
  );

export async function removeDevice(userId, now) {
  const device = await updateById(DEVICES, userId, { set: { active: false, keyHash: '', codeHash: '', state: 'off' } }, { active: true });
  if (device) await applyState(userId, 'off', now, now);
  return device;
}

export const acknowledge = (userId, alert, now) =>
  updateById(DAYS, dayId(istDate(now), userId), { set: alert === 'over_limit' ? { ackedLimit: true } : { ackedLock: true } });

export async function readOfficeIps() {
  return (await findById(SETTINGS, 'main'))?.officeIps || [];
}

export async function saveOfficeIps(officeIps) {
  const { inserted } = await insertIfAbsent(SETTINGS, { _id: 'main', officeIps });
  if (!inserted) await updateById(SETTINGS, 'main', { set: { officeIps } });
}

let purgedOn = '';
/** Once a day, removes break history older than a year. */
export async function purgeOldDays(now) {
  const today = istDate(now);
  if (purgedOn === today || getPersistenceMode() !== 'mongo') return;
  purgedOn = today;
  const cutoff = istDate(now - KEEP_DAYS * 86_400_000);
  for (const name of [DAYS, MARKS]) {
    await getMongoDb().collection(mongoCollectionName(name)).deleteMany({ _id: { $lt: cutoff } });
  }
}
