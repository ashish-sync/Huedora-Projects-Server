import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAMP_OPS_RULES_CUTOVER_DATE,
  CAMP_OPS_RULES_CUTOVER_SUNSET_DATE,
  isCampOpsRulesCutoverSunsetReached,
  isOnOrAfterCampOpsRulesCutover,
  normalizeCampDateKey,
} from './campOps.rulesCutover.js';

test('cutover constant is 2026-12-01 and sunset is 2026-12-10', () => {
  assert.equal(CAMP_OPS_RULES_CUTOVER_DATE, '2026-12-01');
  assert.equal(CAMP_OPS_RULES_CUTOVER_SUNSET_DATE, '2026-12-10');
});

test('normalizeCampDateKey accepts YYYY-MM-DD and ISO prefixes', () => {
  assert.equal(normalizeCampDateKey('2026-12-01'), '2026-12-01');
  assert.equal(normalizeCampDateKey('2026-12-01T00:00:01+05:30'), '2026-12-01');
  assert.equal(normalizeCampDateKey('2026-11-30T23:59:59.999Z'), '2026-11-30');
});

test('normalizeCampDateKey accepts DD-MM-YYYY business display forms', () => {
  assert.equal(normalizeCampDateKey('01/12/2026'), '2026-12-01');
  assert.equal(normalizeCampDateKey('01-12-2026'), '2026-12-01');
  assert.equal(normalizeCampDateKey('30/11/2026'), '2026-11-30');
});

test('normalizeCampDateKey reads camp.campDate objects', () => {
  assert.equal(normalizeCampDateKey({ campDate: '2026-12-01' }), '2026-12-01');
  assert.equal(normalizeCampDateKey({ campDate: '01/12/2026' }), '2026-12-01');
});

test('normalizeCampDateKey fails closed on blank/invalid values', () => {
  assert.equal(normalizeCampDateKey(''), '');
  assert.equal(normalizeCampDateKey(null), '');
  assert.equal(normalizeCampDateKey(undefined), '');
  assert.equal(normalizeCampDateKey('not-a-date'), '');
  assert.equal(normalizeCampDateKey({}), '');
  assert.equal(normalizeCampDateKey({ campDate: '' }), '');
});

test('isOnOrAfterCampOpsRulesCutover boundary and edges before sunset', () => {
  const beforeSunset = new Date('2026-12-09T12:00:00+05:30');
  assert.equal(isOnOrAfterCampOpsRulesCutover('2026-11-30', beforeSunset), false);
  assert.equal(isOnOrAfterCampOpsRulesCutover('2026-12-01', beforeSunset), true);
  assert.equal(isOnOrAfterCampOpsRulesCutover('2026-12-01T00:00:01', beforeSunset), true);
  assert.equal(isOnOrAfterCampOpsRulesCutover('01/12/2026', beforeSunset), true);
  assert.equal(isOnOrAfterCampOpsRulesCutover('30/11/2026', beforeSunset), false);
  assert.equal(isOnOrAfterCampOpsRulesCutover('2027-01-01', beforeSunset), true);
  assert.equal(isOnOrAfterCampOpsRulesCutover('', beforeSunset), false);
  assert.equal(isOnOrAfterCampOpsRulesCutover(null, beforeSunset), false);
  assert.equal(isOnOrAfterCampOpsRulesCutover({ campDate: '2026-11-30' }, beforeSunset), false);
  assert.equal(isOnOrAfterCampOpsRulesCutover({ campDate: '2026-12-01' }, beforeSunset), true);
});

test('auto-sunset disables the temporary gate on/after 2026-12-10 IST', () => {
  const onSunset = new Date('2026-12-10T00:00:00+05:30');
  const afterSunset = new Date('2026-12-11T10:00:00+05:30');
  assert.equal(isCampOpsRulesCutoverSunsetReached(onSunset), true);
  assert.equal(isCampOpsRulesCutoverSunsetReached(afterSunset), true);
  assert.equal(isCampOpsRulesCutoverSunsetReached(new Date('2026-12-09T23:59:59+05:30')), false);

  // After sunset, even pre-cutover / blank camp dates use new rules.
  assert.equal(isOnOrAfterCampOpsRulesCutover('2026-11-30', onSunset), true);
  assert.equal(isOnOrAfterCampOpsRulesCutover('', onSunset), true);
  assert.equal(isOnOrAfterCampOpsRulesCutover(null, afterSunset), true);
});
