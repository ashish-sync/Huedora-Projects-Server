import test from 'node:test';
import assert from 'node:assert/strict';
import { freshWorld, stopBackends } from '../whatsapp/testing/harness.js';
import { CampOpsCamp } from './campOps.model.js';
import { campDateFacts, isCampDateUnconfirmed, isStartTimeMissing, isStartTimeStillMissing, markBulkBooking } from './campBookingFacts.js';
import { parsedFieldsToCampRow } from './campRequestParser.service.js';
import { parseCampMessages } from './communications/utils/campMessageParser.js';
import { formatCampTextPayload } from './campOps.helpers.js';
import { getRequestStageBlockers } from './campOps.requestValidation.js';
import { createCampFromRow } from './communications/campCreation.service.js';

test.after(stopBackends);

test('a start time nobody gave is noted, and a real 9:00 AM is not', () => {
  assert.equal(isStartTimeMissing({}), true);
  assert.equal(isStartTimeMissing({ startTime: '09:00' }), false);
  assert.equal(isStartTimeMissing({ startTime: '09:00', startTimeMissing: true }), true, 'carried through a preview');
  assert.equal(isStartTimeMissing({ startTime: '11:30', startTimeMissing: true }), false, 'filled in on the preview');
  assert.equal(isStartTimeMissing({ startTime: '09:00', startTimeMissing: 'true' }), false);
});

test('entering a time later clears the note; saving the form unchanged keeps it', () => {
  const camp = { startTime: '09:00', startTimeMissing: true };
  assert.equal(isStartTimeStillMissing(camp, { startTime: '09:00' }), true);
  assert.equal(isStartTimeStillMissing(camp, { remarks: 'x' }), true);
  assert.equal(isStartTimeStillMissing(camp, { startTime: '10:30' }), false);
  assert.equal(isStartTimeStillMissing(camp, { startTime: '09:00', startTimeMissing: false }), false);
  assert.equal(isStartTimeStillMissing({ startTime: '09:00' }, { startTime: '09:00' }), false);
});

test('the text parsers note it', () => {
  assert.equal(parsedFieldsToCampRow({ camp_start_time: '' }).startTimeMissing, true);
  assert.equal(parsedFieldsToCampRow({ camp_start_time: '10:00' }).startTimeMissing, false);
  const text = (time) => `Client: Intas\nDoctor: Dr Rao\n${time}City: Pune`;
  const without = parseCampMessages(text(''))[0].row;
  assert.equal(without.startTime, '09:00');
  assert.equal(without.startTimeMissing, true);
  const given = parseCampMessages(text('Start Time: 09:00\n'))[0].row;
  assert.deepEqual([given.startTime, given.startTimeMissing], ['09:00', false]);
});

test('an email or WhatsApp booking saves the note on the camp', async () => {
  await freshWorld('file');
  const save = (row) => createCampFromRow({
    row: { doctorName: 'Rao', campaignName: 'BMD', campaignType: 'Screening', campDate: '2027-01-15', ...row },
    client: { _id: 'c1', name: 'Intas' }, createdBy: { _id: 'u1' }, source: 'email', submittedAt: new Date(),
  });
  const saved = await CampOpsCamp.findOne({ _id: (await save({}))._id });
  assert.deepEqual([saved.startTime, saved.startTimeMissing, saved.bulkBooking], ['09:00', true, false]);
  assert.equal((await save({ doctorName: 'Mehta', startTime: '10:00' })).startTimeMissing, false);
});

test('a camp date that could not be read is noted until staff change or confirm it', async () => {
  await freshWorld('file');
  const [{ row }] = parseCampMessages('Client: Intas\nDoctor: Dr Rao\nCamp Date: next week\nCity: Pune');
  assert.equal(isCampDateUnconfirmed(row), true);
  assert.equal(isCampDateUnconfirmed({ ...row, campDate: '2099-01-15' }), false, 'corrected on the preview');
  assert.equal(isCampDateUnconfirmed(parseCampMessages('Client: Intas\nDoctor: Dr Rao\nCamp Date: 15-01-2099\nCity: Pune')[0].row), false);
  const camp = await createCampFromRow({ row, client: { _id: 'c1', name: 'Intas' }, createdBy: { _id: 'u1' }, source: 'email', submittedAt: new Date() });
  assert.equal(camp.campDateUnconfirmed, true);
  const message = 'Camp date must be corrected or confirmed';
  assert.ok(getRequestStageBlockers(camp).includes(message), 'so it cannot be approved');

  const now = new Date('2027-01-12T10:00:00Z');
  const settled = { campDateUnconfirmed: false, campDateConfirmedAt: now.toISOString() };
  assert.deepEqual(campDateFacts(camp, { campDate: camp.campDate, campDateUnconfirmed: true }, now), { campDateUnconfirmed: true, campDateConfirmedAt: '' });
  assert.deepEqual(campDateFacts(camp, { campDate: '2099-01-15', campDateUnconfirmed: true }, now), settled);
  assert.deepEqual(campDateFacts(camp, { campDate: camp.campDate, campDateUnconfirmed: false }, now), settled);
  assert.deepEqual(campDateFacts(settled, {}), settled);
  assert.equal(formatCampTextPayload(settled).campDateConfirmedAt, settled.campDateConfirmedAt, 'saved as it is');
  assert.ok(!getRequestStageBlockers({ ...camp.toObject(), ...settled }).includes(message));
});

test('two or more camps from one message are a bulk booking, one is not', async () => {
  await freshWorld('file');
  const camps = [];
  for (const campId of ['A', 'B', 'C']) camps.push(await CampOpsCamp.create({ campId }));
  const flag = async (i) => (await CampOpsCamp.findOne({ _id: camps[i]._id })).bulkBooking;
  assert.equal(await markBulkBooking([camps[0]._id, undefined]), 0);
  assert.equal(await flag(0), false);
  assert.equal(await markBulkBooking([camps[1]._id, camps[2]._id]), 2);
  assert.deepEqual([await flag(0), await flag(1), await flag(2)], [false, true, true]);
});

test('a typed camp date is read, in the usual ways of writing it', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-12T01:00:00+05:30') });
  const read = (date) => {
    const [camp] = parseCampMessages(`Client: Intas\nDoctor: Dr Rao\nCamp Date: ${date}\nCity: Pune`);
    return [camp.row.campDate, camp.partialFields.includes('campDate')];
  };
  for (const date of ['15-01-2027', '15/01/27', '15.01.2027', '2027-01-15', '15 Jan 2027', '15th January 2027', 'January 15 2027', '15 Jan', 'Jan 15th', '15/01/2027 (Friday)', '15-Jan-2027']) {
    assert.deepEqual(read(date), ['2027-01-15', false], date);
  }
  assert.deepEqual(read('12 Jan'), ['2027-01-12', false], 'today counts');
  assert.deepEqual(read('10 Jan'), ['2028-01-10', false], 'already past, so next year');
  assert.deepEqual(read('next week'), ['2027-01-12', true], 'unreadable, so it is flagged for review');
});
