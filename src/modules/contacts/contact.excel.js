/** Contact Directory excel columns — aligned with Directory Record form labels. */

import { isServiceProviderContact } from './contact.constants.js';
import { QIE_INDICATORS } from '../qie/qieStatus.js';
import { compareNames } from '../../utils/compareNames.js';
import { formatDate } from '../../utils/dateFormat.js';
import { cleanPhone, normalizePhone } from '../../utils/identityNormalize.js';

/**
 * Sample / export headers mirror the Directory Record form.
 *
 * Rules:
 * - Individual / Full-Time never carry a Service Provider (agency) link in Excel.
 * - Service Provider agencies are created in the form only.
 * - Once a Service Provider exists, Excel may add Employee Details under that agency
 *   (matched by Full Name / Email ID / Contact Number).
 *
 * Employee Contact Number / Employee Profession / Role are uniquely named so Excel
 * can map them (form labels "Contact Number" / "Profession / Role" already exist
 * on the main contact).
 */
export const CONTACT_HEADERS = [
  'Full Name',
  'Email ID',
  'Contact Number',
  'Contact Category',
  'Association',
  'Profession / Role',
  'Date of Birth',
  'Street Address',
  'State',
  'City / District',
  'PIN Code',
  'PAN Number',
  'Aadhaar Number',
  'UPI ID',
  'IFSC Code',
  'Bank Name',
  'Account Number',
  'Employee Full Name',
  'Employee Contact Number',
  'Employee Profession / Role',
  'Employee Date of Birth',
  'Employee PIN Code',
  'Employee City',
  'Employee State',
];

/** Optional details an Excel row can add to someone already on the list; blank cells change nothing. */
const EMPLOYEE_DETAILS = ['dateOfBirth', 'pinCode', 'city', 'state'];

/** Download-only document status columns. The sample sheet and import ignore them. */
export const CONTACT_DOCUMENT_HEADERS = [
  'Aadhaar Card – Front',
  'Aadhaar Card – Back',
  'PAN Card',
  'Passbook / Cheque',
  'Educational Certificate',
  'Resume',
];

/** Download-only first columns: who the person is and how they reach us. Import ignores them. */
export const CONTACT_LEAD_HEADERS = ['Contact Name (view only)', 'Service Provider (view only)'];

export const CONTACT_EXPORT_HEADERS = [
  ...CONTACT_LEAD_HEADERS,
  ...CONTACT_HEADERS,
  ...CONTACT_DOCUMENT_HEADERS,
];

export const DOC_STATUS_NOT_PRESENT = 'Not Present';
export const DOC_STATUS_PRESENT = 'Present';

/** Educational Certificate wording; ticks match the Contact Directory screen. */
export const CERT_STATUS_REVIEW_PENDING = 'Review pending';
export const CERT_STATUS_REJECTED = 'Rejected';
export const CERT_STATUS_SINGLE_TICK = 'Single Tick';
export const CERT_STATUS_DOUBLE_TICK = 'Double Tick';

export function resolveBinaryDocumentStatus(url = '') {
  return String(url || '').trim() ? DOC_STATUS_PRESENT : DOC_STATUS_NOT_PRESENT;
}

/**
 * Same order of precedence as the tick beside the name in Contact Directory:
 * TYLO Certified → Double Tick, verified → Single Tick, red (rejected, discrepancy or
 * failed) → Rejected, and any other uploaded certificate → Review pending.
 */
export function resolveEducationalCertificateStatus(url = '', qieSummary = null, tyloCertified = false) {
  if (tyloCertified) return CERT_STATUS_DOUBLE_TICK;
  if (!String(url || '').trim()) return DOC_STATUS_NOT_PRESENT;
  const indicator = String(qieSummary?.indicator || '').trim().toLowerCase();
  if (indicator === QIE_INDICATORS.GREEN) return CERT_STATUS_SINGLE_TICK;
  if (indicator === QIE_INDICATORS.RED) return CERT_STATUS_REJECTED;
  return CERT_STATUS_REVIEW_PENDING;
}

export const CONTACT_HEADER_INDEX = Object.freeze(
  Object.fromEntries(CONTACT_HEADERS.map((h, i) => [h, i])),
);

function contactToExportCells(c = {}, employee = null) {
  const emp = employee && typeof employee === 'object' ? employee : null;
  // The certificate belongs to the employee; the other documents belong to the agency.
  const eduUrl = emp ? emp.educationalQualificationUrl : c.educationalQualificationUrl;
  const eduQie = emp ? emp.educationalQie : c.educationalQie;
  // Each person earns TYLO Certified themselves: an agency's flag never marks its employees.
  const tyloCertified = Boolean(emp ? emp.tyloCertified : c.tyloCertified);
  const through = emp ? c.name : c.serviceProviderName || '';
  return [
    emp ? String(emp.name || '').trim() : c.name || '',
    through || '',
    c.name || '',
    c.email || '',
    cleanPhone(c.contact || c.mobile),
    c.contactCategory || '',
    c.resourceType || '',
    c.profession || '',
    c.dateOfBirth ? formatDate(c.dateOfBirth) : '',
    c.address || '',
    c.state || '',
    c.city || '',
    c.pinCode || '',
    c.panNumber || '',
    c.aadhaarNumber || '',
    c.upiId || '',
    c.ifscCode || '',
    c.bankName || '',
    c.accountNumber || '',
    emp ? String(emp.name || '').trim() : '',
    emp ? cleanPhone(emp.mobile || emp.contact) : '',
    emp ? String(emp.profession || '').trim() : '',
    emp?.dateOfBirth ? formatDate(emp.dateOfBirth) : '',
    emp?.pinCode || '',
    emp?.city || '',
    emp?.state || '',
    resolveBinaryDocumentStatus(c.aadhaarFrontUrl),
    resolveBinaryDocumentStatus(c.aadhaarBackUrl),
    resolveBinaryDocumentStatus(c.panCardCopyUrl),
    resolveBinaryDocumentStatus(c.passbookCopyUrl),
    resolveEducationalCertificateStatus(eduUrl, eduQie, tyloCertified),
    resolveBinaryDocumentStatus(c.resumeUrl),
  ];
}

/** Normalize one embedded employee from import/export cells. */
export function normalizeImportEmployee({
  name = '',
  mobile = '',
  profession = '',
} = {}) {
  const empName = String(name || '').trim();
  // Never cut to 10 digits here: that used to turn 0/+91 numbers into wrong ones.
  const empMobile = cleanPhone(mobile);
  const empProfession = String(profession || '').trim();
  if (!empName && !empMobile) return null;
  return {
    name: empName,
    mobile: empMobile,
    profession: empProfession,
  };
}

/** Older imports kept the first 10 digits of 0… / 91… numbers, losing the end. */
function isCutShortVersionOf(saved, phone) {
  const old = String(saved || '').trim();
  return /^\d{10}$/.test(old) && ['0', '91', '910', '0091'].some((prefix) => `${prefix}${phone}`.slice(0, 10) === old);
}

/**
 * Merge an imported employee into a Service Provider roster (by mobile, else name).
 * Same name with a cut-short number is the same person: the full number replaces it.
 * Returns true when the roster changed.
 */
export function mergeProviderEmployee(contact, employee) {
  const emp = normalizeImportEmployee(employee || {});
  if (!emp || !contact) return false;
  const details = Object.fromEntries(EMPLOYEE_DETAILS.filter((key) => employee[key]).map((key) => [key, employee[key]]));
  const roster = Array.isArray(contact.providerEmployees)
    ? contact.providerEmployees.map((row) => ({ ...row }))
    : [];
  const phone = normalizePhone(emp.mobile);
  const nameKey = String(emp.name || '').trim().toLowerCase();
  const idx = roster.findIndex((row) => {
    const rowPhone = normalizePhone(row?.mobile || row?.contact || '');
    if (phone && rowPhone && phone === rowPhone) return true;
    const sameName = nameKey && String(row?.name || '').trim().toLowerCase() === nameKey;
    if (sameName && (!phone || isCutShortVersionOf(row?.mobile || row?.contact, phone))) return true;
    return false;
  });
  if (idx >= 0) {
    const prev = roster[idx];
    roster[idx] = {
      ...prev,
      name: emp.name || prev.name || '',
      mobile: emp.mobile || prev.mobile || '',
      profession: emp.profession || prev.profession || '',
      ...details,
    };
  } else {
    roster.push({
      id: `emp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      name: emp.name,
      mobile: emp.mobile,
      profession: emp.profession,
      ...details,
      educationalQualificationUrl: '',
      addedAt: new Date().toISOString(),
    });
  }
  contact.providerEmployees = roster;
  return true;
}

/**
 * Flatten Contact Directory for Excel download.
 * Service Provider rows expand one export line per embedded employee (Employee Details columns).
 * Individual / Full-Time never export an agency link column.
 */
export function buildContactExportRows(contacts = []) {
  const list = Array.isArray(contacts) ? contacts : [];
  const rows = [];
  for (const c of list) {
    if (isServiceProviderContact(c)) {
      const employees = Array.isArray(c.providerEmployees) ? c.providerEmployees : [];
      const exportEmployees = employees.filter((emp) => {
        const name = String(emp?.name || '').trim();
        const mobile = String(emp?.mobile || emp?.contact || '').trim();
        return Boolean(name || mobile);
      });

      if (!exportEmployees.length) {
        rows.push(contactToExportCells(c, null));
      } else {
        for (const emp of exportEmployees) {
          rows.push(contactToExportCells(c, emp));
        }
      }
      continue;
    }

    rows.push(contactToExportCells(c, null));
  }

  return rows.sort((a, b) => compareNames(String(a[0]), String(b[0])));
}

export const CONTACT_SAMPLE_ROWS = [
  // Resource
  [
    'Dr. Ananya Rao',
    'ananya@example.com',
    '9876543210',
    'Resource',
    'Full-Time',
    'Doctor',
    '12-01-1988',
    '12 Health Park Road',
    'Telangana',
    'Hyderabad',
    '500081',
    'ABCDE1234F',
    '123456789012',
    'ananya@upi',
    'HDFC0001234',
    'HDFC Bank',
    '123456789012',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
  ],
  // Client — organization correlated from Full Name on import
  [
    'City Hospital',
    'ops@cityhospital.example',
    '9123456780',
    'Client',
    '',
    '',
    '',
    '',
    'Maharashtra',
    'Mumbai',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
  ],
  // Healthcare Worker Individual — no agency, no employee columns
  [
    'Anita Desai',
    'anita@example.com',
    '9111000002',
    'Healthcare Worker',
    'Individual',
    'Doctor',
    '03-07-1991',
    '5 Clinic Road',
    'Maharashtra',
    'Pune',
    '411001',
    'BBBBB2222B',
    '345678901234',
    'anita@upi',
    'HDFC0002222',
    'HDFC Bank',
    '112233445566',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
  ],
  // Add employee under an EXISTING Service Provider (agency must already exist in Directory).
  // Full Name / Email / Contact Number identify the agency; Employee* columns add roster staff.
  [
    'Care Staffing Agency',
    'ops@carestaff.example',
    '9000000001',
    'Healthcare Worker',
    'Service Provider',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    'Ravi Kumar',
    '9111000001',
    'Nurse',
    '15-08-1995',
    '411001',
    'Pune',
    'Maharashtra',
  ],
];
