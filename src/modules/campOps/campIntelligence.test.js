import test from 'node:test';
import assert from 'node:assert/strict';
import { attentionReads, campAttention, campState, comparisonPeriods, daySnapshot, listAttention, summarizePeriod } from './campIntelligence.js';

const NOW = new Date('2026-12-24T10:45:00+05:30'); // Thursday
const camp = (over = {}) => ({
  campId: 'C-1', campDate: '2026-12-24', startTime: '10:00', endTime: '13:00', status: 'approved', city: 'Pune',
  assignmentStatus: 'Assigned', hcwName: 'Asha Patil', latitude: 18.5, longitude: 73.8, ...over,
});
const reached = { inTime: '10:02', executorGps: { capturedAt: '2026-12-24T04:32:00.000Z', withinRadius: true, distanceMeters: 40 } };
const codes = (c, options = {}) => campAttention(c, { now: NOW, ...options }).map((i) => `${i.code}:${i.urgency}`);

test('team: each problem gets one plain reason, an urgency and a next step', () => {
  const cases = [
    [camp({ campDate: '2026-12-24', hcwName: '', assignmentStatus: 'Pending' }), ['no_hcw:urgent']],
    [camp({ campDate: '2026-12-25', hcwName: '', assignmentStatus: 'Pending' }), ['no_hcw:urgent']],
    [camp({ campDate: '2026-12-27', hcwName: '', assignmentStatus: 'Hiring Requested' }), ['no_hcw:soon']],
    [camp({ campDate: '2026-12-30', hcwName: '', assignmentStatus: 'Pending' }), []],
    [camp(), ['not_reached:urgent']],
    [camp({ startTime: '10:30' }), ['not_reached:soon']],
    [camp({ startTime: '10:42' }), []],
    [camp({ startTime: '14:00' }), []],
    [camp(reached), []],
    [camp({ ...reached, inTime: '10:40' }), ['late:check']],
    [camp({ ...reached, executorGps: { ...reached.executorGps, withinRadius: false, distanceMeters: 1240 } }), ['wrong_place:soon']],
    [camp({ campDate: '2026-12-25', hcwGapOverridePendingApproval: true }), ['hcw_approval:urgent']],
    [camp({ campDate: '2026-12-23' }), ['not_closed:check']],
    [camp({ campDate: '2026-12-20' }), ['not_closed:soon']],
    [camp({ campDate: '2026-12-20', status: 'executed' }), []],
    [camp({ campDate: '2026-12-20', executionStatus: 'Marked Executed' }), []],
    [camp({ campDate: '2026-12-25', status: 'pending_review', submittedAt: '2026-12-24T05:00:00.000Z' }), ['review:urgent']],
    [camp({ campDate: '2027-01-10', status: 'pending_review', submittedAt: '2026-12-21T05:00:00.000Z' }), ['review:soon']],
    [camp({ campDate: '2026-12-26', status: 'pending_review', requestReviewStatus: 'information_requested' }), ['details_needed:soon']],
    [camp({ status: 'cancelled' }), []],
    [camp({ executionStatus: 'Cancelled by Client' }), []],
    [camp({ isDeleted: true }), []],
  ];
  for (const [c, expected] of cases) assert.deepEqual(codes(c), expected, JSON.stringify(c));
  const [issue] = campAttention(camp(), { now: NOW });
  assert.equal(issue.reason, 'No in-time selfie, 45 minutes after the 10:00 AM start');
  assert.match(issue.nextStep, /Call the HCW/);
});

test('client: friendlier words, and never internal matters', () => {
  const client = (c, extra) => campAttention(c, { now: NOW, audience: 'client', ...extra });
  assert.deepEqual(client(camp({ campDate: '2026-12-20' })), [], 'unfinished paperwork stays internal');
  assert.deepEqual(client(camp({ campDate: '2027-01-10', status: 'pending_review', submittedAt: '2026-12-21T05:00:00.000Z' })), [], 'review delays stay internal');
  assert.equal(client(camp({ campDate: '2026-12-26', status: 'pending_review', requestReviewStatus: 'information_requested' }))[0].code, 'details_needed');
  assert.match(client(camp({ campDate: '2026-12-25', hcwName: '', assignmentStatus: 'Hiring Requested' }))[0].reason, /still being arranged/);
  assert.equal(client(camp())[0].code, 'not_reached');
  assert.deepEqual(client(camp(), { live: null }), [], 'nothing about check-in when this login may not see it');
  const all = [camp(), camp({ campDate: '2026-12-25', hcwName: '', assignmentStatus: 'Hiring Requested' }), camp({ campDate: '2026-12-25', hcwGapOverridePendingApproval: true })]
    .flatMap((c) => client(c)).map((i) => `${i.reason} ${i.nextStep}`).join(' ');
  assert.doesNotMatch(all, /hiring|manager|approv|payout|chargeable/i);
});

test('weather only warns about camps that have not started', () => {
  const weather = { high: true, reason: 'Heavy rain expected', advice: 'Confirm the venue is covered.' };
  assert.deepEqual(codes(camp({ campDate: '2026-12-25' }), { weather }), ['weather:soon']);
  assert.equal(campAttention(camp({ campDate: '2026-12-25' }), { now: NOW, weather })[0].reason, 'Heavy rain expected tomorrow');
  assert.deepEqual(codes(camp(reached), { weather }), []);
  assert.deepEqual(codes(camp({ campDate: '2026-12-20', status: 'executed' }), { weather }), []);
});

test('the list puts urgent and soonest first, and can be limited to one reason', () => {
  const camps = [
    camp({ campId: 'OLD', campDate: '2026-12-20' }),
    camp({ campId: 'TOMORROW', campDate: '2026-12-25', hcwName: '', assignmentStatus: 'Pending' }),
    camp({ campId: 'NOW' }),
    camp({ campId: 'FINE', ...reached }),
  ];
  assert.deepEqual(listAttention(camps, { now: NOW }).map((r) => r.camp.campId), ['NOW', 'TOMORROW', 'OLD']);
  assert.deepEqual(listAttention(camps, { now: NOW, codes: ['no_hcw'] }).map((r) => r.camp.campId), ['TOMORROW']);
  const day = daySnapshot([...camps, camp({ status: 'cancelled' }), camp({ status: 'pending_review' })], '2026-12-24', NOW);
  assert.equal(day.total, 2, 'cancelled camps and open requests are not counted as today’s camps');
  assert.deepEqual([day.states.not_reached, day.states.reached, day.states.cancelled], [1, 1, 1]);
  assert.equal(campState(camp({ outTime: '10:40', inTime: '10:00' }), NOW), 'done');
});

test('checking for problems reads today in full and only unfinished camps on other days', () => {
  const T = '2026-12-24';
  const reads = (from, to) => attentionReads({ from, to }, T).map((r) => [r.days.from, r.days.to, /executorGps/.test(r.fields), Boolean(r.where.status)]);
  assert.deepEqual(reads('2026-12-17', '2026-12-27'), [['2026-12-17', '2026-12-23', false, true], [T, T, true, false], ['2026-12-25', '2026-12-27', false, true]]);
  assert.deepEqual(reads(T, T), [[T, T, true, false]]);
  assert.deepEqual(reads('2026-12-01', '2026-12-05'), [['2026-12-01', '2026-12-05', false, true]]);
  assert.deepEqual(reads('2026-12-26', '2026-12-28'), [['2026-12-26', '2026-12-28', false, true]]);
  // Leaving finished camps out can never hide a problem
  for (const status of ['executed', 'cancelled', 'rejected']) {
    for (const campDate of ['2026-12-20', '2026-12-25']) {
      for (const audience of ['team', 'client']) assert.deepEqual(campAttention(camp({ status, campDate, hcwName: '', assignmentStatus: 'Pending' }), { now: NOW, audience, weather: { high: true, reason: 'Rain', advice: '' } }), []);
    }
  }
});

test('periods are compared fairly', () => {
  const cmp = (from, to) => comparisonPeriods({ from, to }, NOW);
  assert.deepEqual(cmp('2026-12-01', '2026-12-31'), { current: { from: '2026-12-01', to: '2026-12-24' }, previous: { from: '2026-11-01', to: '2026-11-24' } });
  assert.deepEqual(cmp('2026-11-01', '2026-11-30'), { current: { from: '2026-11-01', to: '2026-11-30' }, previous: { from: '2026-10-01', to: '2026-10-31' } });
  assert.deepEqual(cmp('2026-12-21', '2026-12-27').previous, { from: '2026-12-17', to: '2026-12-20' });
  // 30 March has no partner in February
  assert.deepEqual(comparisonPeriods({ from: '2027-03-01', to: '2027-03-31' }, new Date('2027-03-30T12:00:00+05:30')).previous, { from: '2027-02-01', to: '2027-02-28' });
});

test('period figures count only camps whose day has come', () => {
  const done = (over) => camp({ campDate: '2026-12-10', status: 'executed', inTime: '10:00', actualPatients: 20, ...over });
  const s = summarizePeriod([
    done(), done({ inTime: '10:40' }), done({ actualPatients: 0 }),
    camp({ campDate: '2026-12-11', status: 'cancelled', cancelledBy: 'brand', city: 'Nagpur' }),
    camp({ campDate: '2026-12-11', executionStatus: 'Cancelled by Tylo', city: 'Nagpur' }),
    camp({ campDate: '2026-12-12', executionStatus: 'Cancelled by Tylo', city: 'Pune' }),
    camp({ campDate: '2026-12-12' }),
    camp({ campDate: '2026-12-12', status: 'rejected' }),
    camp({ startTime: '15:00' }),
    camp({ campDate: '2026-12-28' }),
  ], NOW);
  assert.deepEqual([s.due, s.done, s.doneRate, s.cancelled, s.cancelledByClient, s.cancelledByTylo, s.open], [7, 3, 43, 3, 1, 2, 1]);
  assert.deepEqual([s.screened, s.rated, s.onTimeRate], [40, 3, 67]);
  assert.deepEqual(s.hotspots, [{ kind: 'cancelled', city: 'Nagpur', count: 2, of: 3 }]);
  assert.equal(summarizePeriod([], NOW).doneRate, null);
});
