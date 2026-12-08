import { nextSequence } from '../../utils/counters.js';

/** Keep in sync with agreements/tyloCertification.js */
const TYLO_TRAINING_CERTIFICATE_TYPE = 'TYLO_TRAINING_CERTIFICATE';

export const CERTIFICATE_ID_RE = /^TC-TRAIN-\d{4}-\d{5}$/i;

/** IST calendar year for TC-TRAIN-{YYYY}-##### minting. */
export function istCalendarYear(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
  }).formatToParts(date);
  const year = Number(parts.find((p) => p.type === 'year')?.value);
  return Number.isFinite(year) ? year : date.getUTCFullYear();
}

export function normalizeCertificateId(value = '') {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

export function normalizeRecipientName(value = '') {
  return String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function isTyloTrainingCertificateType(type) {
  return String(type || '').trim().toUpperCase() === TYLO_TRAINING_CERTIFICATE_TYPE;
}

/**
 * Mint TC-TRAIN-{YYYY}-{#####} (5 digits). Idempotent when certificateId already set.
 * Persists via agreement.save when available.
 */
export async function ensureTrainingCertificateId(agreement = {}) {
  if (!isTyloTrainingCertificateType(agreement?.type)) return agreement;
  if (normalizeCertificateId(agreement.certificateId)) return agreement;

  const year = istCalendarYear(
    agreement.completedAt ? new Date(agreement.completedAt) : new Date(),
  );
  const certificateId = await nextSequence(
    `tyloTrainingCertificate.${year}`,
    `TC-TRAIN-${year}`,
    { digits: 5 },
  );

  agreement.certificateId = certificateId;
  agreement.certificateIssuedAt = agreement.completedAt || new Date().toISOString();
  if (!String(agreement.certificateProgram || '').trim()) {
    agreement.certificateProgram = String(agreement.title || '').trim();
  }

  if (typeof agreement.save === 'function') {
    await agreement.save();
  }
  return agreement;
}

export function formatProofIssuedDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(d);
  const day = parts.find((p) => p.type === 'day')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const year = parts.find((p) => p.type === 'year')?.value;
  if (!day || !month || !year) return '';
  return `${day}-${month}-${year}`;
}
