import { nextSequence } from '../../utils/counters.js';
import {
  DEFAULT_DOCUMENT_TYPE,
  normalizeDocumentType,
} from '../templates/documentTypes.js';

/**
 * Document One document numbers by type:
 *   Lease, Temporary ownership → AGR-######
 *   Letter, Other              → DOC-######
 *   Training Certificate       → CRT-######
 *
 * AGR keeps the legacy `agreementNumber` counter so existing sequences continue.
 * DOC / CRT use dedicated counters so each prefix sequences independently.
 */

export const AGREEMENT_NUMBER_DIGITS = 6;

export const AGREEMENT_NUMBER_PREFIXES = Object.freeze({
  LEASE: 'AGR',
  TEMPORARY_OWNERSHIP: 'AGR',
  LETTER: 'DOC',
  OTHER: 'DOC',
  TYLO_TRAINING_CERTIFICATE: 'CRT',
});

export function agreementNumberPrefix(documentType) {
  const type = normalizeDocumentType(documentType) || DEFAULT_DOCUMENT_TYPE;
  return AGREEMENT_NUMBER_PREFIXES[type] || 'AGR';
}

/** Counter collection id for a document-number prefix. */
export function agreementNumberCounterName(prefix) {
  const p = String(prefix || 'AGR')
    .trim()
    .toUpperCase();
  if (p === 'AGR') return 'agreementNumber';
  return `agreementNumber.${p}`;
}

/** Allocate the next Document One number for a document type (e.g. DOC-000042). */
export async function nextAgreementNumber(documentType) {
  const prefix = agreementNumberPrefix(documentType);
  return nextSequence(agreementNumberCounterName(prefix), prefix, {
    digits: AGREEMENT_NUMBER_DIGITS,
  });
}
