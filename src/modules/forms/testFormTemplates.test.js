import assert from 'node:assert/strict';
import test from 'node:test';
import { NON_TEST_FIELD_KEYS } from '../campOps/campConsent.constants.js';
import { normalizeFormPayload } from './form.model.js';
import { TEST_FORM_TEMPLATES } from './testFormTemplates.js';

test('every ready-made test form saves unchanged and all its fields reach the patient step', () => {
  assert.equal(new Set(TEST_FORM_TEMPLATES.map((row) => row.code)).size, TEST_FORM_TEMPLATES.length);
  for (const template of TEST_FORM_TEMPLATES) {
    const saved = normalizeFormPayload(template);
    assert.equal(saved.code, template.code);
    assert.deepEqual(saved.fields.map((field) => [field.key, field.type, field.options]), template.fields.map((field) => [field.key, field.type, field.options]));
    for (const field of template.fields) {
      assert.ok(!NON_TEST_FIELD_KEYS.includes(field.key), `${template.code}: ${field.key}`);
      assert.ok(field.options.every((option) => !option.includes(',')), 'Form Master splits options at commas');
      if (field.type === 'number') assert.ok(field.min < field.max, `${template.code}: ${field.key}`);
    }
  }
});
