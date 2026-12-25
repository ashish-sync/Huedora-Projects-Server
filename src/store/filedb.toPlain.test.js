import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId, Decimal128, Binary, Long } from 'mongodb';
import { toPlain } from './filedb.js';

const jsonCopy = (value) => JSON.parse(JSON.stringify(value));

const record = () => ({
  _id: new ObjectId('65445c442813f46fc5bc9f10'),
  text: 'Camp',
  empty: '',
  none: null,
  missing: undefined,
  yes: true,
  count: 12.5,
  notANumber: NaN,
  at: new Date('2026-12-25T10:00:00.000Z'),
  badDate: new Date('nope'),
  money: Decimal128.fromString('10.50'),
  big: Long.fromNumber(42),
  bytes: new Binary(Buffer.from('abc')),
  list: [1, undefined, null, new Date(0), { at: new Date(0), gone: undefined }, ['x', [new ObjectId('65445c442813f46fc5bc9f11')]]],
  nested: { deep: { at: new Date(1), gone: undefined, keep: 0 } },
});

test('database values come out exactly as the JSON copy gave them, in the same field order', () => {
  assert.deepEqual(toPlain(record()), jsonCopy(record()));
  assert.equal(JSON.stringify(toPlain(record())), JSON.stringify(record()));
  for (const value of [null, 'a', 0, NaN, true, [], {}]) assert.deepEqual(toPlain(value), jsonCopy(value));
});

test('stored dates are text, as the rest of the app expects', () => {
  const row = toPlain(record());
  assert.equal(row.at, '2026-12-25T10:00:00.000Z');
  assert.equal(row.nested.deep.at, '1970-01-01T00:00:00.001Z');
  assert.equal('missing' in row, false);
});
