import { AppError } from '../../utils/helpers.js';
import { formatDate } from '../../utils/dateFormat.js';

/** Any stored date → YYYY-MM-DD in IST. */
export function toPaymentDay(value) {
  const text = value == null ? '' : String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const match = /^(\d{2})-(\d{2})-(\d{4})/.exec(formatDate(value) || '');
  return match ? `${match[3]}-${match[2]}-${match[1]}` : '';
}

/** Optional payment date from a form: '' when not sent, never a future day. */
export function readPaymentDate(value) {
  if (value == null || String(value).trim() === '') return '';
  const day = toPaymentDay(value);
  if (!day) throw new AppError('Enter a valid payment date', 400, 'VALIDATION_ERROR');
  if (day > toPaymentDay(new Date().toISOString())) {
    throw new AppError('Payment date cannot be in the future', 400, 'VALIDATION_ERROR');
  }
  return day;
}
