/**
 * Document Master / template type picklist (DOC-01).
 * agreementType and documentType must stay in sync — never coerce LETTER/OTHER → LEASE.
 */

export const DOCUMENT_TYPES = Object.freeze([
  'LEASE',
  'TEMPORARY_OWNERSHIP',
  'LETTER',
  'OTHER',
  'TYLO_TRAINING_CERTIFICATE',
]);

export const DOCUMENT_TYPE_SET = new Set(DOCUMENT_TYPES);

export const DEFAULT_DOCUMENT_TYPE = 'LEASE';

export function normalizeDocumentType(value) {
  const raw = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (!raw) return null;
  if (DOCUMENT_TYPE_SET.has(raw)) return raw;
  // Tolerant aliases
  if (raw === 'TEMPORARYOWNERSHIP' || raw === 'TEMP_OWNERSHIP') return 'TEMPORARY_OWNERSHIP';
  if (
    raw === 'TYLOTRAININGCERTIFICATE'
    || raw === 'TYLO_TRAINING'
    || raw === 'TRAINING_CERTIFICATE'
  ) {
    return 'TYLO_TRAINING_CERTIFICATE';
  }
  return null;
}

/**
 * Resolve a single canonical type for both agreementType and documentType.
 * Prefer documentType when both are present (UI field for DOCX upload).
 */
export function resolveTemplateDocumentType({
  documentType,
  agreementType,
  fallback = DEFAULT_DOCUMENT_TYPE,
} = {}) {
  return (
    normalizeDocumentType(documentType) ||
    normalizeDocumentType(agreementType) ||
    normalizeDocumentType(fallback) ||
    DEFAULT_DOCUMENT_TYPE
  );
}

/**
 * Assert value is an allowed document type; throws AppError-shaped message via caller.
 * @returns {string} canonical type
 */
export function assertDocumentType(value, { field = 'documentType' } = {}) {
  const normalized = normalizeDocumentType(value);
  if (!normalized) {
    const err = new Error(
      `${field} must be one of: ${DOCUMENT_TYPES.join(', ')}`
    );
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }
  return normalized;
}

/**
 * TYLO Training Certificates carry Training Lead / Authorised Signatory art in the DOCX.
 * Do not overlay Document One's Sender/Receiver PDF footer on that layout.
 */
export function shouldStampAgreementSignatureFooter(documentType) {
  return normalizeDocumentType(documentType) !== 'TYLO_TRAINING_CERTIFICATE';
}
