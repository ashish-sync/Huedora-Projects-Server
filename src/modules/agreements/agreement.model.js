import { defineCollection } from '../../store/filedb.js';
import { softDelete, archiveFields } from '../common/counter.model.js';

/**
 * Asset Agreement = contract envelope + business agreement metadata.
 * Workflow: DRAFT → SENT → PARTIALLY_SIGNED → COMPLETED → ACTIVE → TERMINATED
 */
export const Agreement = defineCollection('agreements', {
  ...softDelete,
  ...archiveFields,
  status: 'DRAFT',
  type: 'LEASE',
  title: '',
  partyName: '',
  partyEmail: '',
  partyMobile: '',
  partyContact: '',
  partyState: '',
  partyCity: '',
  contactId: null,
  templateId: null,
  defaultSenderSignatureId: null,
  documentSource: 'TEMPLATE', // TEMPLATE | UPLOAD
  signingType: 'SIGNING', // SIGNING | NON_SIGNING
  deliveryChannels: { email: true, whatsapp: false },
  deliveryStatus: { email: 'SKIPPED', whatsapp: 'SKIPPED' },
  startDate: null,
  endDate: null,
  termsSummary: '',
  bodyHtml: '',
  commercialNotes: '',
  reminderSent: { d30: false, d15: false, d7: false },
  signers: [],
  sentAt: null,
  completedAt: null,
  activatedAt: null,
  declinedAt: null,
  declineReason: null,
  envelopeMessage: '',
  recipientAccessToken: null,
  recipientShortCode: null,
  unsignedRmNotifiedAt: null,
  /** TYLO PROOF — minted once when TYLO_TRAINING_CERTIFICATE reaches COMPLETED. */
  certificateId: '',
  certificateIssuedAt: null,
  certificateProgram: '',
});

export const AgreementAsset = defineCollection('agreement_assets', {
  isActive: true,
  linkedAt: undefined,
  unlinkedAt: null,
  /** Frozen Asset One identity at link/sign — never overwritten. */
  assetSnapshot: null,
  snapshotCapturedAt: null,
});

export const AgreementDocument = defineCollection('agreement_documents', {
  ...softDelete,
  agreementId: null,
  name: '',
  docKind: 'CONTRACT', // CONTRACT | LETTER | FORM | ATTACHMENT
  contentType: 'text/plain',
  sizeBytes: 0,
  storageKey: null,
  textContent: '',
  version: 1,
  isPrimary: false,
});

export const AgreementActivity = defineCollection('agreement_activities', {
  agreementId: null,
  at: null,
  actorId: null,
  actorName: null,
  actorEmail: null,
  action: '',
  message: '',
  meta: null,
});
