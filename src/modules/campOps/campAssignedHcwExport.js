import { Contact } from '../contacts/contact.model.js';
import { isServiceProviderContact } from '../contacts/contact.constants.js';
import {
  embeddedServiceProviderId,
  findEmbeddedProviderEmployee,
} from '../contacts/campPayoutPayee.js';

function contactPhone(contact = {}) {
  return String(contact.contact || contact.mobile || '').trim();
}

function contactDisplayName(contact = {}) {
  return String(contact.name || '').trim();
}

function contactResourceType(contact = {}) {
  return String(contact.resourceType || '').trim();
}

function emptyHcwDetails(camp = {}) {
  return {
    hcwName: String(camp?.hcwName || '').trim(),
    hcwContact: String(camp?.hcwContact || '').trim(),
    hcwCategory: String(camp?.hcwCategory || '').trim(),
    hcwResourceType: '',
    hcwServiceProviderName: '',
  };
}

/**
 * Resolve live Contact Directory identity for an assigned camp HCW.
 * Used by exports so Change HCW updates appear even when denormalized
 * camp.hcwName / hcwContact lagged behind hcwContactId.
 *
 * Also resolves Resource Type and, when the HCW works under an agency,
 * the Service Provider employer name.
 */
export function assignedHcwDetailsFromContacts(camp = {}, contactsById = new Map()) {
  const assignmentId = String(camp?.hcwContactId || '').trim();
  if (!assignmentId) return emptyHcwDetails(camp);

  const embeddedProviderId = embeddedServiceProviderId(assignmentId);
  if (embeddedProviderId) {
    const provider = contactsById.get(embeddedProviderId) || null;
    const employee = findEmbeddedProviderEmployee(provider, assignmentId);
    const providerName = contactDisplayName(provider);
    if (employee) {
      return {
        hcwName: contactDisplayName(employee) || String(camp?.hcwName || '').trim(),
        hcwContact: contactPhone(employee) || String(camp?.hcwContact || '').trim(),
        hcwCategory: String(camp?.hcwCategory || '').trim(),
        hcwResourceType: 'Service Provider',
        hcwServiceProviderName: providerName,
      };
    }
    return {
      hcwName: providerName || String(camp?.hcwName || '').trim(),
      hcwContact: contactPhone(provider) || String(camp?.hcwContact || '').trim(),
      hcwCategory: String(camp?.hcwCategory || '').trim(),
      hcwResourceType: contactResourceType(provider) || 'Service Provider',
      hcwServiceProviderName: providerName,
    };
  }

  const contact = contactsById.get(assignmentId) || null;
  if (!contact) return emptyHcwDetails(camp);

  const resourceType = contactResourceType(contact);
  const linkedProviderId = String(contact.serviceProviderContactId || '').trim();
  const linkedProvider = linkedProviderId ? (contactsById.get(linkedProviderId) || null) : null;

  let serviceProviderName = '';
  if (isServiceProviderContact(contact)) {
    // Assigned party is the agency itself.
    serviceProviderName = contactDisplayName(contact);
  } else if (linkedProvider) {
    serviceProviderName = contactDisplayName(linkedProvider);
  }

  return {
    hcwName: contactDisplayName(contact) || String(camp?.hcwName || '').trim(),
    hcwContact: contactPhone(contact) || String(camp?.hcwContact || '').trim(),
    hcwCategory: String(camp?.hcwCategory || '').trim(),
    hcwResourceType: resourceType,
    hcwServiceProviderName: serviceProviderName,
  };
}

async function loadContactsByIds(ids = []) {
  const unique = [...new Set(ids.map((id) => String(id || '').trim()).filter(Boolean))];
  if (!unique.length) return new Map();
  const rows = await Contact.find({ _id: { $in: unique }, isDeleted: false });
  return new Map(rows.map((row) => [String(row._id), row]));
}

/**
 * Overlay live Contact Directory HCW name/phone/resource onto camp rows for export.
 * Does not mutate Mongo — returns plain objects for spreadsheet builders.
 */
export async function enrichCampsAssignedHcwForExport(camps = []) {
  const list = Array.isArray(camps) ? camps : [];
  if (!list.length) return [];

  const directIds = [];
  const providerIds = new Set();
  for (const camp of list) {
    const assignmentId = String(camp?.hcwContactId || '').trim();
    if (!assignmentId) continue;
    const embeddedProviderId = embeddedServiceProviderId(assignmentId);
    if (embeddedProviderId) {
      providerIds.add(embeddedProviderId);
      continue;
    }
    directIds.push(assignmentId);
  }

  const contactsById = await loadContactsByIds(directIds);
  for (const contact of contactsById.values()) {
    const linked = String(contact.serviceProviderContactId || '').trim();
    if (linked) providerIds.add(linked);
  }
  const providersById = await loadContactsByIds([...providerIds]);
  for (const [id, contact] of providersById.entries()) {
    contactsById.set(id, contact);
  }

  return list.map((camp) => {
    const plain = camp?.toObject ? camp.toObject() : { ...camp };
    const live = assignedHcwDetailsFromContacts(plain, contactsById);
    return {
      ...plain,
      hcwName: live.hcwName,
      hcwContact: live.hcwContact,
      hcwCategory: live.hcwCategory || plain.hcwCategory || '',
      hcwResourceType: live.hcwResourceType || '',
      hcwServiceProviderName: live.hcwServiceProviderName || '',
    };
  });
}
