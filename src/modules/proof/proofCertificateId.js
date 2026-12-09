/** Keep in sync with agreements/tyloCertification.js */
const TYLO_TRAINING_CERTIFICATE_TYPE = 'TYLO_TRAINING_CERTIFICATE';

/** Document One Training Certificate ID = CRT-###### (same as agreementNumber). */
export const CERTIFICATE_ID_RE = /^CRT-\d{6,}$/i;

export function normalizeCertificateId(value = '') {
  const raw = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/^#+/, '');
  const match = raw.match(/CRT-\d{6,}/);
  return match ? match[0] : raw;
}

export function normalizeRecipientName(value = '') {
  return String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Names accepted for PROOF: directory party name, receiver signer, and the
 * printed "THIS CERTIFIES THAT" line on Training Certificates (may be shorter).
 */
export function collectProofRecipientNames(agreement = {}) {
  const names = new Set();
  const add = (value) => {
    const n = normalizeRecipientName(value);
    if (n) names.add(n);
  };

  add(agreement?.partyName);

  for (const signer of agreement?.signers || []) {
    const role = String(signer?.role || '').trim().toUpperCase();
    if (role === 'RECEIVER' || role === 'RECIPIENT') add(signer?.name);
  }

  const body = String(agreement?.bodyHtml || '');
  const printed = body.match(/THIS\s+CERTIFIES\s+THAT\s*[\r\n]+([^\r\n]+)/i);
  if (printed?.[1]) add(printed[1].replace(/[*_`#]+/g, ' '));

  return names;
}

export function recipientNameMatchesProof(enteredName, agreement = {}) {
  const entered = normalizeRecipientName(enteredName);
  if (!entered) return false;

  const candidates = collectProofRecipientNames(agreement);
  if (candidates.has(entered)) return true;

  // Allow first-name-only when the issued record is longer (certificate often prints given name).
  for (const candidate of candidates) {
    const first = candidate.split(/\s+/)[0];
    if (first && first === entered) return true;
  }
  return false;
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

  const existing = normalizeCertificateId(agreement.certificateId);
  if (CERTIFICATE_ID_RE.test(existing)) {
    if (agreement.certificateId !== existing) {
      agreement.certificateId = existing;
      if (typeof agreement.save === 'function') await agreement.save();
    }
    return agreement;
  }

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
