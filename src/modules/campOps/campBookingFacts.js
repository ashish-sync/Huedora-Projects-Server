/**
 * Three facts about how a camp was booked, which the WhatsApp messages need later:
 *
 * - `startTimeMissing`: nobody gave a start time, so the 9:00 AM on the camp was filled in by Tylo One.
 *   Messages then say "To be confirmed" and nothing is timed from it.
 * - `campDateUnconfirmed`: no camp date could be read, so the one on the camp is a guess. Nobody is
 *   messaged about the camp, and it cannot be approved, until staff correct or confirm the date.
 * - `bulkBooking`: the camp came from an uploaded file, or from a paste, email or WhatsApp message
 *   that added two or more camps.
 */
import { normalizeTimeOfDay } from '../../utils/dateFormat.js';
import { parseLocalDateInput } from './campOps.helpers.js';
import { CampOpsCamp } from './campOps.model.js';

export const FILLED_IN_START_TIME = '09:00';

const clock = (value) => normalizeTimeOfDay(value) || String(value ?? '').trim();

/**
 * For a row or form about to become a camp. A row keeps its mark while it is previewed and edited,
 * so the mark counts only as long as the time is still the filled-in one.
 */
export function isStartTimeMissing({ startTime, startTimeMissing } = {}) {
  const given = clock(startTime);
  return !given || (startTimeMissing === true && given === FILLED_IN_START_TIME);
}

/** For a saved camp being edited: a changed time, or a confirmation of the same time, clears the mark. */
export function isStartTimeStillMissing(existing, body = {}) {
  if (existing?.startTimeMissing !== true || body.startTimeMissing === false) return false;
  const given = clock(body.startTime);
  return !given || given === clock(existing.startTime);
}

const dayOf = (value) => parseLocalDateInput(value) || String(value ?? '').trim();

/** For a row about to become a camp: `campDateGuess` counts only while the date is still the guessed one. */
export function isCampDateUnconfirmed({ campDate, campDateGuess } = {}) {
  return Boolean(campDateGuess) && dayOf(campDate) === dayOf(campDateGuess);
}

/** For a saved camp being edited: a changed date, or a confirmation of the same one, settles it. */
export function campDateFacts(existing, body = {}, now = new Date()) {
  if (existing?.campDateUnconfirmed !== true) {
    return { campDateUnconfirmed: false, campDateConfirmedAt: existing?.campDateConfirmedAt || '' };
  }
  const given = dayOf(body.campDate);
  const settled = body.campDateUnconfirmed === false || (Boolean(given) && given !== dayOf(existing.campDate));
  return { campDateUnconfirmed: !settled, campDateConfirmedAt: settled ? now.toISOString() : '' };
}

/** Marks the camps one paste, email or message added, when there are two or more. */
export async function markBulkBooking(campRefIds = []) {
  const ids = [...new Set(campRefIds.filter(Boolean).map(String))];
  if (ids.length < 2) return 0;
  for (const _id of ids) {
    const camp = await CampOpsCamp.findOne({ _id });
    if (!camp || camp.bulkBooking) continue;
    camp.bulkBooking = true;
    await camp.save();
  }
  return ids.length;
}
