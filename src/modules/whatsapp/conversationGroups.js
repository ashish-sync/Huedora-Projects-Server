/**
 * Sorts conversations into Health Care Workers, clients, Tylo's own team and unknown numbers,
 * by looking the number up in Tylo One's records. A group a colleague chose is never changed here.
 */
import { Contact } from '../contacts/contact.model.js';
import { User } from '../users/user.model.js';
import { CONVERSATION_GROUPS, WA_COLLECTIONS } from './whatsapp.constants.js';
import { findMany, updateById } from './whatsapp.atomic.js';
import { normalizePhone } from './phone.js';

/** Records change (a new HCW, a new colleague), so everyone is looked up again this often. */
const SORT_ALL_EVERY_MS = 10 * 60_000;
const ACTIVE = { lastMessageAt: { $ne: null } };
const AUTOMATIC = { groupSetBy: null };

let nextFullSortAt = 0;

/** A field can hold more than one number, separated by a comma or slash. */
const numbersIn = (value) => String(value || '').split(/[,;/]+/).map((n) => normalizePhone(n)).filter(Boolean);

async function readKnownNumbers() {
  const known = { internal: new Set(), hcw: new Set(), client: new Set() };
  const add = (group, ...values) => values.flatMap(numbersIn).forEach((n) => known[group].add(n));
  // Loaded here because the camp module itself uses the WhatsApp module.
  const { campNumbers } = await import('../campOps/campWhatsAppGroups.js');
  const [users, contacts, camps] = await Promise.all([
    User.find({ isDeleted: false, isActive: true }).select('phone whatsappPhone'),
    Contact.find({ isDeleted: false, contactCategory: { $in: ['Healthcare Worker', 'Client'] } }).select('contact mobile contactCategory providerEmployees'),
    campNumbers(),
  ]);
  for (const u of users) add('internal', u.phone, u.whatsappPhone);
  for (const c of contacts) {
    add(c.contactCategory === 'Client' ? 'client' : 'hcw', c.contact, c.mobile);
    add('hcw', ...(c.providerEmployees || []).map((e) => e?.mobile));
  }
  add('hcw', ...camps.hcw);
  add('client', ...camps.client);
  return known;
}

/** Internal first, then HCW, then client. The role noted from a camp reply helps when WhatsApp hides the number. */
export function groupOf({ phoneE164 = '', role = '' }, known) {
  for (const group of ['internal', 'hcw', 'client']) if (phoneE164 && known[group].has(phoneE164)) return group;
  if (/^health ?care worker/i.test(role)) return 'hcw';
  if (/^(client|field person|doctor)/i.test(role)) return 'client';
  return 'unknown';
}

async function sortWhere(filter) {
  const { data: rows } = await findMany(WA_COLLECTIONS.CONVERSATIONS, { ...ACTIVE, ...filter }, { limit: null, withTotal: false });
  const automatic = rows.filter((c) => !c.groupSetBy);
  if (!automatic.length) return 0;
  const ids = [...new Set(automatic.map((c) => c.waContactId))];
  const [known, contacts] = await Promise.all([
    readKnownNumbers(),
    findMany(WA_COLLECTIONS.CONTACTS, { _id: { $in: ids } }, { limit: null, withTotal: false }),
  ]);
  const phones = new Map(contacts.data.map((c) => [c._id, c.phoneE164 || '']));
  let changed = 0;
  for (const c of automatic) {
    const group = groupOf({ phoneE164: phones.get(c.waContactId), role: c.knownAs?.role }, known);
    // Not when a colleague chose a group while we were looking.
    if (group !== c.group && await updateById(WA_COLLECTIONS.CONVERSATIONS, c._id, { set: { group } }, AUTOMATIC)) changed += 1;
  }
  return changed;
}

/** New conversations at once; everyone again every ten minutes. Returns how many changed group. */
export async function sortConversations(now = Date.now()) {
  if (now < nextFullSortAt) return sortWhere({ group: null });
  const changed = await sortWhere({});
  nextFullSortAt = now + SORT_ALL_EVERY_MS;
  return changed;
}

/** `group` empty = sort this person automatically again. */
export async function setConversationGroup(conversationId, group, actorId) {
  if (group && !CONVERSATION_GROUPS.includes(group)) throw new Error(`Unknown group ${group}`);
  if (group) return updateById(WA_COLLECTIONS.CONVERSATIONS, conversationId, { set: { group, groupSetBy: actorId || 'user' } });
  await updateById(WA_COLLECTIONS.CONVERSATIONS, conversationId, { set: { group: null, groupSetBy: null } });
  await sortWhere({ _id: String(conversationId) });
  return null;
}

/** One group's conversations. Unknown includes anyone not sorted yet, so nobody is missing. */
export function groupFilter(group) {
  if (!CONVERSATION_GROUPS.includes(group)) return {};
  return { group: group === 'unknown' ? { $nin: CONVERSATION_GROUPS.filter((g) => g !== 'unknown') } : group };
}
