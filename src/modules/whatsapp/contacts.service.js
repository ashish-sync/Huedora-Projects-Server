/**
 * WhatsApp identities, consent ledger and opt-out (ADR-007).
 * One whatsapp_contacts row per phone (keyed by HMAC phone hash), or per Meta user ID while
 * someone with a WhatsApp username hides their number; every consent change is
 * appended to whatsapp_consent_events and mirrored as a snapshot on the contact row.
 */
import crypto from 'crypto';
import { CONSENT_STATUS, PURPOSES, WA_COLLECTIONS } from './whatsapp.constants.js';
import { findById, findMany, findOneWhere, insertIfAbsent, updateById } from './whatsapp.atomic.js';
import { maskPhone, phoneHash, userIdHash } from './phone.js';

export function waContactIdForHash(hash) {
  return `wac_${hash.slice(0, 32)}`;
}

function newContact(_id, hash, source) {
  return {
    _id,
    phoneHash: hash,
    displayName: '',
    profileName: '',
    contactId: null,
    firstSource: source,
    optedOut: false,
    optedOutAt: null,
    optOutSource: '',
    consents: {},
    lastInboundAt: null,
    erasedAt: null,
  };
}

/**
 * Find or create the WhatsApp identity for an E.164 number. Fills contactId / name when
 * newly known but never overwrites an existing link.
 */
export async function resolveWaContact({ phoneE164, displayName = '', contactId = null, source = 'external' }) {
  if (!phoneE164) throw new Error('resolveWaContact requires phoneE164');
  const hash = phoneHash(phoneE164);
  const _id = waContactIdForHash(hash);
  const { doc } = await insertIfAbsent(
    WA_COLLECTIONS.CONTACTS,
    {
      ...newContact(_id, hash, source),
      phoneE164,
      displayName: String(displayName || '').slice(0, 120),
      contactId: contactId ? String(contactId) : null,
    },
    { uniqueBy: ['phoneHash'] },
  );
  const set = {};
  if (contactId && !doc.contactId) set.contactId = String(contactId);
  if (displayName && !doc.displayName) set.displayName = String(displayName).slice(0, 120);
  if (!doc.phoneE164 && !doc.erasedAt) set.phoneE164 = phoneE164;
  if (Object.keys(set).length) return updateById(WA_COLLECTIONS.CONTACTS, doc._id, { set });
  return doc;
}

export function findWaContactByUserId(userId) {
  if (!userId) return null;
  return findOneWhere(WA_COLLECTIONS.CONTACTS, { userId });
}

/** Remember which Meta user ID belongs to a number, so they are known even if they hide it later. */
export async function linkUserId(contact, userId) {
  if (!userId || !contact || contact.userId === userId) return contact;
  const other = await findWaContactByUserId(userId);
  if (other && other._id !== contact._id) {
    const hidden = !other.phoneE164;
    await updateById(WA_COLLECTIONS.CONTACTS, other._id, {
      set: hidden ? { mergedInto: contact._id } : {}, unset: ['userId'],
    });
    if (hidden && other.optedOut && !contact.optedOut) {
      await recordOptOut({ waContactId: contact._id, source: 'number_shared', reason: 'Opted out before sharing their number' });
    }
  }
  return updateById(WA_COLLECTIONS.CONTACTS, contact._id, { set: { userId } });
}

/** Who wrote to us: by number when Meta gives one, otherwise by Meta's user ID. */
export async function resolveInboundContact({ phoneE164 = '', userId = '' }) {
  if (phoneE164) return linkUserId(await resolveWaContact({ phoneE164, source: 'inbound' }), userId);
  const known = await findWaContactByUserId(userId);
  if (known) return known;
  const hash = userIdHash(userId);
  const { doc } = await insertIfAbsent(
    WA_COLLECTIONS.CONTACTS,
    { ...newContact(waContactIdForHash(hash), hash, 'inbound'), phoneE164: null, userId },
    { uniqueBy: ['phoneHash'] },
  );
  return doc;
}

/**
 * Meta gives a new user ID when someone changes their number. The old number stops being theirs,
 * so only a contact without a number moves to the new ID. An opt-out always follows the person.
 */
export async function changeUserId({ from, to }) {
  const contact = await findWaContactByUserId(from);
  if (!contact) return;
  if (!contact.phoneE164) {
    await updateById(WA_COLLECTIONS.CONTACTS, contact._id, { set: { userId: to } });
    return;
  }
  await updateById(WA_COLLECTIONS.CONTACTS, contact._id, { unset: ['userId'] });
  if (!contact.optedOut) return;
  const next = await resolveInboundContact({ userId: to });
  if (!next.optedOut) await recordOptOut({ waContactId: next._id, source: 'number_changed', reason: 'Opted out before changing their number' });
}

export function getWaContact(id) {
  return findById(WA_COLLECTIONS.CONTACTS, id);
}

export function findWaContactByPhone(phoneE164) {
  if (!phoneE164) return null;
  return findOneWhere(WA_COLLECTIONS.CONTACTS, { phoneHash: phoneHash(phoneE164) });
}

async function appendConsentEvent(event) {
  const at = new Date().toISOString();
  const doc = {
    _id: `wce_${crypto.randomBytes(12).toString('hex')}`,
    at,
    ...event,
  };
  await insertIfAbsent(WA_COLLECTIONS.CONSENT_EVENTS, doc);
  return doc;
}

/**
 * Record consent granted/withdrawn for one purpose.
 * @param {{ waContactId, purpose, status, basis?, source, evidence?, actor? }} input
 */
export async function recordConsent({ waContactId, purpose, status, basis = '', source, evidence = '', actor = null }) {
  if (!PURPOSES.includes(purpose)) throw new Error(`Unknown purpose ${purpose}`);
  if (![CONSENT_STATUS.GRANTED, CONSENT_STATUS.WITHDRAWN].includes(status)) {
    throw new Error(`Unknown consent status ${status}`);
  }
  const event = await appendConsentEvent({
    waContactId,
    type: 'consent',
    purpose,
    status,
    basis: String(basis || '').slice(0, 60),
    source: String(source || '').slice(0, 60),
    evidence: String(evidence || '').slice(0, 500),
    actorId: actor?.id || null,
  });
  return updateById(WA_COLLECTIONS.CONTACTS, waContactId, {
    set: {
      [`consents.${purpose}`]: {
        status,
        basis: event.basis,
        source: event.source,
        at: event.at,
        eventId: event._id,
        actorId: event.actorId,
      },
    },
  });
}

/** Withdraw consent for all business-initiated messages (STOP keyword, admin, Meta 131050). */
export async function recordOptOut({ waContactId, source, reason = '', actor = null, purposeOnly = null }) {
  if (purposeOnly) {
    return recordConsent({ waContactId, purpose: purposeOnly, status: CONSENT_STATUS.WITHDRAWN, source, evidence: reason, actor });
  }
  const event = await appendConsentEvent({
    waContactId,
    type: 'opt_out',
    purpose: 'all',
    status: CONSENT_STATUS.WITHDRAWN,
    source: String(source || '').slice(0, 60),
    evidence: String(reason || '').slice(0, 500),
    actorId: actor?.id || null,
  });
  return updateById(WA_COLLECTIONS.CONTACTS, waContactId, {
    set: { optedOut: true, optedOutAt: event.at, optOutSource: event.source },
  });
}

export async function recordOptIn({ waContactId, source, reason = '', actor = null }) {
  const event = await appendConsentEvent({
    waContactId,
    type: 'opt_in',
    purpose: 'all',
    status: CONSENT_STATUS.GRANTED,
    source: String(source || '').slice(0, 60),
    evidence: String(reason || '').slice(0, 500),
    actorId: actor?.id || null,
  });
  return updateById(WA_COLLECTIONS.CONTACTS, waContactId, {
    set: { optedOut: false, optedOutAt: null, optOutSource: '', optedInAt: event.at },
  });
}

export async function listConsentEvents(waContactId, { limit = 50 } = {}) {
  const { data } = await findMany(
    WA_COLLECTIONS.CONSENT_EVENTS,
    { waContactId },
    { sort: { at: -1 }, limit, withTotal: false },
  );
  return data;
}

/** Masked number for screens and logs. */
export function contactPhoneLabel(contact) {
  if (contact?.phoneE164) return maskPhone(contact.phoneE164);
  return contact?.userId || contact?.mergedInto ? 'Number hidden' : '';
}

/** API projection: phone masked unless the viewer may see PII. */
export function presentWaContact(doc, { revealPii = false } = {}) {
  if (!doc) return null;
  return {
    id: doc._id,
    displayName: doc.displayName || doc.profileName || '',
    profileName: doc.profileName || '',
    phone: revealPii ? doc.phoneE164 || '' : '',
    phoneMasked: contactPhoneLabel(doc),
    contactId: doc.contactId || null,
    optedOut: Boolean(doc.optedOut),
    optedOutAt: doc.optedOutAt || null,
    consents: doc.consents || {},
    lastInboundAt: doc.lastInboundAt || null,
    erased: Boolean(doc.erasedAt),
  };
}
