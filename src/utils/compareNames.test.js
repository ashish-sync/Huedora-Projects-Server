import test from 'node:test';
import assert from 'node:assert/strict';
import { compareNames } from './compareNames.js';

test('orders names exactly as localeCompare did', () => {
  const names = ['Élan', 'elan', 'Zoya', 'amit 10', 'Amit 2', '', ' amit', 'अमित', 'Dr. Rao', "O'Neil", 'ONeil', '-', '9 Star'];
  for (const a of names) {
    for (const b of names) {
      assert.equal(Math.sign(compareNames(a, b)), Math.sign(a.localeCompare(b, 'en', { sensitivity: 'base' })), `${a} / ${b}`);
    }
  }
});
