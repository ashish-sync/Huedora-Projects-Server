import { Contact } from '../contacts/contact.model.js';
import { certifyWorker } from '../contacts/contactWorkers.js';
import { ensureTrainingCertificateId } from '../proof/proofCertificateId.js';
import { stampTrainingCertificateArtifacts } from './stampTrainingCertificateId.js';

export const TYLO_TRAINING_CERTIFICATE_TYPE = 'TYLO_TRAINING_CERTIFICATE';

/**
 * When a Document One TYLO Training Certificate agreement reaches COMPLETED,
 * mint a PROOF certificate ID (once), restamp filled docs (replace CRTPENDING),
 * and mark the linked Contact as TYLO Certified.
 */
export async function markContactTyloCertifiedFromAgreement(agreement = {}, options = {}) {
  const type = String(agreement?.type || '').trim().toUpperCase();
  if (type !== TYLO_TRAINING_CERTIFICATE_TYPE) return null;

  const beforeId = String(agreement?.certificateId || '').trim();
  await ensureTrainingCertificateId(agreement);
  const minted = String(agreement?.certificateId || '').trim();
  if (minted && minted !== beforeId) {
    await stampTrainingCertificateArtifacts(agreement, options.uploadedBy || null);
  } else if (minted) {
    // Already minted earlier but docs may still show PENDING — stamp once more.
    await stampTrainingCertificateArtifacts(agreement, options.uploadedBy || null);
  }

  const contactId = agreement?.contactId;
  if (!contactId) return null;
  if (String(contactId).startsWith('spe:')) {
    return certifyWorker(contactId, {
      certifiedAt: agreement.completedAt || new Date().toISOString(),
      agreementId: String(agreement._id || ''),
    });
  }

  const contact = await Contact.findOne({ _id: contactId, isDeleted: false });
  if (!contact) return null;

  contact.tyloCertified = true;
  contact.tyloCertifiedAt = agreement.completedAt || new Date().toISOString();
  contact.tyloCertificateAgreementId = String(agreement._id || '');
  await contact.save();
  return contact;
}
