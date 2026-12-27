/** How a finished camp went, from what was recorded on it. */
import { parseTimeToMinutes, resolveCampSchedule } from './campOps.helpers.js';

const HALF_DAY = 12 * 60;

/** Minutes from one clock time to another, across midnight when that is nearer; 0 when either is missing. */
function minutesBetween(from, to) {
  const a = parseTimeToMinutes(from);
  const b = parseTimeToMinutes(to);
  if (a == null || b == null) return 0;
  const gap = b - a;
  if (gap < -HALF_DAY) return gap + 2 * HALF_DAY;
  return gap > HALF_DAY ? gap - 2 * HALF_DAY : gap;
}

/** Minutes the HCW arrived after the start; 0 when on time, or when no start or arrival time was given. */
export const lateMinutes = (camp) => (camp.startTimeMissing ? 0 : Math.max(0, minutesBetween(camp.startTime, camp.inTime)));

/** Minutes the HCW arrived after the start, or minus the minutes before it; null when it is not known. */
export const arrivalMinutes = (camp) => (camp.startTimeMissing || parseTimeToMinutes(camp.startTime) == null || parseTimeToMinutes(camp.inTime) == null
  ? null : minutesBetween(camp.startTime, camp.inTime));

/** Minutes the HCW left before the end. Unknown, so 0, when the camp never had a start time. */
export const leftEarlyMinutes = (camp) => (camp.startTimeMissing ? 0 : Math.max(0, minutesBetween(camp.outTime, resolveCampSchedule(camp).endTime)));

export const peopleScreened = (camp) => Math.max(0, Math.floor(Number(camp.actualPatients ?? camp.patientsCount) || 0));
