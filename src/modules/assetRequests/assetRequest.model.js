import { defineCollection } from '../../store/filedb.js';
import { softDelete, archiveFields } from '../common/counter.model.js';

/** Canonical request types for Request One */
export const REQUEST_TYPES = [
  'REPAIR',
  'MAINTENANCE',
  'LOGISTICS',
  'TRAINING',
  'REIMBURSEMENT',
  'HIRING',
  'OTHER',
  'MASTER_ADD',
];

/** Legacy type still accepted / displayed as Logistics */
export const LEGACY_REQUEST_TYPES = ['MOVEMENT'];

export const ALL_REQUEST_TYPES = [...REQUEST_TYPES, ...LEGACY_REQUEST_TYPES];

export const REQUEST_TYPE_LABELS = {
  REPAIR: 'Repair & Service Request',
  MAINTENANCE: 'Repair & Service Request',
  LOGISTICS: 'Goods Issuance Request',
  MOVEMENT: 'Goods Issuance Request',
  TRAINING: 'Training Request',
  REIMBURSEMENT: 'Finance One Request',
  HIRING: 'Hiring Request',
  OTHER: 'Other Requests',
  MASTER_ADD: 'Master One Request',
};

export const OTHER_REQUEST_OPTIONS = {
  'Asset Request': ['New Asset', 'Asset Replacement', 'Asset Return', 'Asset Transfer'],
  'Document Request': [
    'Agreement / Contract',
    'Official Letter (Employment, Salary, Experience)',
    'Certificate / ID Document',
  ],
  'Procurement Request': [
    'Office Supplies',
    'Device & Equipment Purchase',
    'Consumables / Miscellaneous',
  ],
  'IT Support': [
    'Hardware Support',
    'Software Support',
    'Network & Email Support',
    'Password / Account Issues',
  ],
  'Access Request': [
    'Application Access',
    'Role & Permission Change',
    'New User / Account Creation',
    'Access Removal',
  ],
  'Facility Request': [
    'Housekeeping',
    'Electrical / Plumbing',
    'Furniture & Workspace',
    'Meeting Room / Office Facilities',
  ],
};

export const HIRING_TYPES = ['Full Timer', 'Freelancer'];
export const HIRING_HCW_TYPES = [
  'Phlebotomist',
  'Technician',
  'Dietician',
  'Physio',
  'Others',
];
export const HIRING_CAMP_TYPES = [
  'No Device',
  'Light Device (1-5 KG)',
  'Heavy Device (5-12 KG)',
];
export const HIRING_METHODS = ['BMD', 'Neuro & Physio', 'Uroflowmetery', 'Diagnostics', 'Dietician', 'Others'];

/** Hiring recruitment progress (independent of REQUESTED → COMPLETED lifecycle). */
export const HIRING_PROGRESS = [
  'OPEN',
  'IN_PROGRESS',
  'AWAITING_INFO',
  'SHORTLISTING',
  'ON_HOLD',
  'HCW_EXISTS',
  'FULFILLED',
];

export const HIRING_PROGRESS_LABELS = {
  OPEN: 'Requested',
  IN_PROGRESS: 'Accepted',
  AWAITING_INFO: 'Clarification',
  SHORTLISTING: 'Accepted',
  ON_HOLD: 'On hold',
  HCW_EXISTS: 'HCW Exists',
  FULFILLED: 'Assigned',
};

export const HIRING_UPDATE_KINDS = ['STATUS', 'UPDATE', 'CLARIFICATION', 'REPLY'];

export const REQUEST_STATUSES = ['REQUESTED', 'APPROVED', 'REJECTED', 'CANCELLED', 'COMPLETED'];

/** Types that always require a linked Asset Registry asset. */
export const ASSET_REQUIRED_TYPES = ['REPAIR', 'MAINTENANCE'];

/** Canonical values accepted for newly-created Goods Issuance requests. */
export const LOGISTICS_KINDS = ['Fresh Dispatch', 'Inter Transfer', 'Recall / Pickup'];
/** Legacy kind still accepted and normalized to Fresh Dispatch */
export const LOGISTICS_KIND_ALIASES = {
  'Goods Issue': 'Fresh Dispatch',
  Dispatch: 'Fresh Dispatch',
  Delivery: 'Fresh Dispatch',
};
export const LOGISTICS_MODES = [
  'Courier',
  'Porter',
  'Hand Delivery',
];

/** Legacy Request One delivery modes → canonical Courier / Porter / Hand Delivery */
export const LOGISTICS_MODE_ALIASES = {
  Fragile: 'Courier',
  'Air Delivery': 'Courier',
  'Blue Dart': 'Courier',
  DTDC: 'Courier',
  'Regular Courier': 'Courier',
  'Other Courier': 'Courier',
  'Hand-carry': 'Hand Delivery',
};

export const LOGISTICS_PRIORITIES = ['High', 'Medium', 'Low'];

export function normalizeLogisticsMode(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (LOGISTICS_MODES.includes(s)) return s;
  if (LOGISTICS_MODE_ALIASES[s]) return LOGISTICS_MODE_ALIASES[s];
  const aliasHit = Object.entries(LOGISTICS_MODE_ALIASES).find(
    ([k]) => k.toLowerCase() === s.toLowerCase()
  );
  if (aliasHit) return aliasHit[1];
  const canon = LOGISTICS_MODES.find((m) => m.toLowerCase() === s.toLowerCase());
  return canon || s;
}

export function normalizeLogisticsPriority(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const aliases = {
    urgent: 'High',
    'not urgent': 'Medium',
  };
  const aliased = aliases[s.toLowerCase()];
  if (aliased) return aliased;
  const canon = LOGISTICS_PRIORITIES.find((p) => p.toLowerCase() === s.toLowerCase());
  return canon || s;
}

export function normalizeLogisticsKind(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (LOGISTICS_KINDS.includes(s)) return s;
  if (LOGISTICS_KIND_ALIASES[s]) return LOGISTICS_KIND_ALIASES[s];
  const hit = Object.entries(LOGISTICS_KIND_ALIASES).find(
    ([k]) => k.toLowerCase() === s.toLowerCase()
  );
  if (hit) return hit[1];
  const canon = LOGISTICS_KINDS.find((k) => k.toLowerCase() === s.toLowerCase());
  return canon || s;
}

export function normalizeRequestType(raw) {
  const t = String(raw || '').toUpperCase();
  if (t === 'MOVEMENT') return 'LOGISTICS';
  return t;
}

export function typeLabel(raw) {
  const t = String(raw || '').toUpperCase();
  return REQUEST_TYPE_LABELS[t] || t;
}

export const AssetRequest = defineCollection('asset_requests', {
  ...softDelete,
  ...archiveFields,
  status: 'REQUESTED',
  requestType: 'REPAIR',
  preferredVendorContactId: null,
  preferredVendor: '',
  productImage: null,
  billAttachment: null,
  requestAttachment: null,
  jdAttachment: null,
  logisticsProducts: [],
  traineeContactId: null,
  traineeName: '',
  trainingName: '',
  trainingProductId: null,
  otherSubcategory: '',
  hiringType: '',
  hcwType: '',
  campType: '',
  hiringMethod: '',
  engagementDateTime: '',
  hiringAddress: '',
  hiringState: '',
  hiringCity: '',
  hiringName: '',
  hiringPinCode: '',
  /** Camp One record this hiring request was raised from */
  campRecordId: null,
  campOpsCampId: '',
  budgetMin: null,
  budgetMax: null,
  /** Shared workflow progress + threaded updates (all request types). */
  hiringProgress: 'OPEN',
  hiringUpdates: [],
  /** Type-specific process / close-out outcome (non-hiring). */
  processAction: '',
  processRemark: '',
  processReference: '',
  processAmount: null,
  /** Finance One Request: date paid (YYYY-MM-DD), when given. Otherwise completedAt. */
  processPaidOn: '',
  scheduledAt: null,
  scheduleVenue: '',
  /** Calendar To-Do created for the scheduler when TRAINING is scheduled */
  calendarEventId: '',
  /** Goods Issuance: Supply Chain confirms mode + AWB on Issue */
  awbNumber: '',
  assigneeName: '',
  assigneeContact: '',
  issuedAt: null,
  /** Populated when an approver fulfills a hiring request */
  hireeName: '',
  hireeContact: '',
  payableAmount: null,
  fulfilledAt: null,
  fulfilledById: null,
  fulfilledLineIds: [],
  fulfillmentPendingLineIds: [],
  fromContactId: null,
  fromState: '',
  fromCity: '',
  fromName: '',
  fromNumber: '',
  fromPinCode: '',
  fromAddress: '',
  toContactId: null,
  toState: '',
  toCity: '',
  toName: '',
  toNumber: '',
  toPinCode: '',
  toAddress: '',
  masterModule: '',
  masterEntity: '',
  masterPayload: null,
  createdMasterId: null,
  createdMasterCode: '',
  expenseCategory: '',
  expenseSubCategory: '',
  raisedFor: 'SELF',
  raisedForContactId: null,
  payeeName: '',
  associateWithClient: false,
  clientId: null,
  clientName: '',
  clientCode: '',
  clientMasterId: null,
  divisionTherapy: '',
  expenseDate: '',
  amount: null,
  currency: 'INR',
});

/** Single-use, hashed upload invitation for a request custodian. */
export const AssetRequestUploadInvite = defineCollection('asset_request_upload_invites', {
  requestId: null,
  tokenHash: '',
  status: 'PENDING', // PENDING | COMPLETED | REVOKED
  contactId: null,
  custodianName: '',
  custodianContact: '',
  custodianCity: '',
  custodianState: '',
  expiresAt: null,
  completedAt: null,
  createdById: null,
  image: null,
});
