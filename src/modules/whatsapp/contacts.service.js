/**
 * WhatsApp identities, consent ledger and opt-out (ADR-007).
 * One whatsapp_contacts row per phone (keyed by HMAC phone hash); every consent change is
 * appended to whatsapp_consent_events and mirrored as a snapshot on the contact row.
 */
import crypto from 'crypto';
import { CONSENT_STATUS, PURPOSES, WA_COLLECTIONS } from './whatsapp.constants.js';
import { findById, findMany, findOneWhere, insertIfAbsent, updateById } from './whatsapp.atomic.js';
import { maskPhone, phoneHash } from './phone.js';

export function waContactIdForHash(hash) {
  return `wac_${hash.slice(0, 32)}`;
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
      _id,
      phoneE164,
      phoneHash: hash,
      displayName: String(displayName || '').slice(0, 120),
      profileName: '',
      contactId: contactId ? String(contactId) : null,
      firstSource: source,
      optedOut: false,
      optedOutAt: null,
      optOutSource: '',
      consents: {},
      lastInboundAt: null,
      erasedAt: null,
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

/** API projection: phone masked unless the viewer may see PII. */
export function presentWaContact(doc, { revealPii = false } = {}) {
  if (!doc) return null;
  return {
    id: doc._id,
    displayName: doc.displayName || doc.profileName || '',
    profileName: doc.profileName || '',
    phone: revealPii ? doc.phoneE164 || '' : '',
    phoneMasked: doc.phoneE164 ? maskPhone(doc.phoneE164) : '',
    contactId: doc.contactId || null,
    optedOut: Boolean(doc.optedOut),
    optedOutAt: doc.optedOutAt || null,
    consents: doc.consents || {},
    lastInboundAt: doc.lastInboundAt || null,
    erased: Boolean(doc.erasedAt),
  };
}
