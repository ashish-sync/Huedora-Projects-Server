/**
 * Who at Tylo hears about a WhatsApp reply. Every message Zen does not answer itself reaches:
 *   1. the colleague who wrote in this conversation in the last 24 hours, and
 *   2. the coordinators of the camp or client (Client Master, assigned users), else
 *   3. everyone who can manage WhatsApp Centre and see this conversation, else every Super Admin, so nothing is left unseen.
 * Only people who may open the conversation (whatsapp/conversationAccess.js) are alerted.
 * In-app alerts only; unread ones for the same conversation are combined.
 */
import { PERMISSIONS } from '../../config/constants.js';
import { formatWeekdayDate } from '../../utils/dateFormat.js';
import { formatDoctorName, toProperTitleCase } from '../../utils/textFormat.js';
import { notifyUser } from '../notifications/notifyEvent.js';
import { userHasAnyPermission } from '../../middleware/auth.js';
import { User } from '../users/user.model.js';
import { whatsapp } from '../whatsapp/index.js';
import { normalizePhone } from '../whatsapp/phone.js';
import { CampOpsCamp } from './campOps.model.js';
import { isCampSuperAdmin } from './campOps.auth.js';
import { resolveCoordinatorStakeholders } from './campOps.coordinatorNotify.js';
import { istTodayIso } from './istTime.js';

const DAY = 86_400_000;
/** Camps a reply can still be about. */
const WINDOW = { back: 7, ahead: 30 };
const QUOTE_MAX = 160;
const SELECT = 'campId clientId campaignType campaignName doctorName city campDate startTime status hcwName hcwContact fieldPersonName fieldPersonPhone contactPersons';

const text = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const day = (camp) => String(camp.campDate || '').slice(0, 10);

/**
 * A Health Care Worker or field person named on a recent or coming camp.
 * @returns {Promise<{ name: string, role: 'Health Care Worker' | 'field person', camps: object[] } | null>} nearest coming camp first
 */
export async function findCampContact(phoneE164, now = new Date()) {
  const phone = normalizePhone(phoneE164);
  if (!phone) return null;
  // Numbers are typed by hand, so allow spaces and dashes between the digits.
  const $regex = phone.slice(-10).split('').join('[\\s-]*');
  const today = istTodayIso(now);
  const at = (days) => new Date(Date.parse(`${today}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
  const rows = await CampOpsCamp.find({
    isDeleted: false,
    campDate: { $gte: at(-WINDOW.back), $lt: at(WINDOW.ahead + 1) },
    $or: ['hcwContact', 'fieldPersonPhone', 'contactPersons.phone'].map((field) => ({ [field]: { $regex } })),
  }).select(SELECT).limit(200).maxTime(8000);
  const has = (value) => String(value || '').split(/[,;/]+/).some((n) => normalizePhone(n) === phone);
  const all = rows.map((row) => (row.toObject ? row.toObject() : row));
  const worker = all.filter((c) => has(c.hcwContact));
  const field = all.filter((c) => has(c.fieldPersonPhone) || (c.contactPersons || []).some((p) => has(p?.phone)));
  const mine = worker.length ? worker : field;
  if (!mine.length) return null;
  const key = (c) => `${day(c)} ${c.startTime}`;
  const coming = mine.filter((c) => day(c) >= today).sort((a, b) => key(a).localeCompare(key(b)));
  const past = mine.filter((c) => day(c) < today).sort((a, b) => key(b).localeCompare(key(a)));
  const camps = [...coming, ...past];
  const person = (camps[0].contactPersons || []).find((p) => has(p?.phone));
  const name = worker.length ? camps[0].hcwName : (has(camps[0].fieldPersonPhone) && camps[0].fieldPersonName) || person?.name;
  return { name: toProperTitleCase(text(name)), role: worker.length ? 'Health Care Worker' : 'field person', camps };
}

/** The camp a person replied to, when they quoted one of our camp messages or pressed its button. */
export async function quotedCamp(contextWamid) {
  const message = await whatsapp.findByWamid(contextWamid);
  return message?.sourceModule === 'camp-one' ? findCamp(message.sourceRef) : null;
}

export function findCamp(id) {
  return id ? CampOpsCamp.findOne({ _id: id, isDeleted: false }).select(SELECT) : null;
}

async function teamFor({ conversationId, camp, clientIds, now }) {
  const waContactId = (await whatsapp.getConversation(conversationId))?.waContactId;
  const maySee = async (user) => (await whatsapp.conversationAccessFor(user)).sees(waContactId);
  const whoMaySee = async (users) => {
    const checked = await Promise.all(users.map(maySee));
    return users.filter((_, i) => checked[i]);
  };
  const ids = new Set();
  const colleagueId = await whatsapp.lastTeamSender(conversationId, new Date(now.getTime() - DAY).toISOString());
  const colleague = colleagueId && await User.findOne({ _id: colleagueId, isDeleted: false, isActive: true });
  if (colleague && await maySee(colleague)) ids.add(String(colleague._id));
  if (camp) {
    const { coordinators } = await resolveCoordinatorStakeholders(camp.clientId, camp);
    for (const user of coordinators) ids.add(String(user._id));
  }
  for (const clientId of camp ? [] : clientIds) {
    const { coordinators } = await resolveCoordinatorStakeholders(clientId);
    for (const user of await whoMaySee(coordinators)) ids.add(String(user._id));
  }
  if (ids.size) return [...ids];
  const users = await User.find({ isDeleted: false, isActive: true }).populate('roleIds');
  const managing = await whoMaySee(users.filter((user) => userHasAnyPermission(user, PERMISSIONS.WHATSAPP_MANAGE)));
  return (managing.length ? managing : users.filter((user) => isCampSuperAdmin(user))).map((user) => String(user._id));
}

/**
 * Alert the right people that someone is waiting. Returns how many were alerted.
 * @param {{ conversationId, name?, role?, phone?, message?, camp?, clientIds?, now? }} input
 */
export async function alertTeam({ conversationId, name, role = '', phone = '', message = '', camp = null, clientIds = [], now = new Date() }) {
  // A number that is on no camp or client record: the camp they answered says whose conversation it is.
  if (camp?.clientId && !phone) await whatsapp.saveProgramme(conversationId, camp);
  const team = await teamFor({ conversationId, camp, clientIds, now });
  if (!team.length) console.error('[whatsapp] nobody to alert about a reply: give someone WhatsApp Centre "manage" access');
  await whatsapp.markWaiting(conversationId, now.toISOString());
  const said = text(message);
  const doctor = camp && formatDoctorName(camp.doctorName);
  const body = [
    said && `"${said.length > QUOTE_MAX ? `${said.slice(0, QUOTE_MAX)}…` : said}"`,
    camp && `About ${doctor ? `Dr. ${doctor}` : 'the camp'}, ${formatWeekdayDate(day(camp))}.`,
    `Reply in WhatsApp Centre${phone ? ` or call ${phone}` : ''}.`,
  ].filter(Boolean).join(' ');
  for (const id of team) {
    await notifyUser(id, {
      type: 'WHATSAPP_CLIENT_WAITING',
      title: `${name || 'Someone'}${role ? ` (${role})` : ''} is waiting on WhatsApp`,
      body,
      entityType: 'whatsapp_conversation',
      entityId: conversationId,
      channel: 'IN_APP',
      emailStatus: 'SKIPPED',
      includeWatchers: false,
      module: 'camp',
    });
  }
  return team.length;
}
