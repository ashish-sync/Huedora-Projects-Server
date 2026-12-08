import { Contact } from '../contacts/contact.model.js';
import { ensureTrainingCertificateId } from '../proof/proofCertificateId.js';

export const TYLO_TRAINING_CERTIFICATE_TYPE = 'TYLO_TRAINING_CERTIFICATE';

/**
 * When a Document One TYLO Training Certificate agreement reaches COMPLETED,
 * mint a PROOF certificate ID (once) and mark the linked Contact as TYLO Certified.
 */
export async function markContactTyloCertifiedFromAgreement(agreement = {}) {
  const type = String(agreement?.type || '').trim().toUpperCase();
  if (type !== TYLO_TRAINING_CERTIFICATE_TYPE) return null;

  await ensureTrainingCertificateId(agreement);

  const contactId = agreement?.contactId;
  if (!contactId) return null;

  const contact = await Contact.findOne({ _id: contactId, isDeleted: false });
  if (!contact) return null;

  contact.tyloCertified = true;
  contact.tyloCertifiedAt = agreement.completedAt || new Date().toISOString();
  contact.tyloCertificateAgreementId = String(agreement._id || '');
  await contact.save();
  return contact;
}
