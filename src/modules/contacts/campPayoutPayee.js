import { Contact } from './contact.model.js';
import { isServiceProviderContact } from './contact.constants.js';
import { toSignedUploadUrl } from '../files/file.routes.js';

/** Embedded roster employee ids look like `spe:<providerId>:<employeeId>`. */
export function embeddedServiceProviderId(assignmentId = '') {
  const raw = String(assignmentId || '').trim();
  if (!raw.startsWith('spe:')) return '';
  const parts = raw.split(':');
  return String(parts[1] || '').trim();
}

export function embeddedServiceProviderEmployeeId(assignmentId = '') {
  const raw = String(assignmentId || '').trim();
  if (!raw.startsWith('spe:')) return '';
  const parts = raw.split(':');
  return parts.slice(2).join(':').trim();
}

export function findEmbeddedProviderEmployee(provider, assignmentId = '') {
  const employees = Array.isArray(provider?.providerEmployees) ? provider.providerEmployees : [];
  if (!employees.length) return null;
  const employeeId = embeddedServiceProviderEmployeeId(assignmentId);
  if (!employeeId) return null;
  const byId = employees.find((emp) => String(emp?.id || '').trim() === employeeId);
  if (byId) return byId;
  return employees.find((emp) => {
    const name = String(emp?.name || '').trim();
    const mobile = String(emp?.mobile || emp?.contact || '').trim();
    return `${name}:${mobile}` === employeeId;
  }) || null;
}

export function campAmountFromContact(contact) {
  const n = Number(contact?.campAmount);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Camp Payout amount for the assigned HCW.
 * Service Provider agencies are paid via the agency bank profile, but the rate
 * lives on the assigned employee (roster row or linked staff contact).
 */
export function campAmountForAssignedHcw({
  assignmentId = '',
  assignedContact = null,
  payeeContact = null,
} = {}) {
  const assignedId = String(assignmentId || assignedContact?._id || '').trim();
  const provider = payeeContact
    || (isServiceProviderContact(assignedContact) ? assignedContact : null);
  const employee = findEmbeddedProviderEmployee(provider, assignedId);
  if (employee) {
    return campAmountFromContact(employee) || campAmountFromContact(provider);
  }
  return campAmountFromContact(assignedContact);
}

export function payeeBankFieldsFromContact(contact, { signUrls = false } = {}) {
  if (!contact) {
    return {
      bankName: '',
      accountNumber: '',
      ifscCode: '',
      panCardCopyUrl: '',
      passbookCopyUrl: '',
    };
  }
  const row = contact.toObject ? contact.toObject() : contact;
  const panCardCopyUrl = String(row.panCardCopyUrl || '').trim();
  const passbookCopyUrl = String(row.passbookCopyUrl || '').trim();
  return {
    bankName: String(row.bankName || '').trim(),
    accountNumber: String(row.accountNumber || '').trim(),
    ifscCode: String(row.ifscCode || '').trim(),
    panCardCopyUrl: signUrls ? signContactUploadUrl(panCardCopyUrl) : panCardCopyUrl,
    passbookCopyUrl: signUrls ? signContactUploadUrl(passbookCopyUrl) : passbookCopyUrl,
  };
}

function signContactUploadUrl(url = '') {
  return toSignedUploadUrl(url);
}

/**
 * Resolve who gets paid for a camp assignment.
 * Service Provider path → agency contact; otherwise the assigned HCW.
 */
export function resolveCampPayoutPayee({
  assignmentId = '',
  assignedContact = null,
  contactsById = new Map(),
} = {}) {
  const assignedId = String(assignmentId || assignedContact?._id || '').trim();
  const assigned = assignedContact
    || (assignedId && !assignedId.startsWith('spe:') ? contactsById.get(assignedId) : null)
    || null;

  const embeddedProviderId = embeddedServiceProviderId(assignedId);
  const linkedProviderId = String(
    assigned?.serviceProviderContactId
      || assignedContact?.serviceProviderContactId
      || '',
  ).trim();
  const providerId = embeddedProviderId || linkedProviderId;

  if (providerId) {
    const provider = contactsById.get(String(providerId)) || null;
    return {
      assignedContact: assigned,
      payeeContact: provider,
      payeeContactId: provider?._id || providerId,
      payeeName: String(provider?.name || assigned?.serviceProviderName || '').trim(),
      payeeIsServiceProvider: true,
    };
  }

  if (isServiceProviderContact(assigned)) {
    return {
      assignedContact: assigned,
      payeeContact: assigned,
      payeeContactId: assigned?._id || null,
      payeeName: String(assigned?.name || '').trim(),
      payeeIsServiceProvider: true,
    };
  }

  return {
    assignedContact: assigned,
    payeeContact: assigned,
    payeeContactId: assigned?._id || null,
    payeeName: String(assigned?.name || '').trim(),
    payeeIsServiceProvider: false,
  };
}

/** What the payee rules read. Bank details, documents and the rest stay in the database. */
const PAYEE_NAME_FIELDS = 'name contact mobile contactCategory resourceType isDeleted '
  + 'serviceProviderContactId serviceProviderName providerEmployees';

async function loadContactsByIds(ids = [], { includeDeleted = false, fields = '' } = {}) {
  const unique = [...new Set(ids.map((id) => String(id || '').trim()).filter(Boolean))];
  if (!unique.length) return new Map();
  const filter = { _id: { $in: unique } };
  if (!includeDeleted) filter.isDeleted = false;
  const query = Contact.find(filter);
  const rows = await (fields ? query.select(fields) : query);
  return new Map(rows.map((row) => [String(row._id), row]));
}

/**
 * Enrich camp payout summaries with payee identity + bank/KYC from Contact Directory.
 * Deleted contacts are still read here (flagged payeeContactDeleted) so a payout that
 * is already due can be paid even if the worker was later removed from the directory.
 * `bank: false` leaves out bank details and documents, for lists that only need names.
 */
export async function enrichCampPayoutsWithPayee(summaries = [], { bank = true } = {}) {
  const loadOptions = { includeDeleted: true, fields: bank ? '' : PAYEE_NAME_FIELDS };
  const assignmentIds = summaries
    .map((row) => String(row?.hcwContactId || '').trim())
    .filter(Boolean);

  const directIds = assignmentIds.filter((id) => !id.startsWith('spe:'));
  const contactsById = await loadContactsByIds(directIds, loadOptions);

  const providerIds = new Set();
  for (const id of assignmentIds) {
    const embedded = embeddedServiceProviderId(id);
    if (embedded) providerIds.add(embedded);
  }
  for (const contact of contactsById.values()) {
    const linked = String(contact.serviceProviderContactId || '').trim();
    if (linked) providerIds.add(linked);
  }

  const providersById = await loadContactsByIds([...providerIds], loadOptions);
  for (const [id, contact] of providersById.entries()) {
    contactsById.set(id, contact);
  }

  // One person can have many camps: work out their bank details once.
  const bankByPayee = new Map();
  const bankFieldsOf = (payee) => {
    if (!bankByPayee.has(payee)) bankByPayee.set(payee, payeeBankFieldsFromContact(payee, { signUrls: true }));
    return bankByPayee.get(payee);
  };

  return summaries.map((row) => {
    const assignmentId = String(row?.hcwContactId || '').trim();
    const embeddedProviderId = embeddedServiceProviderId(assignmentId);
    const assignedContact = embeddedProviderId
      ? null
      : (contactsById.get(assignmentId) || null);
    const resolved = resolveCampPayoutPayee({
      assignmentId,
      assignedContact,
      contactsById,
    });
    const payee = resolved.payeeContact;
    const fallbackName = String(row.hcwName || '').trim();
    const embeddedEmployee = embeddedProviderId
      ? findEmbeddedProviderEmployee(contactsById.get(embeddedProviderId), assignmentId)
      : null;
    const liveAssignedName = String(
      embeddedEmployee?.name
      || resolved.assignedContact?.name
      || '',
    ).trim() || fallbackName;
    const liveAssignedContact = String(
      embeddedEmployee?.mobile
      || embeddedEmployee?.contact
      || resolved.assignedContact?.contact
      || resolved.assignedContact?.mobile
      || row.hcwContact
      || '',
    ).trim();

    return {
      ...row,
      hcwName: liveAssignedName,
      hcwContact: liveAssignedContact || row.hcwContact || '',
      payeeContactId: resolved.payeeContactId || '',
      payeeName: resolved.payeeName || liveAssignedName,
      payeeIsServiceProvider: Boolean(resolved.payeeIsServiceProvider),
      assignedHcwName: liveAssignedName,
      payeeContactDeleted: Boolean(payee?.isDeleted),
      assignedContactDeleted: Boolean(resolved.assignedContact?.isDeleted),
      ...(bank ? bankFieldsOf(payee) : {}),
    };
  });
}

export async function resolveCampPayoutPayeeContact(assignmentId) {
  const id = String(assignmentId || '').trim();
  if (!id) {
    return resolveCampPayoutPayee({});
  }

  const embeddedProviderId = embeddedServiceProviderId(id);
  const idsToLoad = embeddedProviderId ? [embeddedProviderId] : [id];
  const contactsById = await loadContactsByIds(idsToLoad);

  let assignedContact = embeddedProviderId ? null : contactsById.get(id) || null;
  const linkedProviderId = String(assignedContact?.serviceProviderContactId || '').trim();
  if (linkedProviderId && !contactsById.has(linkedProviderId)) {
    const providers = await loadContactsByIds([linkedProviderId]);
    for (const [pid, contact] of providers.entries()) contactsById.set(pid, contact);
  }

  return resolveCampPayoutPayee({
    assignmentId: id,
    assignedContact,
    contactsById,
  });
}
