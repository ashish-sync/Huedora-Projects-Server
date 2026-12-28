import { PERMISSIONS } from '../../config/constants.js';

/** Ordered action labels for the Roles UI matrix */
export const ACCESS_ACTIONS = [
  { id: 'all', label: 'All Access' },
  { id: 'view', label: 'View' },
  { id: 'add', label: 'Add' },
  { id: 'delete', label: 'Delete' },
  { id: 'upload', label: 'Upload' },
  { id: 'request', label: 'Request' },
  { id: 'verify', label: 'Verify' },
  { id: 'approve', label: 'Approve' },
  { id: 'pay', label: 'Pay' },
  { id: 'payoutReturn', label: 'Payout Return' },
  /** Request One type-scoped processing teams */
  { id: 'manageService', label: 'Asset Management' },
  { id: 'manageLogistics', label: 'Supply Chain' },
  { id: 'manageTraining', label: 'Training Team' },
  { id: 'manageFinance', label: 'Accounts' },
  { id: 'manageHiring', label: 'Recruitment & HR' },
  { id: 'manageOther', label: 'System Admin (Other)' },
  { id: 'book', label: 'Book' },
  { id: 'manage', label: 'Manage' },
  { id: 'transfer', label: 'Transfer' },
  { id: 'block', label: 'Block Calendar' },
  { id: 'override', label: 'Override' },
  { id: 'verifyLocation', label: 'Verify Location' },
  { id: 'hqMaster', label: 'HQ Master' },
  /** WhatsApp Centre */
  { id: 'send', label: 'Send' },
  { id: 'sendExternal', label: 'Send to External Numbers' },
  { id: 'viewPii', label: 'View Full Numbers' },
];

function withAll(actions) {
  const union = [
    ...new Set(
      Object.entries(actions)
        .filter(([k]) => k !== 'all')
        .flatMap(([, keys]) => keys)
    ),
  ];
  return { ...actions, all: union };
}

/**
 * Module access matrix for Roles & Permissions.
 * Each module exposes a subset of actions that map to backend permission keys.
 * Admin all Access is handled as global `*` in the UI (not a module row).
 */
export const MODULE_ACCESS_CATALOG = [
  {
    id: 'assets',
    label: 'Asset One',
    description: 'Asset register and stock overview',
    actions: withAll({
      view: [PERMISSIONS.ASSETS_READ],
      request: [PERMISSIONS.ASSETS_REQUEST],
      add: [
        PERMISSIONS.ASSETS_WRITE,
        PERMISSIONS.ASSETS_TRANSITION,
        PERMISSIONS.ASSETS_VIEW_VALUE,
        PERMISSIONS.DEVICES_WRITE,
        PERMISSIONS.HCWS_WRITE,
      ],
      delete: [
        PERMISSIONS.ASSETS_WRITE,
        PERMISSIONS.ASSETS_TRANSITION,
        PERMISSIONS.ASSETS_VIEW_VALUE,
        PERMISSIONS.DEVICES_WRITE,
        PERMISSIONS.HCWS_WRITE,
      ],
    }),
  },
  {
    id: 'agreements',
    label: 'Document One',
    description: 'Contracts, approvals, and signed records',
    actions: withAll({
      view: [PERMISSIONS.AGREEMENTS_READ],
      request: [PERMISSIONS.AGREEMENTS_REQUEST],
      add: [PERMISSIONS.AGREEMENTS_WRITE],
      delete: [PERMISSIONS.AGREEMENTS_WRITE],
      upload: [PERMISSIONS.DOCUMENTS_WRITE],
    }),
  },
  {
    id: 'verifications',
    label: 'Verification One',
    description: 'Photo, GPS, and audit checks',
    actions: withAll({
      view: [PERMISSIONS.VERIFICATIONS_READ],
      add: [PERMISSIONS.VERIFICATIONS_WRITE],
      delete: [PERMISSIONS.VERIFICATIONS_WRITE],
    }),
  },
  {
    id: 'camps',
    label: 'Camp One',
    description: 'View, create and edit, and approve camps',
    actions: withAll({
      view: [PERMISSIONS.CAMPS_READ],
      // Creating a camp is changing Camp One itself, so this is Edit, not the ask-only Request level.
      add: [PERMISSIONS.CAMPS_REQUEST],
      approve: [PERMISSIONS.CAMPS_APPROVE],
    }),
  },
  {
    id: 'assetRequests',
    label: 'Request One',
    description:
      'Repair & Service, Goods Issuance, Training, Finance One, Hiring, Master One, and Other requests',
    actions: withAll({
      view: [
        PERMISSIONS.ASSET_REQUESTS_READ,
        PERMISSIONS.REPAIRS_READ,
        PERMISSIONS.MOVEMENTS_READ,
      ],
      request: [
        PERMISSIONS.ASSET_REQUESTS_REQUEST,
        PERMISSIONS.REPAIRS_WRITE,
        PERMISSIONS.MAINTENANCE_WRITE,
        PERMISSIONS.MOVEMENTS_REQUEST,
      ],
      approve: [PERMISSIONS.ASSET_REQUESTS_APPROVE, PERMISSIONS.MOVEMENTS_APPROVE],
      manageService: [PERMISSIONS.ASSET_REQUESTS_SERVICE_MANAGE],
      manageLogistics: [PERMISSIONS.ASSET_REQUESTS_LOGISTICS_MANAGE],
      manageTraining: [PERMISSIONS.ASSET_REQUESTS_TRAINING_MANAGE],
      manageFinance: [PERMISSIONS.ASSET_REQUESTS_FINANCE_MANAGE],
      manageHiring: [PERMISSIONS.ASSET_REQUESTS_HIRING_MANAGE],
      manageOther: [PERMISSIONS.ASSET_REQUESTS_OTHER_MANAGE],
    }),
  },
  {
    id: 'logistics',
    label: 'Movement One',
    description: 'Goods receipt, goods issue, consumption, and output (stock execution)',
    actions: {
      ...withAll({
        view: [PERMISSIONS.LOGISTICS_READ],
        request: [PERMISSIONS.LOGISTICS_REQUEST],
        add: [PERMISSIONS.LOGISTICS_WRITE],
        delete: [PERMISSIONS.LOGISTICS_WRITE],
      }),
      all: [
        PERMISSIONS.LOGISTICS_READ,
        PERMISSIONS.LOGISTICS_REQUEST,
        PERMISSIONS.LOGISTICS_WRITE,
        PERMISSIONS.LOGISTICS_MASTER,
      ],
    },
  },
  {
    id: 'finance',
    label: 'Finance One',
    description: 'Expenses, invoices, and payment tracking',
    actions: withAll({
      view: [PERMISSIONS.FINANCE_READ],
      request: [PERMISSIONS.FINANCE_REQUEST],
      add: [PERMISSIONS.FINANCE_WRITE],
      delete: [PERMISSIONS.FINANCE_WRITE],
      verify: [PERMISSIONS.FINANCE_VERIFY],
      approve: [PERMISSIONS.FINANCE_APPROVE],
      pay: [PERMISSIONS.FINANCE_PAY],
      payoutReturn: [PERMISSIONS.FINANCE_PAYOUT_RETURN],
    }),
  },
  {
    id: 'mastersProducts',
    label: 'Master One: Products & Finance',
    description: 'Products, vendors, suppliers and expense categories',
    actions: withAll({
      view: [PERMISSIONS.MASTERS_PRODUCTS_READ],
      request: [PERMISSIONS.MASTERS_PRODUCTS_REQUEST],
      add: [PERMISSIONS.MASTERS_PRODUCTS_WRITE],
    }),
  },
  {
    id: 'mastersPeople',
    label: 'Master One: People & Documents',
    description: 'Contact Directory, document templates, signatures, forms and settings',
    actions: withAll({
      view: [PERMISSIONS.MASTERS_PEOPLE_READ],
      request: [PERMISSIONS.MASTERS_PEOPLE_REQUEST],
      add: [PERMISSIONS.MASTERS_PEOPLE_WRITE],
    }),
  },
  {
    id: 'platform',
    label: 'Operations Dashboard & Notifications',
    description: 'Cross-module review and alerts',
    actions: withAll({
      view: [PERMISSIONS.DASHBOARDS_READ, PERMISSIONS.NOTIFICATIONS_READ],
    }),
  },
  {
    id: 'deviceSchedule',
    label: 'Device Scheduling',
    description: 'Device availability, booking, HQ/City verification, and calendar blocks',
    actions: withAll({
      view: [PERMISSIONS.DEVICE_SCHEDULE_READ],
      book: [PERMISSIONS.DEVICE_SCHEDULE_BOOK],
      manage: [PERMISSIONS.DEVICE_SCHEDULE_MANAGE],
      transfer: [PERMISSIONS.DEVICE_SCHEDULE_TRANSFER],
      block: [PERMISSIONS.DEVICE_SCHEDULE_BLOCK],
      override: [PERMISSIONS.DEVICE_SCHEDULE_OVERRIDE],
      verifyLocation: [PERMISSIONS.DEVICE_SCHEDULE_VERIFY_LOCATION],
      hqMaster: [PERMISSIONS.HQ_MASTER],
    }),
  },
  {
    id: 'whatsapp',
    label: 'WhatsApp Centre',
    description:
      'Individual messages, bulk campaigns (maker-checker), team inbox, templates and consent',
    actions: withAll({
      view: [PERMISSIONS.WHATSAPP_READ],
      send: [PERMISSIONS.WHATSAPP_READ, PERMISSIONS.WHATSAPP_SEND],
      sendExternal: [
        PERMISSIONS.WHATSAPP_READ,
        PERMISSIONS.WHATSAPP_SEND,
        PERMISSIONS.WHATSAPP_SEND_EXTERNAL,
      ],
      request: [PERMISSIONS.WHATSAPP_READ, PERMISSIONS.WHATSAPP_CAMPAIGN_REQUEST],
      approve: [PERMISSIONS.WHATSAPP_READ, PERMISSIONS.WHATSAPP_CAMPAIGN_APPROVE],
      manage: [PERMISSIONS.WHATSAPP_READ, PERMISSIONS.WHATSAPP_MANAGE],
      viewPii: [PERMISSIONS.WHATSAPP_READ, PERMISSIONS.WHATSAPP_PII],
    }),
  },
];

/** Flat checkbox catalog (legacy / advanced) */
export const PERMISSION_CATALOG = MODULE_ACCESS_CATALOG.map((m) => ({
  group: m.label,
  items: ACCESS_ACTIONS.filter((a) => m.actions?.[a.id]?.length).map((a) => ({
    key: `${m.id}:${a.id}`,
    label: a.label,
    access: a.id,
    permissionKeys: m.actions[a.id],
  })),
})).concat([
  {
    group: 'Administration',
    items: [{ key: PERMISSIONS.ALL, label: 'Admin all Access', access: 'all' }],
  },
]);

export const ALL_PERMISSION_KEYS = [
  ...new Set(
    [
      ...MODULE_ACCESS_CATALOG.flatMap((m) => Object.values(m.actions || {}).flat()),
      PERMISSIONS.ALL,
      PERMISSIONS.USERS_READ,
      PERMISSIONS.USERS_WRITE,
      PERMISSIONS.AUDIT_READ,
      PERMISSIONS.IMPORTS_EXECUTE,
      PERMISSIONS.MASTERS_READ,
    ].filter(Boolean)
  ),
];
