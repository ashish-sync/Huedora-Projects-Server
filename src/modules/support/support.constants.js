export const SUPPORT_CATEGORIES = [
  { id: 'general', label: 'General enquiry', accountSpecific: false },
  { id: 'login_access', label: 'Account & login assistance', accountSpecific: false },
  { id: 'technical', label: 'Technical / module issue', accountSpecific: false },
  { id: 'account_data', label: 'Account-specific data or access', accountSpecific: true },
  { id: 'security_privacy', label: 'Security or privacy report', accountSpecific: false },
];

export const SUPPORT_MODULES = [
  { id: 'general', label: 'General / not sure' },
  { id: 'login', label: 'Login & access' },
  { id: 'camp_one', label: 'Camp One' },
  { id: 'client_one', label: 'Client One' },
  { id: 'asset_one', label: 'Asset One' },
  { id: 'document_one', label: 'Document One' },
  { id: 'finance', label: 'Finance' },
  { id: 'logistics', label: 'Logistics' },
  { id: 'master_one', label: 'Master One' },
  { id: 'notifications', label: 'Notifications / Email' },
  { id: 'other', label: 'Other' },
];

export const SUPPORT_STATUSES = ['received', 'acknowledged', 'closed'];

export const SUPPORT_ATTACHMENT_MAX_BYTES = Math.min(
  Number(process.env.SUPPORT_ATTACHMENT_MAX_BYTES || 5 * 1024 * 1024),
  10 * 1024 * 1024,
);

export const SUPPORT_ALLOWED_MIME = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'text/plain',
]);

export function supportInboxEmail() {
  return String(process.env.SUPPORT_INBOX_EMAIL || 'support@tylo.systems').trim().toLowerCase();
}

export function categoryRequiresAuth(categoryId) {
  const row = SUPPORT_CATEGORIES.find((c) => c.id === categoryId);
  return Boolean(row?.accountSpecific);
}
