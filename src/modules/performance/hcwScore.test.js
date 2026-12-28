import test from 'node:test';
import assert from 'node:assert/strict';
import { HCW_KPIS, judgeCamp, scoreCamps, scoreWorkers } from './hcwScore.js';
import { resolveMonth } from './performance.service.js';
import { canSeeHcwScores } from './performance.routes.js';

const at = (time, date = '2026-12-10') => new Date(`${date}T${time}:00+05:30`).toISOString();

function held(overrides = {}) {
  return {
    _id: 'x', campId: '26-12-0001', campDate: '2026-12-10', startTime: '10:00', status: 'approved', executionStatus: 'Marked Executed',
    hcwContactId: 'h1', hcwName: 'Anita', hcwCategory: 'Nurse', inTime: '10:00', attire: 'No Issues', labCoat: 'No Issues',
    anyEscalation: 'No Escalation', selfieReceipts: [{ type: 'in', source: 'executor', receivedAt: at('09:58'), withinRadius: true }],
    ...overrides,
  };
}
const lost = (reason, overrides = {}) => ({
  _id: 'l', campId: '26-12-0002', campDate: '2026-12-11', startTime: '10:00', status: 'cancelled', cancelledBy: 'khw',
  executionStatus: 'Cancelled by Tylo', closureSubReason: reason, closureSubReasonLabel: reason, hcwContactId: null, hcwName: '',
  hcwAssignmentHistory: [{ hcwContactId: 'h1', hcwName: 'Anita', endedAt: at('08:00'), endReason: 'cancelled_by_tylo', endSubReason: reason }],
  ...overrides,
});
const resultsOf = (camp) => judgeCamp(camp).camp.results;

test('weights add up to 100', () => {
  assert.equal(HCW_KPIS.reduce((sum, k) => sum + k.weight, 0), 100);
});

test('the agreed example: 20 camps with 1 backout scores 72', () => {
  const late = (time) => ({ selfieReceipts: [{ type: 'in', source: 'executor', receivedAt: at(time), withinRadius: true }] });
  const camps = Array.from({ length: 19 }, () => held()).map((camp, i) => ({
    ...camp,
    // Selfies on time throughout; lateness is given by In Time so each measure can be set alone.
    selfieReceipts: camp.selfieReceipts,
    attire: i === 0 ? 'Issues' : 'No Issues',
    anyEscalation: i === 1 ? 'SOP Not Followed' : 'No Escalation',
  }));
  const judged = [...camps, lost('hcw_backout')].map((c) => judgeCamp(c).camp);
  [0.5, 0.5, 0.5, 0].forEach((points, i) => { judged[i].results.punctuality = points; });
  [0, 0].forEach((points, i) => { judged[i].results.selfie = points; });
  const result = scoreCamps(judged);
  assert.equal(result.score, 72);
  assert.equal(result.band, 'on_track');
  assert.equal(resultsOf(held(late('10:10'))).punctuality, 0.5);
  assert.equal(resultsOf(held(late('10:16'))).punctuality, 0);
});

test('arrival uses the server time, not the editable In Time, and points out a gap', () => {
  const { camp } = judgeCamp(held({ inTime: '10:00', selfieReceipts: [{ type: 'in', source: 'executor', receivedAt: at('10:40'), withinRadius: true }] }));
  assert.equal(camp.arrival, '10:40');
  assert.equal(camp.arrivalSource, 'server');
  assert.equal(camp.timeMismatch, true);
  assert.equal(camp.results.punctuality, 0);
  // A selfie uploaded by staff, or on another day, says nothing about arrival.
  for (const receipt of [{ source: 'staff', receivedAt: at('15:00') }, { source: 'executor', receivedAt: at('10:00', '2026-12-12') }]) {
    const other = judgeCamp(held({ selfieReceipts: [{ type: 'in', withinRadius: true, ...receipt }] })).camp;
    assert.equal(other.arrivalSource, 'in_time');
    assert.equal(other.results.punctuality, 1);
    assert.equal(other.results.selfie, null);
  }
});

test('an earlier worker\'s selfie does not count for the one who replaced them', () => {
  const camp = judgeCamp(held({
    hcwAssignmentHistory: [
      { hcwContactId: 'h9', assignedAt: at('07:00'), endedAt: at('09:30'), endReason: 'changed' },
      { hcwContactId: 'h1', assignedAt: at('09:30'), endedAt: null },
    ],
    selfieReceipts: [
      { type: 'in', source: 'executor', receivedAt: at('09:00'), withinRadius: true },
      { type: 'in', source: 'executor', receivedAt: at('10:12'), withinRadius: true },
    ],
  })).camp;
  assert.equal(camp.arrival, '10:12');
});

test('only cancellations the worker caused count, against the worker who was assigned', () => {
  const judged = judgeCamp(lost('hcw_backout'));
  assert.equal(judged.worker.key, 'c:h1');
  assert.equal(judged.camp.results.kept, 0);
  for (const reason of ['adverse_weather', 'device_failure', 'hcw_unavailability', 'force_majeure']) {
    assert.equal(judgeCamp(lost(reason)).skipped, 'other', reason);
  }
  assert.equal(judgeCamp(lost('hcw_backout', { cancelledBy: 'brand' })).skipped, 'other');
  assert.equal(judgeCamp(lost('hcw_backout', { hcwAssignmentHistory: [] })).skipped, 'unnamed');
  assert.equal(judgeCamp(held({ executionStatus: 'Camp Scheduled' })).skipped, 'open');
});

test('a replacement is not blamed for the backout before them', () => {
  assert.equal(resultsOf(held({ anyEscalation: 'HCW Backout' })).escalations, 1);
  assert.equal(resultsOf(held({ anyEscalation: 'Punctuality Related' })).escalations, 0);
});

test('missing details are left out, never scored as zero', () => {
  const bare = held({ attire: '', labCoat: '', selfieReceipts: [], inTime: '' });
  assert.deepEqual(resultsOf(bare), { kept: 1, punctuality: null, selfie: null, grooming: null, escalations: 1 });
  const thin = scoreWorkers(Array.from({ length: 6 }, () => bare)).rows[0];
  assert.equal(thin.score, null);
  assert.equal(thin.reason, 'few_details');
  // Without a clinic pin, a selfie on time cannot be placed.
  assert.equal(resultsOf(held({ selfieReceipts: [{ type: 'in', source: 'executor', receivedAt: at('09:58'), withinRadius: null }] })).selfie, null);
  assert.equal(scoreWorkers(Array.from({ length: 4 }, () => held())).rows[0].reason, 'few_camps');
  // Selfies missing everywhere: the other 85 of 100 decide.
  const noSelfie = scoreWorkers(Array.from({ length: 5 }, () => held({ selfieReceipts: [] }))).rows[0];
  assert.equal(noSelfie.weight, 85);
  assert.equal(noSelfie.score, 100);
});

test('workers are listed by name, and camps without a named worker are counted', () => {
  const { rows, skipped } = scoreWorkers([
    held({ hcwContactId: 'h2', hcwName: 'Zoya' }), held(), held({ hcwContactId: null, hcwName: 'Bala', hcwContact: '+91 98765 43210' }),
    held({ hcwContactId: null, hcwName: 'bala', hcwContact: '9876543210' }), lost('punctuality', { hcwAssignmentHistory: [] }), held({ executionStatus: 'Camp Scheduled' }),
  ]);
  assert.deepEqual(rows.map((r) => [r.name.toLowerCase(), r.camps.length]), [['anita', 1], ['bala', 2], ['zoya', 1]]);
  assert.deepEqual(skipped, { open: 1, unnamed: 1 });
});

test('month and access rules', () => {
  const now = new Date('2026-12-23T05:00:00Z');
  assert.equal(resolveMonth('', now), '2026-12');
  assert.throws(() => resolveMonth('2027-01', now), /earlier/);
  assert.throws(() => resolveMonth('2026-13', now), /Choose a month/);
  assert.equal(canSeeHcwScores({ systemRole: 'Super Admin' }), true);
  assert.equal(canSeeHcwScores({ systemRole: 'Admin', designation: 'Ops. Manager' }), false);
  assert.equal(canSeeHcwScores({ systemRole: 'Admin', designation: 'Team Leader' }), false);
  assert.equal(canSeeHcwScores({ systemRole: 'User' }), false);
});
