/**
 * CAMP-012 — Org working-calendar registry (W1.5).
 * One service with named profiles. Numeric windows stay behaviour-identical
 * to the pre-W1 calculators (review 09–19 / booking & KPI 10–19).
 */

import {
  ADVANCE_BOOKING_WORK_START_HOUR,
  ADVANCE_BOOKING_WORK_END_HOUR,
  ADVANCE_BOOKING_WORKING_HOURS,
  ADVANCE_BOOKING_WORKING_MS,
  elapsedAdvanceBookingWorkingMs,
} from './campAdvanceBooking.js';
import { elapsedWorkingMs, isReviewOverdue } from './campOps.requestReview.js';
import {
  CAMP_CYCLE_WORK_START_HOUR,
  CAMP_CYCLE_WORK_END_HOUR,
  CAMP_CYCLE_GOOD_MAX_HOURS,
  CAMP_CYCLE_AVERAGE_MAX_HOURS,
  elapsedCampCycleWorkingMs,
} from '../dashboards/campCycleWorkingHours.js';

/** Band classifier for cycle KPI hours (behaviour-identical to classifyCampCycleFromWorkingHours). */
export function classifyCampCycleHours(hours) {
  const n = Number(hours);
  if (!Number.isFinite(n)) return 'Pending';
  if (n <= CAMP_CYCLE_GOOD_MAX_HOURS) return 'Good';
  if (n <= CAMP_CYCLE_AVERAGE_MAX_HOURS) return 'Average';
  return 'Poor';
}

/** Shared org defaults (Sunday off). Profiles may override start/end hours. */
export const ORG_WORKING_CALENDAR = Object.freeze({
  timeZone: 'Asia/Kolkata',
  weekdays: [1, 2, 3, 4, 5, 6], // Mon–Sat
  sundayOff: true,
});

/** Request review SLA — 09:00–19:00, 6 working hours. */
export const REVIEW_CALENDAR_PROFILE = Object.freeze({
  id: 'request_review',
  label: 'Request review SLA',
  workStartHour: 9,
  workEndHour: 19,
  slaWorkingHours: 6,
  sundayOff: true,
});

/** Advance booking — 10:00–19:00, ≥18 working hours. */
export const BOOKING_CALENDAR_PROFILE = Object.freeze({
  id: 'advance_booking',
  label: 'Advance booking lead time',
  workStartHour: ADVANCE_BOOKING_WORK_START_HOUR,
  workEndHour: ADVANCE_BOOKING_WORK_END_HOUR,
  requiredWorkingHours: ADVANCE_BOOKING_WORKING_HOURS,
  requiredWorkingMs: ADVANCE_BOOKING_WORKING_MS,
  sundayOff: true,
});

/** Camp cycle KPI — 10:00–19:00; Good ≤16h, Average ≤32h. */
export const CYCLE_KPI_CALENDAR_PROFILE = Object.freeze({
  id: 'camp_cycle_kpi',
  label: 'Camp cycle KPI bands',
  workStartHour: CAMP_CYCLE_WORK_START_HOUR,
  workEndHour: CAMP_CYCLE_WORK_END_HOUR,
  goodMaxHours: CAMP_CYCLE_GOOD_MAX_HOURS,
  averageMaxHours: CAMP_CYCLE_AVERAGE_MAX_HOURS,
  sundayOff: true,
});

export const CAMP_WORKING_CALENDAR_PROFILES = Object.freeze({
  request_review: REVIEW_CALENDAR_PROFILE,
  advance_booking: BOOKING_CALENDAR_PROFILE,
  camp_cycle_kpi: CYCLE_KPI_CALENDAR_PROFILE,
});

/** Meta/DTO snapshot — no live computation. */
export function buildWorkingCalendarMeta() {
  return {
    org: ORG_WORKING_CALENDAR,
    profiles: CAMP_WORKING_CALENDAR_PROFILES,
    /** Explicit note for ops: three profiles share one registry; windows differ by design today. */
    note:
      'Profiles share Mon–Sat / Sunday-off. Review uses 09–19; booking and cycle KPI use 10–19 until an org setting unifies hours.',
  };
}

export {
  elapsedWorkingMs,
  isReviewOverdue,
  elapsedAdvanceBookingWorkingMs,
  elapsedCampCycleWorkingMs,
};
