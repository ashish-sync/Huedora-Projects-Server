import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AGREEMENT_NUMBER_PREFIXES,
  agreementNumberCounterName,
  agreementNumberPrefix,
} from './agreementNumbering.js';

describe('agreementNumbering', () => {
  it('maps Lease and Temporary ownership to AGR', () => {
    assert.equal(agreementNumberPrefix('LEASE'), 'AGR');
    assert.equal(agreementNumberPrefix('TEMPORARY_OWNERSHIP'), 'AGR');
    assert.equal(agreementNumberPrefix('temporary ownership'), 'AGR');
  });

  it('maps Letter and Other to DOC', () => {
    assert.equal(agreementNumberPrefix('LETTER'), 'DOC');
    assert.equal(agreementNumberPrefix('OTHER'), 'DOC');
  });

  it('maps Training Certificate to CRT', () => {
    assert.equal(agreementNumberPrefix('TYLO_TRAINING_CERTIFICATE'), 'CRT');
    assert.equal(agreementNumberPrefix('Training Certificate'), 'CRT');
  });

  it('defaults unknown types to AGR', () => {
    assert.equal(agreementNumberPrefix(''), 'AGR');
    assert.equal(agreementNumberPrefix('NOPE'), 'AGR');
  });

  it('keeps legacy AGR counter name and isolates DOC/CRT', () => {
    assert.equal(agreementNumberCounterName('AGR'), 'agreementNumber');
    assert.equal(agreementNumberCounterName('DOC'), 'agreementNumber.DOC');
    assert.equal(agreementNumberCounterName('CRT'), 'agreementNumber.CRT');
  });

  it('exposes prefix map for every Document One type', () => {
    assert.deepEqual(AGREEMENT_NUMBER_PREFIXES, {
      LEASE: 'AGR',
      TEMPORARY_OWNERSHIP: 'AGR',
      LETTER: 'DOC',
      OTHER: 'DOC',
      TYLO_TRAINING_CERTIFICATE: 'CRT',
    });
  });
});
