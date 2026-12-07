import { Contact } from '../contacts/contact.model.js';

export const TYLO_TRAINING_CERTIFICATE_TYPE = 'TYLO_TRAINING_CERTIFICATE';

/**
 * When a Document One TYLO Training Certificate agreement reaches COMPLETED,
 * mark the linked Contact as TYLO Certified (double-tick in Contact Directory).
 */
export async function markContactTyloCertifiedFromAgreement(agreement = {}) {
  const type = String(agreement?.type || '').trim().toUpperCase();
  if (type !== TYLO_TRAINING_CERTIFICATE_TYPE) return null;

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
