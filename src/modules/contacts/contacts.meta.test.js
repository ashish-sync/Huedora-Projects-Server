import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildContactsMeta, CONTACT_VALIDATION_CHECKLIST } from './contacts.meta.js';
import { CONTACT_CATEGORIES, HEALTHCARE_WORKER_PROFESSIONS } from './contact.constants.js';

describe('contacts.meta (W4 CON-01 / CON-09)', () => {
  it('exposes contact categories and HCW professions', () => {
    const meta = buildContactsMeta();
    assert.equal(meta.version, 'contacts-meta-w4');
    assert.deepEqual(meta.contactCategories, CONTACT_CATEGORIES);
    assert.ok(!meta.directoryCreateCategories.includes('Vendor'));
    assert.deepEqual(meta.healthcareWorkerProfessions, HEALTHCARE_WORKER_PROFESSIONS);
  });

  it('documents validation checklist', () => {
    assert.ok(CONTACT_VALIDATION_CHECKLIST.some((r) => r.id === 'name'));
    assert.ok(CONTACT_VALIDATION_CHECKLIST.some((r) => r.id === 'email_or_phone'));
    const meta = buildContactsMeta();
    assert.equal(meta.validation.length, CONTACT_VALIDATION_CHECKLIST.length);
  });
});
