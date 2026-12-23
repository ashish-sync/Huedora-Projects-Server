/**
 * Phone number normalisation, masking and pseudonymous hashing (ADR-007).
 * WhatsApp identities are E.164 without '+' on the wire (e.g. 919876543210).
 */
import crypto from 'crypto';
import { getWhatsAppConfig, isProduction } from './whatsapp.config.js';

const DEV_PEPPER = 'tylo-dev-only-whatsapp-pepper';

/**
 * Normalise to E.164 digits (no '+').
 * - 10 digits starting 6-9 → India (+91) mobile.
 * - leading 0 + 10 digits → India.
 * - '+' or 00 prefix → international, kept as given.
 * - 91 + 10 digits → India.
 * Returns '' when the input cannot be a valid WhatsApp number.
 */
export function normalizePhone(raw, { defaultCountryCode = '91' } = {}) {
  if (raw == null) return '';
  let s = String(raw).trim();
  if (!s) return '';
  const hasPlus = s.startsWith('+');
  s = s.replace(/[\s\-().]/g, '');
  if (s.startsWith('+')) s = s.slice(1);
  else if (s.startsWith('00')) s = s.slice(2);
  if (!/^\d+$/.test(s)) return '';

  if (!hasPlus) {
    if (s.length === 11 && s.startsWith('0')) s = s.slice(1);
    if (s.length === 10) {
      if (defaultCountryCode === '91' && !/^[6-9]/.test(s)) return '';
      s = `${defaultCountryCode}${s}`;
    }
  }

  // E.164 max 15 digits; shortest real WhatsApp numbers are ~8 digits incl. country code.
  if (s.length < 8 || s.length > 15) return '';
  if (s.startsWith('0')) return '';
  if (s.startsWith('91') && s.length === 12 && !/^91[6-9]/.test(s)) return '';
  if (s.startsWith('91') && s.length !== 12) return '';
  return s;
}

export function isValidPhone(raw, opts) {
  return Boolean(normalizePhone(raw, opts));
}

/** "+91 98•••••210" style mask. Keeps country code, first 2 and last 3 national digits. */
export function maskPhone(e164) {
  const s = String(e164 || '').replace(/\D/g, '');
  if (!s) return '';
  const cc = s.startsWith('91') && s.length === 12 ? '91' : s.slice(0, Math.max(1, s.length - 10));
  const national = s.slice(cc.length);
  if (national.length <= 5) return `+${cc} ${'•'.repeat(national.length)}`;
  const head = national.slice(0, 2);
  const tail = national.slice(-3);
  return `+${cc} ${head}${'•'.repeat(national.length - 5)}${tail}`;
}

export function formatPhone(e164) {
  const s = String(e164 || '').replace(/\D/g, '');
  if (s.startsWith('91') && s.length === 12) return `+91 ${s.slice(2, 7)} ${s.slice(7)}`;
  return s ? `+${s}` : '';
}

function pepper() {
  const configured = getWhatsAppConfig().piiPepper;
  if (configured) return configured;
  if (isProduction()) {
    throw new Error('[whatsapp] WHATSAPP_PII_PEPPER must be set in production');
  }
  return DEV_PEPPER;
}

/** HMAC-SHA256(pepper, e164) hex — stable pseudonymous key, survives erasure. */
export function phoneHash(e164) {
  const s = String(e164 || '').replace(/\D/g, '');
  if (!s) throw new Error('phoneHash requires a phone number');
  return crypto.createHmac('sha256', pepper()).update(s).digest('hex');
}

/** Key for a person known only by Meta's user ID, because WhatsApp hides their number. */
export function userIdHash(userId) {
  if (!userId) throw new Error('userIdHash requires a user ID');
  return crypto.createHmac('sha256', pepper()).update(`user:${userId}`).digest('hex');
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}
