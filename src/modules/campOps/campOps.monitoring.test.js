import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MONITORING_EXCEPTION,
  attachClientCodesToMonitoringCamps,
  buildMonitoringPayload,
  isMonitoringCohortCamp,
  projectCampMonitoring,
} from './campOps.monitoring.js';

const TODAY = '2026-12-07';

/** 10:10 IST on 2026-12-07 → 04:40 UTC */
const NOW_1010_IST = new Date('2026-12-07T04:40:00.000Z');

function baseCamp(overrides = {}) {
  return {
    _id: 'c1',
    campId: '26-12-0001',
    campDate: TODAY,
    startTime: '10:00',
    clientName: 'Acme',
    programName: 'Ortho',
    city: 'Mumbai',
    hcwContactId: 'hcw1',
    hcwName: 'Anita',
    assignmentStatus: 'Assigned',
    status: 'approved',
    executionStatus: 'Camp Scheduled',
    latitude: 19.07,
    longitude: 72.87,
    isDeleted: false,
    ...overrides,
  };
}

test('cohort excludes cancelled, unassigned, and non-today camps', () => {
  assert.equal(isMonitoringCohortCamp(baseCamp(), NOW_1010_IST), true);
  assert.equal(isMonitoringCohortCamp(baseCamp({ campDate: '2026-12-06' }), NOW_1010_IST), false);
  assert.equal(isMonitoringCohortCamp(baseCamp({ hcwContactId: '', hcwName: '', assignmentStatus: 'Unassigned' }), NOW_1010_IST), false);
  assert.equal(isMonitoringCohortCamp(baseCamp({ executionStatus: 'Cancelled by Tylo' }), NOW_1010_IST), false);
  assert.equal(isMonitoringCohortCamp(baseCamp({ status: 'cancelled' }), NOW_1010_IST), false);
});

test('Missing In Selfie triggers only after startTime + 5 minutes', () => {
  const beforeGrace = projectCampMonitoring(baseCamp(), new Date('2026-12-07T04:34:00.000Z')); // 10:04 IST
  assert.equal(beforeGrace.exceptions.some((e) => e.code === MONITORING_EXCEPTION.MISSING_IN_SELFIE), false);
  assert.equal(beforeGrace.attendanceStatus, 'awaiting');

  const afterGrace = projectCampMonitoring(baseCamp(), NOW_1010_IST); // 10:10 IST
  assert.ok(afterGrace.exceptions.some((e) => e.code === MONITORING_EXCEPTION.MISSING_IN_SELFIE));
  assert.equal(afterGrace.attendanceStatus, 'investigate');
});

test('GPS Unavailable is separate from GPS Mismatch', () => {
  const unavailable = projectCampMonitoring(
    baseCamp({ latitude: '', longitude: '', inTimeSelfieUrl: '/uploads/x.jpg', inTime: '10:02', executorGps: { capturedAt: '2026-12-07T04:32:00.000Z' } }),
    NOW_1010_IST,
  );
  assert.ok(unavailable.exceptions.some((e) => e.code === MONITORING_EXCEPTION.GPS_UNAVAILABLE));
  assert.equal(unavailable.exceptions.some((e) => e.code === MONITORING_EXCEPTION.GPS_MISMATCH), false);
  assert.equal(unavailable.locationStatus, 'unavailable');

  const mismatch = projectCampMonitoring(
    baseCamp({
      inTimeSelfieUrl: '/uploads/x.jpg',
      inTime: '10:20',
      executorGps: {
        withinRadius: false,
        distanceMeters: 2800,
        capturedAt: '2026-12-07T04:50:00.000Z',
      },
    }),
    NOW_1010_IST,
  );
  assert.ok(mismatch.exceptions.some((e) => e.code === MONITORING_EXCEPTION.GPS_MISMATCH));
  assert.equal(mismatch.locationStatus, 'mismatch');
  assert.equal(mismatch.distanceMeters, 2800);
});

test('Irregular Punctuality stays separate from Missing In Selfie', () => {
  const poor = projectCampMonitoring(
    baseCamp({
      inTimeSelfieUrl: '/uploads/x.jpg',
      inTime: '10:20',
      executorGps: { withinRadius: true, distanceMeters: 40, capturedAt: '2026-12-07T04:50:00.000Z' },
    }),
    NOW_1010_IST,
  );
  assert.equal(poor.punctuality, 'Irregular');
  assert.ok(poor.exceptions.some((e) => e.code === MONITORING_EXCEPTION.POOR_PUNCTUALITY));
  assert.equal(poor.exceptions.some((e) => e.code === MONITORING_EXCEPTION.MISSING_IN_SELFIE), false);
  assert.equal(poor.attendanceStatus, 'late');
  assert.equal(poor.selfieUploadedAt, '2026-12-07T04:50:00.000Z');
});

test('attachClientCodesToMonitoringCamps resolves code by normalized clientId and name fallback', () => {
  const camps = [
    { clientId: 'F6342ABCDEF0123456789ABC', clientName: 'Acme Health', clientCode: '' },
    { clientId: '', clientName: 'Beta Labs', clientCode: '' },
    { clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', clientName: 'Ghost', clientCode: '' },
  ];
  attachClientCodesToMonitoringCamps(camps, [
    { _id: 'f6342abcdef0123456789abc', code: 'acme' },
    { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'Beta Labs', clientCode: 'beta' },
  ]);
  assert.equal(camps[0].clientCode, 'ACME');
  assert.equal(camps[1].clientCode, 'BETA');
  assert.equal(camps[2].clientCode, '');

  const projected = projectCampMonitoring(
    baseCamp({ clientCode: 'ACME', campaignType: 'Demo Screening Program' }),
    NOW_1010_IST,
  );
  assert.equal(projected.clientCode, 'ACME');
  assert.equal(projected.division, 'Demo Screening Program');
});

test('buildMonitoringPayload sorts by scheduled time and summarizes', () => {
  const payload = buildMonitoringPayload(
    [
      baseCamp({ _id: 'b', campId: '26-12-0002', startTime: '11:00' }),
      baseCamp({ _id: 'a', campId: '26-12-0001', startTime: '09:00', inTimeSelfieUrl: '/u.jpg', inTime: '09:02', executorGps: { withinRadius: true, distanceMeters: 20, capturedAt: 't' } }),
      baseCamp({ _id: 'c', campId: '26-12-0003', executionStatus: 'Cancelled by Client' }),
    ],
    { now: NOW_1010_IST },
  );
  assert.equal(payload.rows.length, 2);
  assert.equal(payload.rows[0].campId, '26-12-0001');
  assert.equal(payload.rows[1].campId, '26-12-0002');
  assert.equal(payload.summary.total, 2);
  assert.equal(payload.summary.selfiesUploaded, 1);
});

test('date range: past days are treated as over, future days as not started', () => {
  const camps = [
    baseCamp({ _id: 'past', campId: 'P', campDate: '2026-12-05', startTime: '18:00' }),
    baseCamp({ _id: 'today', campId: 'T', campDate: TODAY, startTime: '09:00' }),
    baseCamp({ _id: 'future', campId: 'F', campDate: '2026-12-09', startTime: '08:00' }),
    baseCamp({ _id: 'outside', campId: 'O', campDate: '2026-12-20' }),
  ];
  const payload = buildMonitoringPayload(camps, { now: NOW_1010_IST, dateFrom: '2026-12-05', dateTo: '2026-12-09' });
  assert.deepEqual(payload.rows.map((r) => r.campId), ['P', 'T', 'F'], 'sorted by date, outside range dropped');
  assert.equal(payload.dateFrom, '2026-12-05');
  assert.equal(payload.dateTo, '2026-12-09');
  const byId = Object.fromEntries(payload.rows.map((r) => [r.campId, r]));
  assert.equal(byId.P.attendanceStatus, 'investigate', 'past camp with no selfie, even though 18:00 is later than now');
  assert.equal(byId.F.attendanceStatus, 'awaiting');
  assert.equal(byId.F.selfieStatus, 'awaiting');
});

test('no range keeps the same-day behaviour', () => {
  const camps = [baseCamp({ campDate: '2026-12-05' }), baseCamp({ _id: 'c2', campId: 'X' })];
  const payload = buildMonitoringPayload(camps, { now: NOW_1010_IST });
  assert.deepEqual(payload.rows.map((r) => r.campId), ['X']);
  assert.equal(payload.dateFrom, TODAY);
  assert.equal(payload.dateTo, TODAY);
});

test('location filter matches each location state', () => {
  const camps = [
    baseCamp({ _id: 'u', campId: 'U', latitude: '', longitude: '' }),
    baseCamp({ _id: 'p', campId: 'P' }),
  ];
  const only = (location) => buildMonitoringPayload(camps, { now: NOW_1010_IST, filters: { location } }).rows.map((r) => r.campId);
  assert.deepEqual(only('unavailable'), ['U']);
  assert.deepEqual(only('pending'), ['P']);
  assert.deepEqual(only('matched'), []);
  assert.deepEqual(only('all'), ['P', 'U'].sort());
});

test('rows carry the doctor name next to the scheduled time', () => {
  const row = projectCampMonitoring(baseCamp({ doctorName: '  Dr. Meera Shah ' }), NOW_1010_IST);
  assert.equal(row.doctorName, 'Dr. Meera Shah');
  assert.equal(row.scheduledStartTime, '10:00');
  assert.equal(projectCampMonitoring(baseCamp(), NOW_1010_IST).doctorName, '');
});

// Selfie uploaded while the camp had no coordinates: the upload stored the selfie GPS but could
// not compare it (withinRadius null). After the camp is geotagged, monitoring compares it then.
function selfieTakenBeforeGeotag(selfieLat, selfieLng) {
  return {
    inTimeSelfieUrl: '/u.jpg',
    inTime: '10:02',
    executorGps: {
      latitude: selfieLat,
      longitude: selfieLng,
      withinRadius: null,
      distanceMeters: null,
      campHasCoordinates: false,
      capturedAt: '2026-12-07T04:32:00.000Z',
    },
  };
}

test('camp geotagged after the selfie: location is checked against the new coordinates', () => {
  // Clinic at 19.07, 72.87 (baseCamp). Selfie ~45 m away.
  const near = projectCampMonitoring(baseCamp(selfieTakenBeforeGeotag(19.0704, 72.87)), NOW_1010_IST);
  assert.equal(near.locationStatus, 'matched');
  assert.ok(near.distanceMeters > 30 && near.distanceMeters < 60, `distance ${near.distanceMeters}`);
  assert.equal(near.locationCheckedLater, true);
  assert.equal(near.exceptions.some((e) => e.code === MONITORING_EXCEPTION.GPS_MISMATCH), false);

  // Selfie ~1.1 km away → mismatch, and the GPS Mismatch alert fires.
  const far = projectCampMonitoring(baseCamp(selfieTakenBeforeGeotag(19.08, 72.87)), NOW_1010_IST);
  assert.equal(far.locationStatus, 'mismatch');
  assert.ok(far.distanceMeters > 1000);
  assert.ok(far.exceptions.some((e) => e.code === MONITORING_EXCEPTION.GPS_MISMATCH));
});

test('camp still without coordinates stays GPS unavailable', () => {
  const row = projectCampMonitoring(
    baseCamp({ ...selfieTakenBeforeGeotag(19.0704, 72.87), latitude: null, longitude: null }),
    NOW_1010_IST,
  );
  assert.equal(row.locationStatus, 'unavailable');
  assert.equal(row.locationLabel, 'GPS unavailable');
});

test('a stored upload-time result is kept as is', () => {
  const row = projectCampMonitoring(
    baseCamp({ inTimeSelfieUrl: '/u.jpg', executorGps: { latitude: 19.08, longitude: 72.87, withinRadius: true, distanceMeters: 40, capturedAt: 't' } }),
    NOW_1010_IST,
  );
  assert.equal(row.locationStatus, 'matched');
  assert.equal(row.distanceMeters, 40);
  assert.equal(row.locationCheckedLater, false);
});

test('a selfie without GPS says so instead of a blank', () => {
  const row = projectCampMonitoring(baseCamp({ inTimeSelfieUrl: '/u.jpg', inTime: '10:02' }), NOW_1010_IST);
  assert.equal(row.locationStatus, 'no_selfie_gps');
  assert.equal(row.locationLabel, 'No GPS on selfie');
});

test('the map gets the camp pin to about 100 m, or nothing without one', () => {
  assert.deepEqual(projectCampMonitoring(baseCamp({ latitude: '19.07654', longitude: '72.87712' }), NOW_1010_IST).mapPoint, { lat: 19.077, lng: 72.877 });
  assert.equal(projectCampMonitoring(baseCamp({ latitude: '', longitude: '' }), NOW_1010_IST).mapPoint, null);
});
