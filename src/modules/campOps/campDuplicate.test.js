import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCampDuplicateKey,
  campaignTypesMatch,
  campIdentityFingerprint,
  clientsMatch,
  doctorsMatch,
  DUPLICATE_CAMP_MESSAGE,
  formatDuplicateCampMessage,
  normalizeCampStartTime,
  normalizeDoctorName,
  startTimesMatch,
  CAMP_DUPLICATE_INDEX_NAME,
  CAMP_DUPLICATE_INDEX_PARTIAL_FILTER,
  resolveCollidingCampDuplicateKeys,
} from './campDuplicate.js';

test('buildCampDuplicateKey uses client + doctor + division + method + date + start time', () => {
  const key = buildCampDuplicateKey({
    clientName: 'Acme Pharma',
    doctorName: 'Dr. Rajesh Kumar',
    campaignType: 'Screening',
    campDate: '2026-08-15',
    startTime: '09:00',
  });
  assert.ok(key);
  assert.equal(
    key,
    buildCampDuplicateKey({
      clientName: 'Acme Pharma',
      doctorName: 'Dr. Rajesh Kumar',
      campaignType: 'Screening',
      campDate: '2026-08-15',
      startTime: '09:00',
    }),
  );
});

test('buildCampDuplicateKey requires everything except the method', () => {
  assert.equal(
    buildCampDuplicateKey({
      clientName: 'Acme',
      campaignType: 'Screening',
      campDate: '2026-08-15',
      startTime: '09:00',
    }),
    '',
  );
  assert.equal(
    buildCampDuplicateKey({
      clientName: 'Acme',
      doctorName: 'Rajesh Kumar',
      campaignType: 'Screening',
      startTime: '09:00',
    }),
    '',
  );
});

test('different doctors are not the same duplicate key', () => {
  const a = buildCampDuplicateKey({
    clientName: 'Acme',
    doctorName: 'Rajesh Kumar',
    campaignType: 'Screening',
    campDate: '2026-08-15',
    startTime: '09:00',
  });
  const b = buildCampDuplicateKey({
    clientName: 'Acme',
    doctorName: 'Anita Desai',
    campaignType: 'Screening',
    campDate: '2026-08-15',
    startTime: '09:00',
  });
  assert.notEqual(a, b);
});

test('different start times are not the same duplicate key', () => {
  const morning = buildCampDuplicateKey({
    clientId: 'c1',
    doctorName: 'Rajesh Kumar',
    campaignType: 'Oncology',
    campDate: '2026-08-15',
    startTime: '09:00',
  });
  const noon = buildCampDuplicateKey({
    clientId: 'c1',
    doctorName: 'Rajesh Kumar',
    campaignType: 'Oncology',
    campDate: '2026-08-15',
    startTime: '14:00',
  });
  assert.notEqual(morning, noon);
});

test('different camp dates are not the same duplicate key', () => {
  const dayOne = buildCampDuplicateKey({
    clientId: 'c1',
    doctorName: 'Rajesh Kumar',
    campaignType: 'Oncology',
    campDate: '2026-08-15',
    startTime: '09:00',
  });
  const dayTwo = buildCampDuplicateKey({
    clientId: 'c1',
    doctorName: 'Rajesh Kumar',
    campaignType: 'Oncology',
    campDate: '2026-08-16',
    startTime: '09:00',
  });
  assert.notEqual(dayOne, dayTwo);
});

test('normalizeDoctorName strips Dr./Doctor prefix and lowercases', () => {
  assert.equal(normalizeDoctorName('  Dr. Rajesh Kumar  '), 'rajesh kumar');
  assert.equal(normalizeDoctorName('Doctor Anita Desai'), 'anita desai');
});

test('normalizeCampStartTime canonicalizes HH:mm variants', () => {
  assert.equal(normalizeCampStartTime(' 09:00 '), '09:00');
  assert.equal(normalizeCampStartTime('9:00'), '09:00');
  assert.equal(normalizeCampStartTime('9:00 AM'), '09:00');
  assert.equal(normalizeCampStartTime('9.00 AM'), '09:00');
});

test('9:00 and 09:00 share the same duplicate key', () => {
  const a = buildCampDuplicateKey({
    clientId: 'c1',
    doctorName: 'Rajesh Kumar',
    campaignType: 'Oncology',
    campDate: '2026-08-15',
    startTime: '9:00',
  });
  const b = buildCampDuplicateKey({
    clientId: 'c1',
    doctorName: 'Rajesh Kumar',
    campaignType: 'Oncology',
    campDate: '2026-08-15',
    startTime: '09:00',
  });
  assert.equal(a, b);
});

test('Dr. prefix does not change doctor identity fingerprint', () => {
  assert.equal(
    campIdentityFingerprint({
      clientId: 'c1',
      doctorName: 'Dr. Rajesh Kumar',
      campaignType: 'Screening',
      campDate: '2026-08-15',
      startTime: '09:00',
    }),
    campIdentityFingerprint({
      clientId: 'c1',
      doctorName: 'Rajesh Kumar',
      campaignType: 'Screening',
      campDate: '2026-08-15',
      startTime: '09:00',
    }),
  );
});

test('campaignTypesMatch, startTimesMatch, and doctorsMatch use canonical forms', () => {
  assert.equal(
    campaignTypesMatch({ campaignType: 'Screening' }, { campaignType: 'screening' }),
    true,
  );
  assert.equal(
    startTimesMatch({ startTime: '9:00 AM' }, { startTime: '09:00' }),
    true,
  );
  assert.equal(
    doctorsMatch({ doctorName: 'Dr. Rajesh Kumar' }, { doctorName: 'rajesh kumar' }),
    true,
  );
});

test('clientsMatch prefers id then case-insensitive name', () => {
  assert.equal(
    clientsMatch({ _id: 'abc' }, { clientId: 'abc', clientName: 'Other' }),
    true,
  );
  assert.equal(
    clientsMatch({ name: 'Acme Pharma' }, { clientName: 'acme pharma' }),
    true,
  );
  assert.equal(
    clientsMatch({ name: 'Acme' }, { clientName: 'Other' }),
    false,
  );
});

test('formatDuplicateCampMessage uses canonical duplicate entry text', () => {
  assert.equal(
    formatDuplicateCampMessage({ campId: 'CAMP-1' }),
    DUPLICATE_CAMP_MESSAGE,
  );
  assert.match(DUPLICATE_CAMP_MESSAGE, /Client, Doctor, Division\/Campaign Type, Method, Camp Date, and Start Time/);
});

test('camp duplicate unique index filter uses $type string (no $ne/$not)', () => {
  assert.equal(CAMP_DUPLICATE_INDEX_NAME, 'camp_duplicate_key_unique');
  assert.deepEqual(CAMP_DUPLICATE_INDEX_PARTIAL_FILTER, {
    isDeleted: false,
    duplicateKey: { $type: 'string' },
  });
  const encoded = JSON.stringify(CAMP_DUPLICATE_INDEX_PARTIAL_FILTER);
  assert.equal(encoded.includes('$ne'), false);
  assert.equal(encoded.includes('$not'), false);
  assert.equal(encoded.includes('$gt'), false);
});

test('resolveCollidingCampDuplicateKeys keeps oldest and unsets losers', async () => {
  const docs = [
    { _id: 'b', duplicateKey: 'k1', createdAt: '2026-08-22T12:00:00.000Z', isDeleted: false },
    { _id: 'a', duplicateKey: 'k1', createdAt: '2026-08-22T10:00:00.000Z', isDeleted: false },
    { _id: 'c', duplicateKey: 'k2', createdAt: '2026-08-22T11:00:00.000Z', isDeleted: false },
  ];
  const unsetIds = [];
  const col = {
    aggregate: () => ({
      toArray: async () => [{ _id: 'k1', ids: ['a', 'b'], count: 2 }],
    }),
    find: (filter) => ({
      project: () => ({
        toArray: async () => docs.filter((d) => filter._id.$in.includes(d._id)),
      }),
    }),
    updateOne: async (filter) => {
      unsetIds.push(String(filter._id));
      return { modifiedCount: 1 };
    },
  };
  const mongoDb = { collection: () => col };
  const result = await resolveCollidingCampDuplicateKeys(mongoDb);
  assert.equal(result.groups, 1);
  assert.equal(result.cleared, 1);
  assert.deepEqual(unsetIds, ['b']);
});
