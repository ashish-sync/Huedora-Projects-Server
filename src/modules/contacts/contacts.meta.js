/**
 * CON-01 / CON-09 — Contacts meta (W4).
 */

import {
  CONTACT_CATEGORIES,
  RESOURCE_TYPES,
  HCW_RESOURCE_TYPES,
  PROFESSIONS,
  CLIENT_PROFESSIONS,
  VENDOR_PROFESSIONS,
  HEALTHCARE_WORKER_PROFESSIONS,
  SUPPLY_CATEGORIES,
  professionPicklistKey,
} from './contact.constants.js';

/** Declarative validation snapshot matching normalizeContactPayload(validate:true). */
export const CONTACT_VALIDATION_CHECKLIST = Object.freeze([
  { id: 'name', field: 'name', required: true, label: 'Name' },
  { id: 'contact_category', field: 'contactCategory', required: true, label: 'Contact Category' },
  {
    id: 'resource_type',
    field: 'resourceType',
    requiredWhenCategory: ['Resource', 'Healthcare Worker'],
    label: 'Resource Type',
  },
  {
    id: 'organisation',
    field: 'organisationName',
    requiredWhenCategory: ['Client'],
    label: 'Organisation',
  },
  {
    id: 'supply_category',
    field: 'supplyCategory',
    requiredWhenCategory: ['Vendor'],
    label: 'Supply Category',
  },
  { id: 'email_or_phone', field: 'email|contact', required: true, label: 'Email or Contact number' },
]);

export function buildContactsMeta() {
  return {
    version: 'contacts-meta-w4',
    contactCategories: CONTACT_CATEGORIES,
    directoryCreateCategories: CONTACT_CATEGORIES.filter((c) => c !== 'Vendor'),
    resourceTypes: RESOURCE_TYPES,
    hcwResourceTypes: HCW_RESOURCE_TYPES,
    professions: PROFESSIONS,
    clientProfessions: CLIENT_PROFESSIONS,
    vendorProfessions: VENDOR_PROFESSIONS,
    healthcareWorkerProfessions: HEALTHCARE_WORKER_PROFESSIONS,
    supplyCategories: SUPPLY_CATEGORIES,
    professionsByCategory: {
      Resource: PROFESSIONS,
      Client: CLIENT_PROFESSIONS,
      Vendor: VENDOR_PROFESSIONS,
      'Healthcare Worker': HEALTHCARE_WORKER_PROFESSIONS,
    },
    picklistKeys: {
      Resource: professionPicklistKey('Resource'),
      Client: professionPicklistKey('Client'),
      Vendor: professionPicklistKey('Vendor'),
      'Healthcare Worker': professionPicklistKey('Healthcare Worker'),
    },
    validation: CONTACT_VALIDATION_CHECKLIST,
  };
}
