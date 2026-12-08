import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterCampsForClinicInsights,
  resolveCampRaisedByMemberId,
  resolveClinicInsightsScope,
  toClinicInsightsRow,
} from './clientOne.clinicInsights.js';

test('resolveCampRaisedByMemberId prefers explicit field then createdByEmail', () => {
  assert.equal(
    resolveCampRaisedByMemberId({ clientOneRaisedByMemberId: 'm1', createdByEmail: 'client-one-member:m2' }),
    'm1',
  );
  assert.equal(
    resolveCampRaisedByMemberId({ createdByEmail: 'client-one-member:m2' }),
    'm2',
  );
  assert.equal(resolveCampRaisedByMemberId({ createdByEmail: 'program-form' }), '');
});

test('resolveClinicInsightsScope gives programme view to SPOC and zonal', () => {
  const members = [
    { _id: 'z1', parentId: null, level: 'zonal' },
    { _id: 'r1', parentId: 'z1', level: 'regional' },
    { _id: 'a1', parentId: 'r1', level: 'area' },
  ];

  assert.equal(
    resolveClinicInsightsScope({
      member: { _id: 'z1', level: 'zonal', source: 'client_master_spoc' },
    }, members).mode,
    'programme',
  );

  assert.equal(
    resolveClinicInsightsScope({
      member: { _id: 'z1', level: 'zonal', designation: 'Zonal' },
    }, members).mode,
    'programme',
  );

  assert.equal(
    resolveClinicInsightsScope({ member: null, access: {} }, members).mode,
    'programme',
  );
});

test('resolveClinicInsightsScope scopes regional to self and descendants', () => {
  const members = [
    { _id: 'z1', parentId: null, level: 'zonal' },
    { _id: 'r1', parentId: 'z1', level: 'regional' },
    { _id: 'a1', parentId: 'r1', level: 'area' },
    { _id: 't1', parentId: 'a1', level: 'territory' },
    { _id: 'r2', parentId: 'z1', level: 'regional' },
  ];

  const scope = resolveClinicInsightsScope({
    member: { _id: 'r1', level: 'regional', designation: 'Regional' },
  }, members);

  assert.equal(scope.mode, 'raised_by');
  assert.deepEqual(new Set(scope.memberIds), new Set(['r1', 'a1', 't1']));
});

test('filterCampsForClinicInsights enforces raised-by organogram', () => {
  const camps = [
    { campId: 'A', clientOneRaisedByMemberId: 'r1' },
    { campId: 'B', createdByEmail: 'client-one-member:a1' },
    { campId: 'C', createdByEmail: 'client-one-member:r2' },
    { campId: 'D', createdByEmail: 'ops@tylo' },
  ];

  const scoped = filterCampsForClinicInsights(camps, {
    mode: 'raised_by',
    memberIds: ['r1', 'a1'],
  });
  assert.deepEqual(scoped.map((c) => c.campId).sort(), ['A', 'B']);

  const all = filterCampsForClinicInsights(camps, { mode: 'programme' });
  assert.equal(all.length, 4);
});

test('toClinicInsightsRow strips internal identifiers', () => {
  const row = toClinicInsightsRow({
    _id: 'camp-db-id',
    clientId: 'client-secret',
    hcwContactId: 'hcw-secret',
    campId: 'CAMP-1',
    city: 'Patna',
    hcwName: 'Nurse A',
    attendanceStatus: 'on_time',
    attendanceLabel: 'On Time',
    exceptions: [{ code: 'gps_mismatch', label: 'GPS Mismatch', detail: '300 m' }],
    attentionRequired: true,
    inTimeSelfieUrl: '',
  });

  assert.equal(row.campId, 'CAMP-1');
  assert.equal(row.city, 'Patna');
  assert.equal(row.hcwName, 'Nurse A');
  assert.equal(row._id, undefined);
  assert.equal(row.clientId, undefined);
  assert.equal(row.hcwContactId, undefined);
  assert.equal(row.exceptions[0].code, 'gps_mismatch');
});
