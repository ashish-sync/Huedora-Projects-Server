/** Keep in sync with agreements/tyloCertification.js */
const TYLO_TRAINING_CERTIFICATE_TYPE = 'TYLO_TRAINING_CERTIFICATE';

/** Document One Training Certificate ID = CRT-###### (same as agreementNumber). */
export const CERTIFICATE_ID_RE = /^CRT-\d{6,}$/i;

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
 * Bind Certificate ID to the Document One number (CRT-######).
 * Idempotent when certificateId already set. No separate TC-TRAIN sequence.
 */
export async function ensureTrainingCertificateId(agreement = {}) {
  if (!isTyloTrainingCertificateType(agreement?.type)) return agreement;
  if (normalizeCertificateId(agreement.certificateId)) return agreement;

  const fromNumber = normalizeCertificateId(agreement.agreementNumber);
  if (!CERTIFICATE_ID_RE.test(fromNumber)) return agreement;

  agreement.certificateId = fromNumber;
  agreement.certificateIssuedAt =
    agreement.certificateIssuedAt ||
    agreement.completedAt ||
    new Date().toISOString();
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
