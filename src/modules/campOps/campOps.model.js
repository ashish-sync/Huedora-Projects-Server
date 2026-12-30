import { defineCollection } from '../../store/filedb.js';
import { softDelete, archiveFields } from '../common/counter.model.js';

export const CampOpsCamp = defineCollection('camp_ops_camps', {
  ...softDelete,
  ...archiveFields,
  /** Optional reason captured on soft-delete. */
  deletionReason: '',
  restoredAt: null,
  restoredBy: null,
  restoreReason: '',
  rehydratedAt: null,
  rehydratedFromAudit: false,
  campId: '',
  /** Canonical duplicate guard: client + doctor + division + camp date + start time.
   * Absent/null when incomplete — never store empty string (Mongo partial unique index). */
  duplicateKey: null,
  clientId: null,
  clientName: '',
  campaignId: null,
  campaignName: 'BMD',
  campaignType: 'Screening',
  doctorName: '',
  doctorCode: '',
  scCode: '',
  mslNo: '',
  speciality: 'General Practitioner',
  hospitalName: '',
  clinicName: '',
  campAddress: '',
  googlePlaceId: '',
  addressManualEntry: false,
  city: '',
  state: '',
  district: '',
  pincode: '',
  latitude: null,
  longitude: null,
  campDate: '',
  /** No date could be read from the booking, so this one is a guess. See campBookingFacts.js. */
  campDateUnconfirmed: false,
  campDateConfirmedAt: '',
  startTime: '09:00',
  /** Nobody gave a start time, so Tylo One filled in 9:00 AM. See campBookingFacts.js. */
  startTimeMissing: false,
  endTime: '12:00',
  durationHours: 4,
  expectedPatients: 0,
  actualPatients: 0,
  fieldPersonName: '',
  fieldPersonPhone: '',
  contactPersonLevel: '',
  contactPersons: [],
  source: 'dashboard',
  /** From a file, or one of several camps added by one paste, email or message. See campBookingFacts.js. */
  bulkBooking: false,
  lifecycleStage: 'request',
  requestDate: '',
  hq: '',
  zone: '',
  campSlot: '',
  assignmentDecision: '',
  assignmentRefusalReason: '',
  hcwContactId: null,
  assignmentStatus: 'Unassigned',
  /** Set when a Hiring Request is submitted in Request One from this camp */
  hiringRequestedAt: null,
  hiringRequestId: null,
  hiringRequestNumber: '',
  hcwCategory: '',
  hcwName: '',
  hcwContact: '',
  /**
   * Every HCW this camp has had; kept when the live HCW fields are cleared. Entry:
   * { hcwContactId, hcwName, hcwContact, hcwCategory, assignedAt, assignedById, assignedByEmail,
   *   endedAt, endedById, endedByEmail, endReason, endSubReason }. See campAccountability.js.
   */
  hcwAssignmentHistory: [],
  /** True when HCW was assigned with < 30m gap; needs Reporting Manager approval. */
  hcwGapOverridePendingApproval: false,
  /** When a short gap between this HCW's camps was approved; they are told about the camp after that. */
  hcwGapApprovedAt: '',
  /** The HCW said they cannot attend: { phone, at, words, settledAt, settledByEmail }. See campHcwBackout.js. */
  hcwBackout: null,
  hcwGapOverrideAcknowledgedAt: null,
  executionStatus: 'Camp Scheduled',
  cancellationReason: '',
  closureReasonCode: '',
  closureReasonCategory: '',
  closureSubReason: '',
  closureSubReasonLabel: '',
  chargeableStatus: '',
  anyEscalation: 'No Escalation',
  inTime: '',
  inTimeSelfieUrl: '',
  outTime: '',
  outTimeSelfieUrl: '',
  /** Server time each GPS selfie arrived; never edited (inTime can be). See campAccountability.js. */
  selfieReceipts: [],
  totalHours: null,
  extraHours: 0,
  /** Client Master Camp Duration snapshot (`4:00`) used for OT Hours on existing camps. */
  clientMasterCampDuration: '',
  kmRoundTrip: 0,
  /** auto | manual — empty on legacy camps */
  kmRoundTripSource: '',
  kmRoundTripManualReason: '',
  kmRoundTripEstimateStatus: '',
  kmRoundTripEstimateKey: '',
  punctuality: '',
  attire: '',
  labCoat: '',
  rxCount: 0,
  executionDocuments: [],
  /** Secure-link executor form: draft | submitted (staff still Mark Complete separately). */
  executorFormStatus: '',
  executorSubmittedAt: null,
  /** Each time staff unlocked a submitted form: [{ at, byId, byEmail, reason, submittedAt }]. See campFormReopen.js. */
  executorFormReopens: [],
  executorGps: {
    latitude: null,
    longitude: null,
    accuracy: null,
    withinRadius: null,
    distanceMeters: null,
    capturedAt: null,
  },
  executorGpsOut: {
    latitude: null,
    longitude: null,
    accuracy: null,
    withinRadius: null,
    distanceMeters: null,
    capturedAt: null,
  },
  executionCaptured: {
    chargeableStatus: '',
    anyEscalation: 'No Escalation',
    inTime: '',
    outTime: '',
    kmRoundTrip: null,
    actualPatients: null,
    rxCount: null,
    attire: '',
    labCoat: '',
    executionDocuments: [],
    capturedAt: null,
    capturedById: null,
    capturedByEmail: '',
  },
  executionCorrections: [],
  consumablesUsed: [],
  campRevenue: 0,
  travelRevenue: 0,
  overtimeRevenue: 0,
  otherRevenue: 0,
  totalRevenue: 0,
  campAmount: 0,
  travelling: 0,
  overtimeExpense: 0,
  otherExpenses: 0,
  totalPayout: 0,
  netContribution: 0,
  paidAmount: 0,
  /** TDS % held back from the payout, and its amount on everything paid so far. null: not entered. 0: no TDS. */
  payoutTdsRate: null,
  payoutTdsAmount: null,
  balance: 0,
  transactionId: '',
  paymentRemark: '',
  paymentSubmitStatus: '',
  /** Set when Confirm Payment / Unhold lands on payment_confirmed (Camp Cycle clock end). */
  paymentConfirmedAt: null,
  financePaymentStatus: '',
  expenseCategory: '',
  expenseSubCategory: '',
  expenseSubCategoryId: null,
  submittedToFinanceAt: null,
  submittedToFinanceById: null,
  submittedToFinanceByEmail: '',
  financeProcessedAt: null,
  financeProcessedById: null,
  financeProcessedByEmail: '',
  financePaymentIdempotencyKey: '',
  status: 'pending_review',
  cancelledBy: '',
  /** ISO timestamp when the camp was cancelled (Tylo or Client). */
  cancelledAt: null,
  /** When the camp was cancelled or refused in Tylo One. `cancelledAt` is typed by staff and may be earlier. */
  closedAt: null,
  /** When Mark Complete was done; message 7 follows it. Empty on camps completed before this was recorded. */
  markedCompleteAt: null,
  /** The coordinator's word on an unclear camp: { result: 'ok' | 'problem', at, byEmail }. See campFeedbackMessages.js. */
  feedbackCheck: null,
  /** Whatsapp | Email | Call | Others — how cancellation was communicated. */
  cancellationSource: '',
  /** Free text when cancellationSource is Others. */
  cancellationSourceOther: '',
  remarks: '',
  /** Answers to extra Form Master fields on the public request form: [{ key, label, type, value }]. */
  formResponses: [],
  /** Short sticky note from Assignment — visible on Execution & Financial. */
  assignmentNote: '',
  createdById: null,
  createdByEmail: '',
  /** Client One User Base member who raised this camp (device booking / portal). */
  clientOneRaisedByMemberId: null,
  approvedById: null,
  approvedByEmail: '',
  executedById: null,
  executedByEmail: '',
  executedAt: null,
  submittedAt: null,
  submittedOffHours: false,
  submittedWeekendAttention: false,
  requestReviewStatus: 'review_pending',
  reviewOverdueAt: null,
  executionOverdueNotifiedAt: null,
  requestIncomplete: false,
  informationRequestNote: '',
  informationRequestedAt: null,
  informationRequestedById: null,
  informationRequestedByEmail: '',
  informationOverdueNotifiedAt: null,
  rejectionReason: '',
  whatsappMessageId: '',
  whatsappSenderPhone: '',
  whatsappRawMessage: '',
  emailIngestId: '',
  emailMessageId: '',
  emailSender: '',
  emailSubject: '',
  emailRawBody: '',
  isActive: true,
  /** Device Scheduling — canonical geography for bookable camps. */
  hqId: null,
  cityId: '',
  /** hcw_and_device | hcw_only | device_only | neither */
  serviceModelCanonical: '',
  /** mapped | blocked_unmapped */
  serviceModelMappingStatus: '',
  /** not_required | pending | partial | complete | blocked_config */
  deviceAllocationStatus: 'not_required',
  /** Snapshot of programme device requirements at booking time. */
  deviceRequirementsSnapshot: [],
});

export const CampOpsClient = defineCollection('camp_ops_clients', {
  ...softDelete,
  name: '',
  code: '',
  /**
   * Rename audit trail (operational). Signed/legal documents keep their
   * original party names separately and are never rewritten from this history.
   * Entry: { name, renamedTo, renamedAt, renamedById, renamedByEmail }
   */
  nameHistory: [],
  /**
   * Company-level fixed details shared by all programs under this Client.
   * Billing/tax and Client One brand are canonical here (not per program).
   */
  address: '',
  gstin: '',
  pan: '',
  stateName: '',
  stateCode: '',
  contactPerson: '',
  email: '',
  phone: '',
  /**
   * Optional portal brand mark for Client One header (image file meta).
   * Shape: { id, fileName, storedName, mimeType, fileSize, url, uploadedAt }
   */
  portalBrandImage: null,
  /**
   * Finance One Organisation Master id used when creating bills for this client.
   * Cascades to programs under the client when saved on the company.
   */
  billerOrgProfileId: '',
  isActive: true,
});

export const CampOpsClientMaster = defineCollection('camp_ops_client_masters', {
  ...softDelete,
  clientId: null,
  clientName: '',
  programName: '',
  displayName: '',
  /**
   * Finance One Organisation Master id for bill recipient filtering.
   * Also mirrored onto the parent CampOpsClient when saved on a program.
   */
  billerOrgProfileId: '',
  /**
   * Mirrored from parent Client for API/backward compatibility.
   * Canonical brand lives on CampOpsClient.portalBrandImage.
   */
  portalBrandImage: null,
  drugTherapyName: '',
  campName: 'BMD',
  campType: '',
  coordinatorName: '',
  healthcareWorker: [],
  campDuration: '',
  /**
   * Mirrored from parent Client billing fields for uniqueness keys / Excel / finance DTOs.
   * Canonical billing lives on CampOpsClient (address/gstin/pan/state*).
   */
  billingAddress: '',
  billingGstin: '',
  billingPan: '',
  billingStateName: '',
  billingStateCode: '',
  spocName: '',
  spocNumber: '',
  spocEmail: '',
  /** Program-specific booking notice (UI: Booking Notice). Default aligns with public form advance booking. */
  requestTimeline: 'Minimum 18 working hours',
  assignedUserEmails: [],
  campTerms: 'none',
  campTermsFiles: [],
  purchaseOrders: [],
  poCombinedNet: 0,
  poCombinedGst: 0,
  poCombinedGross: 0,
  // Legacy / PO Based fields
  poNumber: '',
  poNetValue: 0,
  poApplyGst18: false,
  poGstAmount: 0,
  poGrossValue: 0,
  poIssueDate: '',
  poExpiryDate: '',
  poFile: null,
  agreementStartDate: '',
  agreementEffectiveDate: '',
  agreementEndDate: '',
  executedCampUnit: 0,
  cancelledCampUnit: 0,
  otUnit: 0,
  minimumPatientCovered: 0,
  minimumKmsCovered: 0,
  extPatientUnit: 0,
  kmsUnit: 0,
  mappedConsumables: [],
  isActive: true,
  /** Optional Form Master format used for this program's Client request form. */
  formMasterId: null,
  /** Optional Form Master format used for this program's HCW Activity Form. */
  activityFormMasterId: null,
  /** HCW Activity Link: doctor/FMR consent, patient entry and patient consent. Off by default. */
  digitalConsent: false,
  /** Copy of each patient's test report: 'off' | 'optional' | 'required'. Used with digitalConsent. */
  testReport: 'optional',
  /**
   * Public New Camp Request form token.
   * Stored so Copy can reuse the same final program link until it is deliberately replaced.
   * Hash is still used for lookup; raw token is a shareable public link by design.
   */
  requestFormToken: '',
  requestFormTokenHash: '',
  requestFormTokenCreatedAt: '',
  /** Bumped only on deliberate Replace link — Copy never changes the versioned token. */
  requestFormLinkVersion: 1,
  createdById: null,
  updatedById: null,
});

export const CampOpsCampaign = defineCollection('camp_ops_campaigns', {
  ...softDelete,
  clientId: null,
  clientName: '',
  name: '',
  division: '',
  isActive: true,
});

export const CampOpsImportTemplate = defineCollection('camp_ops_import_templates', {
  ...softDelete,
  name: '',
  mapping: {},
  createdById: null,
  createdByEmail: '',
});

export const CampOpsExportTemplate = defineCollection('camp_ops_export_templates', {
  ...softDelete,
  name: '',
  columns: [],
  filters: {},
  format: 'xlsx',
  createdById: null,
  createdByEmail: '',
});

export const CampOpsInboundEmail = defineCollection('camp_ops_inbound_emails', {
  ...softDelete,
  messageId: '',
  imapUid: null,
  from: '',
  subject: '',
  bodyText: '',
  html: '',
  receivedAt: '',
  attachments: [],
  channel: 'imap',
  status: 'inbox',
  isCampaignCandidate: false,
  matchSummary: '',
  skipReason: '',
  previewData: null,
  linkedCampIds: [],
  processedAt: null,
  archivedAt: null,
  archivedById: null,
  processedById: null,
});

export const CampOpsEmailIngestConfig = defineCollection('camp_ops_email_ingest_config', {
  allowedDomains: [],
  allowedSenders: [],
  keywords: [],
  updatedById: null,
});

export const CampOpsParserAudit = defineCollection('camp_ops_parser_audit', {
  originalMessage: '',
  parsed: null,
  clientId: '',
  clientName: '',
  parserUsed: '',
  timestamp: '',
  actorId: null,
  actorEmail: '',
});

/** Consent of a doctor, FMR or patient, given on their own phone or on signed paper. */
export const CampOpsConsent = defineCollection('camp_ops_consents', {
  campRefId: null,
  campId: '',
  role: '', // doctor | fmr | patient
  name: '',
  patientId: null,
  familyPhone: false,
  mobileMasked: '',
  /** AES-GCM sealed number, needed only to send the link again. */
  mobileSealed: '',
  status: 'sent',
  tokenHash: '',
  /** Each send makes a new link and a new code. */
  round: 0,
  attempts: 0,
  lastSentAt: null,
  messageId: '',
  sendError: '',
  textVersion: '',
  textShown: null,
  answeredAt: null,
  answeredFrom: null,
  agreedAt: null,
  completedAt: null,
  paperReason: '',
  /** Doctor only: the camp's state, kept with the name, sealed number and date of consent. */
  state: '',
  /** Yearly consent (doctor only): whose it is, for which client, and until when. */
  clientId: '',
  personKey: '',
  validUntil: null,
  withdrawnAt: null,
  /** Set when this camp uses a yearly consent given earlier. */
  reusedFromId: null,
  reusedFromCampId: '',
});

/** The test fields and report rule a camp started with, so later edits never change a running camp. */
export const CampOpsPatientForm = defineCollection('camp_ops_patient_forms', {
  campRefId: null,
  campId: '',
  testFields: [],
  testReport: 'optional',
  startedAt: null,
});

/** One tested patient of a camp. No name is kept; consent holds the (sealed) phone number. */
export const CampOpsCampPatient = defineCollection('camp_ops_patients', {
  ...softDelete,
  campRefId: null,
  campId: '',
  serial: 0,
  age: null,
  gender: '',
  tests: [],
  testedAt: null,
  /** Private photo or PDF of the test report: { url, mimeType, uploadedAt } */
  report: null,
  consentId: null,
});

/** Hashed secure link for field Camp Execution capture (not Mark Complete). */
export const CampOpsExecutionInvite = defineCollection('camp_ops_execution_invites', {
  campRefId: null,
  campId: '',
  tokenHash: '',
  /** AES-GCM sealed raw token so Copy details can hand back the same live link. */
  tokenSealed: '',
  status: 'PENDING', // PENDING | SUBMITTED | REVOKED
  expiresAt: null,
  submittedAt: null,
  lastDraftAt: null,
  createdById: null,
  createdByEmail: '',
  revokedAt: null,
  /** Why the link stopped: 'expired' | 'replaced' (newer link minted). */
  revokedReason: '',
});
