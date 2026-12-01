import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  elapsedWorkingMs,
  isReviewOverdue,
  elapsedAdvanceBookingWorkingMs,
  elapsedCampCycleWorkingMs,
  classifyCampCycleHours,
  REVIEW_CALENDAR_PROFILE,
  BOOKING_CALENDAR_PROFILE,
  CYCLE_KPI_CALENDAR_PROFILE,
} from './campWorkingCalendars.js';
import { elapsedWorkingMs as reviewElapsed } from './campOps.requestReview.js';
import { elapsedAdvanceBookingWorkingMs as bookingElapsed } from './campAdvanceBooking.js';
import { elapsedCampCycleWorkingMs as cycleElapsed } from '../dashboards/campCycleWorkingHours.js';

describe('campWorkingCalendars (CAMP-012)', () => {
  it('re-exports review / booking / cycle calculators unchanged', () => {
    const start = new Date('2026-03-02T04:30:00.000Z'); // Mon 10:00 IST
    const end = new Date('2026-03-02T10:30:00.000Z'); // Mon 16:00 IST
    assert.equal(elapsedWorkingMs(start, end), reviewElapsed(start, end));
    assert.equal(elapsedAdvanceBookingWorkingMs(start, end), bookingElapsed(start, end));
    assert.equal(elapsedCampCycleWorkingMs(start, end), cycleElapsed(start, end));
    assert.equal(classifyCampCycleHours(10), 'Good');
    assert.equal(classifyCampCycleHours(20), 'Average');
    assert.equal(classifyCampCycleHours(40), 'Poor');
  });

  it('keeps profile windows behaviour-identical', () => {
    assert.equal(REVIEW_CALENDAR_PROFILE.workStartHour, 9);
    assert.equal(REVIEW_CALENDAR_PROFILE.workEndHour, 19);
    assert.equal(BOOKING_CALENDAR_PROFILE.workStartHour, 10);
    assert.equal(BOOKING_CALENDAR_PROFILE.workEndHour, 19);
    assert.equal(CYCLE_KPI_CALENDAR_PROFILE.workStartHour, 10);
    assert.equal(isReviewOverdue(null), false);
  });
});
