import { Agreement } from '../agreements/agreement.model.js';
import {
  CERTIFICATE_ID_RE,
  formatProofIssuedDate,
  isTyloTrainingCertificateType,
  normalizeCertificateId,
  normalizeRecipientName,
  recipientNameMatchesProof,
} from './proofCertificateId.js';

const UNABLE = Object.freeze({ outcome: 'unable_to_verify' });

const VERIFY_STATUSES = new Set(['COMPLETED', 'ACTIVE']);

/**
 * Public PROOF verification. Always returns a safe outcome object (no leak why).
 */
export async function verifyTrainingCertificate({ certificateId, recipientName } = {}) {
  const id = normalizeCertificateId(certificateId);
  const name = normalizeRecipientName(recipientName);

  if (!id || !name || !CERTIFICATE_ID_RE.test(id)) {
    return { ...UNABLE };
  }

  // Prefer $ne:true so Mongo docs missing isDeleted still match (exact false does not).
  const notDeleted = { isDeleted: { $ne: true } };
  const agreement =
    (await Agreement.findOne({
      certificateId: id,
      ...notDeleted,
    })) ||
    (await Agreement.findOne({
      agreementNumber: id,
      type: 'TYLO_TRAINING_CERTIFICATE',
      ...notDeleted,
    })) ||
    (await Agreement.findOne({
      agreementNumber: id,
      ...notDeleted,
    }));

  if (!agreement) {
    console.info('[proof] verify miss', { idHash: hashHint(id) });
    return { ...UNABLE };
  }

  if (!isTyloTrainingCertificateType(agreement.type)) {
    return { ...UNABLE };
  }

  if (!VERIFY_STATUSES.has(String(agreement.status || '').toUpperCase())) {
    return { ...UNABLE };
  }

  if (!recipientNameMatchesProof(name, agreement)) {
    console.info('[proof] verify name mismatch', { idHash: hashHint(id) });
    return { ...UNABLE };
  }

  const resolvedId =
    normalizeCertificateId(agreement.certificateId) ||
    normalizeCertificateId(agreement.agreementNumber);
  const displayId = CERTIFICATE_ID_RE.test(resolvedId) ? resolvedId : id;

  const issuedAt = formatProofIssuedDate(
    agreement.certificateIssuedAt || agreement.completedAt || agreement.activatedAt,
  );

  return {
    outcome: 'verified',
    certificateId: displayId,
    recipientName: String(agreement.partyName || '').trim(),
    program: String(agreement.certificateProgram || agreement.title || '').trim(),
    issuedAt,
    documentType: 'Training Certificate',
    verifyPath: `/proof?id=${encodeURIComponent(displayId)}`,
  };
}

function hashHint(value) {
  // Short non-reversible hint for logs (not a security hash).
  let h = 0;
  const s = String(value || '');
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, '0');
}
