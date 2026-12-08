import { AppError } from '../../utils/helpers.js';

/** Default portal capabilities — all on for a professional Client One programme. */
export const CLIENT_ONE_FEATURE_KEYS = [
  'dashboard',
  'campTracker',
  'hcw',
  'calendar',
  'invoices',
  'annexures',
  'mis',
  'campRequestLink',
  'poUpload',
  'deviceBooking',
  'deviceBookingManage',
  'clinicInsights',
];

export const DEFAULT_CLIENT_ONE_FEATURES = Object.freeze({
  dashboard: true,
  campTracker: true,
  hcw: false,
  calendar: false,
  invoices: true,
  annexures: false,
  mis: true,
  campRequestLink: true,
  poUpload: true,
  /** Off until programme explicitly enables Device Scheduling for Client One. */
  deviceBooking: false,
  deviceBookingManage: false,
  /** Same-day clinic monitoring insights for Client One (Sab Theek–based). */
  clinicInsights: true,
});

/**
 * Organogram levels allowed to book camps (User Base).
 * Main Client One login is gated only by Portal permissions (deviceBooking).
 */
export const CAMP_BOOKER_KEYS = [
  'zonal',
  'regional',
  'area',
  'territory',
];

export const DEFAULT_CAMP_BOOKERS = Object.freeze({
  zonal: true,
  regional: true,
  area: true,
  territory: true,
});

export function normalizeClientOneFeatures(raw) {
  const out = { ...DEFAULT_CLIENT_ONE_FEATURES };
  if (!raw || typeof raw !== 'object') return out;
  for (const key of CLIENT_ONE_FEATURE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      out[key] = raw[key] !== false;
    }
  }
  return out;
}

export function normalizeCampBookers(raw) {
  const out = { ...DEFAULT_CAMP_BOOKERS };
  if (!raw || typeof raw !== 'object') return out;
  for (const key of CAMP_BOOKER_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      out[key] = raw[key] !== false;
    }
  }
  return out;
}

/** Map member.level → camp booker key (null = main programme login). */
export function resolveCampBookerKey(member = null) {
  if (!member || !member._id) return null;
  const level = String(member.level || member.designation || '').trim().toLowerCase();
  if (level === 'zonal' || level === 'ho') return 'zonal';
  if (level === 'regional') return 'regional';
  if (level === 'area') return 'area';
  if (level === 'territory' || level === 'location') return 'territory';
  return null;
}

export function canBookCamps(access, member = null) {
  const key = resolveCampBookerKey(member);
  // Main Client One login: portal Device booking permission is enough.
  if (!key) return true;
  const bookers = normalizeCampBookers(access?.campBookers);
  return bookers[key] !== false;
}

export function assertCanBookCamps(access, member = null) {
  if (!canBookCamps(access, member)) {
    throw new AppError(
      'Your login level is not allowed to book camps for this programme',
      403,
      'CAMP_BOOKING_FORBIDDEN',
    );
  }
  return true;
}

export function assertClientOneFeature(access, featureKey) {
  const features = normalizeClientOneFeatures(access?.features);
  if (!CLIENT_ONE_FEATURE_KEYS.includes(featureKey)) {
    throw new AppError('Unknown Client One feature', 400, 'VALIDATION_ERROR');
  }
  if (features[featureKey] === false) {
    throw new AppError('This feature is not enabled for your programme', 403, 'FEATURE_DISABLED');
  }
  return features;
}
