/** Server-side master entity catalog for MASTER_ADD validation. */

import { isValidEmail, isValidPhone } from '../../utils/identityNormalize.js';
import { normalizeSupplyCategory } from '../contacts/contact.constants.js';
import { normalizeContactPayload } from '../contacts/contact.model.js';
import { readPersonalDetails } from '../common/personalDetails.js';

export const MASTER_MODULES = ['inventory', 'movement', 'document', 'camp'];

export const MASTER_ENTITY_IDS = [
  'products',
  'vendors',
  'parties',
  'expense-categories',
  'contacts',
  'templates',
  'signatures',
  'pin-codes',
];

/** entityId → module */
export const MASTER_ENTITY_MODULE = {
  products: 'inventory',
  vendors: 'movement',
  parties: 'movement',
  'expense-categories': 'movement',
  contacts: 'document',
  templates: 'document',
  signatures: 'document',
  'pin-codes': 'camp',
};

export const MASTER_REQUIRED_FIELDS = {
  products: ['model', 'productType', 'brand'],
  vendors: ['name', 'supplyCategory'],
  parties: ['name', 'partyType'],
  'expense-categories': ['code', 'name'],
  contacts: ['name'],
  templates: ['name', 'documentType', 'signingType'],
  signatures: ['name', 'roleLabel', 'typedName'],
  'pin-codes': ['pinCode'],
};

export function moduleForEntity(entityId) {
  return MASTER_ENTITY_MODULE[entityId] || '';
}

export function validateMasterAddPayload(entityId, payload = {}) {
  if (!MASTER_ENTITY_IDS.includes(entityId)) {
    return 'Unknown master entity';
  }
  const required = MASTER_REQUIRED_FIELDS[entityId] || [];
  for (const key of required) {
    const v = payload[key];
    if (v == null || String(v).trim() === '') {
      return `${key} is required`;
    }
  }
  if (entityId === 'contacts') {
    const email = String(payload.email || '').trim();
    const phone = String(payload.contact || payload.phone || '').trim();
    if (!email && !phone) return 'Email or mobile number is required for a contact';
    if (email && !isValidEmail(email)) {
      return 'Email must include @ and a valid domain suffix (e.g. .com, .in, .net)';
    }
    if (phone && !isValidPhone(phone)) return 'Mobile number must be exactly 10 digits';
    // The checks the Contact Directory makes on saving, so a request cannot pass now and fail at approval.
    try {
      normalizeContactPayload(payload, { validate: true });
      readPersonalDetails(payload);
    } catch (err) {
      return err.message;
    }
  }
  if (entityId === 'pin-codes') {
    if (!/^\d{6}$/.test(String(payload.pinCode).replace(/\D+/g, ''))) return 'PIN Code must be 6 digits';
    // Adding the PIN looks both up by id, so a typed name alone could never be approved.
    if (!String(payload.stateId || '').trim()) return 'Select a State from the list';
    if (!String(payload.districtId || '').trim()) return 'Select a District from the list';
  }
  if (entityId === 'parties' && payload.partyType === 'Vendor' && !String(payload.supplyCategory || '').trim()) {
    return 'Choose Vendor Master to add a vendor';
  }
  if (entityId === 'vendors' && !normalizeSupplyCategory(payload.supplyCategory)) {
    return 'Choose or name a supply category';
  }
  if (entityId === 'parties' || entityId === 'vendors') {
    const email = String(payload.email || '').trim();
    const phone = String(payload.phone || '').trim();
    if (email && !isValidEmail(email)) {
      return 'Email must include @ and a valid domain suffix (e.g. .com, .in, .net)';
    }
    if (phone && !isValidPhone(phone)) return 'Mobile number must be exactly 10 digits';
  }
  return '';
}
