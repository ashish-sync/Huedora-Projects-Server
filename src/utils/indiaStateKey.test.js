import test from 'node:test';
import assert from 'node:assert/strict';
import { indiaStateKey } from './indiaStateKey.js';

test('indiaStateKey maps names, old names and codes to map regions', () => {
  assert.equal(indiaStateKey('Maharashtra'), 'maharashtra');
  assert.equal(indiaStateKey('MH'), 'maharashtra');
  assert.equal(indiaStateKey('Orissa'), 'odisha');
  assert.equal(indiaStateKey('NCT of Delhi'), 'delhi');
  assert.equal(indiaStateKey('Tamilnadu'), 'tamil-nadu');
  assert.equal(indiaStateKey('Andaman & Nicobar Islands'), 'andaman-nicobar');
  assert.equal(indiaStateKey('Ladakh'), 'jammu-kashmir-ladakh');
  assert.equal(indiaStateKey('Jammu and Kashmir'), 'jammu-kashmir-ladakh');
  assert.equal(indiaStateKey('Dadra and Nagar Haveli and Daman and Diu'), 'dnh-dd');
  assert.equal(indiaStateKey('Daman & Diu'), 'dnh-dd');
  assert.equal(indiaStateKey('west-bengal'), 'west-bengal');
  assert.equal(indiaStateKey(''), '');
  assert.equal(indiaStateKey('Atlantis'), '');
});
