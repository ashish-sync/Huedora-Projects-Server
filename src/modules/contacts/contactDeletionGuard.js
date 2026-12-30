/**
 * Safeguard before soft-deleting a Contact Directory record (healthcare worker,
 * service provider, etc.).
 *
 * Blockers stop the delete outright:
 *   - camp payouts still unpaid (executed / submitted to Finance, not marked paid)
 *   - devices (Asset One) still in this contact's custody
 * Warnings need an explicit confirmation from the Super Admin:
 *   - upcoming camps still assigned to the contact
 *   - Document One agreements still waiting on signatures
 *   - workers listed under this contact as their Service Provider
 */
import { Contact } from './contact.model.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { Asset } from '../assets/asset.model.js';
import { Agreement } from '../agreements/agreement.model.js';
import { istTodayIso } from '../campOps/istTime.js';

const EXECUTED_STATUSES = new Set(['Marked Executed', 'Camp Completed', 'Executed', 'Completed']);
const OPEN_AGREEMENT_STATUSES = new Set(['DRAFT', 'SENT', 'PENDING']);
const CLOSED_ASSET_STATUSES = new Set(['Retired', 'Disposed', 'Scrapped', 'Lost']);
const MAX_ITEMS = 10;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function plain(row) {
  return row?.toObject ? row.toObject() : row || {};
}

function campLabel(camp) {
  return [camp.campId || String(camp._id), camp.campDate, camp.clientName].filter(Boolean).join(' · ');
}

function group(code, label, rows, toItem) {
  if (!rows.length) return null;
  return {
    code,
    label,
    count: rows.length,
    items: rows.slice(0, MAX_ITEMS).map(toItem),
  };
}

/** This contact itself, or a worker inside its record. */
const heldBy = (id) => [{ contactId: id }, { contactId: new RegExp(`^spe:${escapeRegex(id)}:`) }];

/** Camps assigned to this contact directly, or to an employee embedded under it. */
async function campsForContact(id) {
  return CampOpsCamp.find({
    isDeleted: false,
    $or: [
      { hcwContactId: id },
      { hcwContactId: new RegExp(`^spe:${escapeRegex(id)}:`) },
    ],
  });
}

export function campHasUnpaidPayout(camp) {
  const row = plain(camp);
  if (String(row.financePaymentStatus || '').toLowerCase() === 'paid') return false;
  const status = String(row.status || '').toLowerCase();
  if (status === 'rejected') return false;
  const executed = EXECUTED_STATUSES.has(String(row.executionStatus || '').trim());
  const inFinance = Boolean(row.submittedToFinanceAt || row.paymentSubmitStatus);
  // A cancelled camp keeps its HCW, and most have nothing to pay.
  if (status === 'cancelled') {
    return inFinance && ['campAmount', 'travelling', 'overtimeExpense', 'otherExpenses'].some((key) => Number(row[key]) > 0);
  }
  return executed || inFinance;
}

export function campIsUpcoming(camp, todayIso) {
  const row = plain(camp);
  const status = String(row.status || '').toLowerCase();
  if (status === 'cancelled' || status === 'rejected') return false;
  if (EXECUTED_STATUSES.has(String(row.executionStatus || '').trim())) return false;
  const date = String(row.campDate || '').slice(0, 10);
  return Boolean(date) && date >= todayIso;
}

/**
 * @returns {Promise<{ blockers: object[], warnings: object[], canDelete: boolean, needsConfirmation: boolean }>}
 */
export async function contactDeletionCheck(contactOrId, { now = new Date() } = {}) {
  const contact = typeof contactOrId === 'object' ? plain(contactOrId) : null;
  const id = String(contact?._id || contactOrId || '').trim();
  const todayIso = istTodayIso(now);

  const [camps, assets, agreements, linkedWorkers] = await Promise.all([
    campsForContact(id),
    Asset.find({ isDeleted: false, $or: heldBy(id) }),
    Agreement.find({ isDeleted: false, $or: heldBy(id) }),
    Contact.find({ isDeleted: false, serviceProviderContactId: id }),
  ]);

  const unpaid = camps.map(plain).filter(campHasUnpaidPayout);
  const upcoming = camps.map(plain).filter((camp) => campIsUpcoming(camp, todayIso));
  const custody = assets.map(plain).filter((a) => !CLOSED_ASSET_STATUSES.has(String(a.status || '').trim()));
  const openAgreements = agreements
    .map(plain)
    .filter((a) => OPEN_AGREEMENT_STATUSES.has(String(a.status || '').toUpperCase()));
  const embeddedEmployees = Array.isArray(contact?.providerEmployees) ? contact.providerEmployees : [];
  const workers = [
    ...linkedWorkers.map(plain).map((w) => ({ id: String(w._id), label: w.name || w.contact || String(w._id) })),
    ...embeddedEmployees.map((e, i) => ({ id: `employee-${i + 1}`, label: e?.name || e?.mobile || `Employee ${i + 1}` })),
  ];

  const blockers = [
    group('UNPAID_PAYOUTS', 'Camp payouts not yet paid', unpaid, (c) => ({
      id: String(c._id),
      label: campLabel(c),
    })),
    group('DEVICES_IN_CUSTODY', 'Devices still in their custody', custody, (a) => ({
      id: String(a._id),
      label: [a.assetTag || a.serialNumber || a.name || String(a._id), a.name && a.assetTag ? a.name : '']
        .filter(Boolean)
        .join(' · '),
    })),
  ].filter(Boolean);

  const warnings = [
    group('UPCOMING_CAMPS', 'Upcoming camps still assigned', upcoming, (c) => ({
      id: String(c._id),
      label: campLabel(c),
    })),
    group('OPEN_AGREEMENTS', 'Agreements waiting on signatures', openAgreements, (a) => ({
      id: String(a._id),
      label: [a.agreementNumber || a.title || a.documentName || String(a._id), a.status].filter(Boolean).join(' · '),
    })),
    workers.length
      ? {
        code: 'PROVIDER_WORKERS',
        label: 'Workers listed under this Service Provider',
        count: workers.length,
        items: workers.slice(0, MAX_ITEMS),
      }
      : null,
  ].filter(Boolean);

  return {
    blockers,
    warnings,
    canDelete: blockers.length === 0,
    needsConfirmation: warnings.length > 0,
  };
}
