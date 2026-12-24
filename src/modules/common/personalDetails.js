/** Date of Birth and the greetings tick: the same for contacts, people under a provider and users. */
import { AppError } from '../../utils/helpers.js';
import { istTodayIso } from '../campOps/istTime.js';

export const PERSONAL_DETAIL_KEYS = ['dateOfBirth', 'whatsappGreetings'];

function isRealDate(value) {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  return Boolean(at) && !Number.isNaN(at.getTime()) && at.toISOString().startsWith(value) && value >= '1900-01-01';
}

/** Only the details that were sent: left out means unchanged, sent empty means cleared. */
export function readPersonalDetails(body = {}) {
  const out = {};
  if (body.dateOfBirth !== undefined) {
    out.dateOfBirth = String(body.dateOfBirth ?? '').trim();
    if (out.dateOfBirth && !(isRealDate(out.dateOfBirth) && out.dateOfBirth < istTodayIso())) {
      throw new AppError('Date of Birth must be a real date in the past', 400, 'VALIDATION_ERROR');
    }
  }
  if (body.whatsappGreetings !== undefined) out.whatsappGreetings = body.whatsappGreetings === true;
  // Ticking again ends a pause, see greetings/birthdayReplies.js.
  if (out.whatsappGreetings) out.greetingsPaused = '';
  return out;
}

/** Sets them on a stored record; an emptied date is cleared on purpose, which saving otherwise ignores. */
export function applyPersonalDetails(doc, body) {
  const details = readPersonalDetails(body);
  Object.assign(doc, details);
  const cleared = Object.keys(details).filter((key) => details[key] === '');
  if (cleared.length) doc.__clearKeys = [...(Array.isArray(doc.__clearKeys) ? doc.__clearKeys : []), ...cleared];
}
