/**
 * Who may see a conversation: the same people who may see the camps it is about.
 * - Super Admin: everyone.
 * - Everyone else: Health Care Workers and clients of programmes assigned to them or to anyone reporting to
 *   them, at any level. A person in two teams' programmes is seen by both, with the whole conversation.
 * - A number in no assigned programme (unknown, a colleague): Super Admin, plus the colleague who wrote
 *   to them and the managers above.
 */
import { AppError } from '../../utils/helpers.js';
import { resolveTeamMemberIds } from '../users/userTeamScope.js';
import { waContactIdForHash } from './contacts.service.js';
import { getConversation } from './conversations.service.js';
import { getMessage } from './messages.service.js';
import { normalizePhone, phoneHash } from './phone.js';
import { WA_COLLECTIONS } from './whatsapp.constants.js';
import { distinctValues, findMany } from './whatsapp.atomic.js';

/** Camps change all day, and the inbox asks every few seconds, so the numbers are read again this often. */
const REFRESH_MS = 30_000;
let cached = null;
export function clearConversationAccess() {
  cached = null;
}

const contactIdsIn = (value) => String(value || '').split(/[,;/]+/).map((n) => normalizePhone(n)).filter(Boolean).map((e164) => waContactIdForHash(phoneHash(e164)));

// Loaded when needed because the camp module itself uses the WhatsApp module.
const camps = () => import('../campOps/campWhatsAppPeople.js');

async function readProgrammes() {
  const { programmePeople } = await camps();
  const { people, assigned } = await programmePeople();
  const programmesOf = new Map();
  const add = (id, programme) => {
    if (!programmesOf.has(id)) programmesOf.set(id, new Map());
    programmesOf.get(id).set([programme.clientId, programme.campaignType, programme.campaignName].join('\0'), programme);
  };
  for (const { numbers, programme } of people) for (const id of numbers.flatMap(contactIdsIn)) add(id, programme);
  // Someone who hides their number is known only by the camp message they answered.
  const { data } = await findMany(WA_COLLECTIONS.CONVERSATIONS, { programme: { $ne: null } }, { limit: null, withTotal: false });
  for (const c of data) add(c.waContactId, c.programme);
  return { programmesOf, assigned };
}

function programmes() {
  if (!cached || Date.now() - cached.at > REFRESH_MS) {
    const entry = { at: Date.now(), value: readProgrammes() };
    entry.value.catch(() => { if (cached === entry) cached = null; });
    cached = entry;
  }
  return cached.value;
}

/** @returns {Promise<{ sees: (waContactId) => boolean, mayMessage: (waContactId) => boolean, ids: string[] | null }>} ids null = everyone */
export async function conversationAccessFor(user) {
  const { isProgrammeIn, programmesFor } = await camps();
  const mine = await programmesFor(user);
  if (mine === null) return { ids: null, sees: () => true, mayMessage: () => true };
  const [{ programmesOf, assigned }, team] = await Promise.all([programmes(), resolveTeamMemberIds(user._id || user.id, { includeSelf: true })]);
  const inAny = (id, list) => [...(programmesOf.get(id)?.values() || [])].some((p) => isProgrammeIn(p, list));
  const written = await distinctValues(WA_COLLECTIONS.MESSAGES, 'waContactId', { createdBy: { $in: team }, direction: 'outbound' });
  const seen = new Set([
    ...[...programmesOf.keys()].filter((id) => inAny(id, mine)),
    ...written.filter((id) => !inAny(id, assigned)),
  ]);
  return {
    ids: [...seen],
    sees: (id) => seen.has(id),
    /** Anyone not in another team's programme. */
    mayMessage: (id) => seen.has(id) || !inAny(id, assigned),
  };
}

const hidden = () => new AppError('This conversation is not in your programs, or no longer exists', 404, 'NOT_FOUND');

/** Route guards. `req.waAccess` is this person's access. */
export async function loadAccess(req, _res, next) {
  try {
    req.waAccess = await conversationAccessFor(req.user);
    next();
  } catch (err) {
    next(err);
  }
}
const guard = (contactIdOf) => async (req, _res, next) => {
  try {
    const access = await conversationAccessFor(req.user);
    req.waAccess = access;
    if (access.ids && !access.sees(await contactIdOf(req.params.id))) throw hidden();
    next();
  } catch (err) {
    next(err);
  }
};
export const ownConversation = guard(async (id) => (await getConversation(id))?.waContactId);
export const ownMessage = guard(async (id) => (await getMessage(id))?.waContactId);
export const ownContact = guard((id) => id);

export function assertMayMessage(access, waContactId) {
  if (!access.mayMessage(waContactId)) {
    throw new AppError('This person is in another team’s program. Ask their coordinator or a Super Admin.', 403, 'OTHER_TEAM');
  }
}
