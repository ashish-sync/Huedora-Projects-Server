import { defineCollection } from '../../store/filedb.js';
import { softDelete } from '../common/counter.model.js';

/** Admin-managed URL redirects for existing client-facing links (Document One → System Configuration). */
export const RerouteRule = defineCollection('reroute_rules', {
  ...softDelete,
  /** Unique lookup key: normalized pathname (no query/hash). */
  sourceKey: '',
  /** Display / audit copy of what the admin entered. */
  sourceUrl: '',
  /** Absolute URL or same-origin path for the working destination. */
  destinationUrl: '',
  /** Normalized destination pathname when destination is same-origin path-like. */
  destinationKey: '',
  isEnabled: true,
  expiresAt: null,
  reason: '',
  hitCount: 0,
  lastHitAt: null,
  /** Recent successful redirects (newest first, capped). */
  hitHistory: [],
  /** Admin change log (newest first, capped). */
  changeHistory: [],
  createdBy: null,
  updatedBy: null,
});

export const MAX_HIT_HISTORY = 50;
export const MAX_CHANGE_HISTORY = 40;
export const MAX_REDIRECT_HOPS = 5;

function trimSlash(pathname = '/') {
  const raw = String(pathname || '/');
  if (raw === '/') return '/';
  return raw.replace(/\/+$/, '') || '/';
}

/**
 * Parse an admin-entered URL or path into a stable key + display fields.
 * Query/hash are stripped from the source key so matching ignores them;
 * incoming query strings are re-applied at resolve time.
 */
export function parseRedirectUrl(raw, { fallbackOrigin = '' } = {}) {
  const input = String(raw || '').trim();
  if (!input) {
    return { ok: false, error: 'URL is required' };
  }

  let url;
  try {
    if (/^https?:\/\//i.test(input)) {
      url = new URL(input);
    } else if (input.startsWith('/')) {
      const origin = fallbackOrigin || 'https://tylo.local';
      url = new URL(input, origin);
    } else if (input.includes('.') && !input.includes(' ')) {
      url = new URL(`https://${input}`);
    } else if (input.includes('/')) {
      const origin = fallbackOrigin || 'https://tylo.local';
      url = new URL(input.startsWith('/') ? input : `/${input}`, origin);
    } else {
      return { ok: false, error: 'Enter a full URL or a path starting with /' };
    }
  } catch {
    return { ok: false, error: 'Enter a valid URL or path' };
  }

  const pathname = trimSlash(url.pathname || '/');
  if (!pathname || pathname === '/') {
    // Allow root only when explicitly entered; still valid for rare cases.
  }

  const isAbsolute = /^https?:\/\//i.test(input) || (input.includes('.') && !input.startsWith('/'));
  const display = isAbsolute
    ? `${url.origin}${pathname}${url.search || ''}`
    : `${pathname}${url.search || ''}`;

  return {
    ok: true,
    sourceKey: pathname,
    pathname,
    search: url.search || '',
    origin: url.origin,
    displayUrl: display,
    isAbsolute,
    href: url.href,
  };
}

export function parseExpiry(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw).trim();
  if (!value) return null;
  // Date-only → end of that IST calendar day in UTC storage via Date parse of local noon-safe ISO.
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59.999+05:30` : value;
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) {
    throw new Error('Expiry must be a valid date');
  }
  return dt.toISOString();
}

export function isRuleExpired(rule, now = new Date()) {
  if (!rule?.expiresAt) return false;
  const exp = new Date(rule.expiresAt);
  if (Number.isNaN(exp.getTime())) return false;
  return exp.getTime() <= now.getTime();
}

export function normalizeReroutePayload(body = {}, { fallbackOrigin = '' } = {}) {
  const source = parseRedirectUrl(body.sourceUrl || body.sourcePath || body.fromUrl, { fallbackOrigin });
  if (!source.ok) {
    return { ok: false, error: source.error };
  }
  const destination = parseRedirectUrl(body.destinationUrl || body.toUrl || body.targetUrl, {
    fallbackOrigin,
  });
  if (!destination.ok) {
    return { ok: false, error: destination.error || 'Destination URL is required' };
  }

  let expiresAt = null;
  try {
    expiresAt = parseExpiry(body.expiresAt);
  } catch (err) {
    return { ok: false, error: err.message || 'Invalid expiry' };
  }

  const reason = String(body.reason || '').trim();
  const isEnabled = !(body.isEnabled === false || body.isEnabled === 'false' || body.enabled === false);

  return {
    ok: true,
    sourceKey: source.sourceKey,
    sourceUrl: source.displayUrl,
    destinationUrl: destination.isAbsolute ? destination.displayUrl : destination.displayUrl,
    destinationKey: destination.sourceKey,
    destinationIsAbsolute: destination.isAbsolute,
    expiresAt,
    reason,
    isEnabled,
  };
}

export function pushCapped(list, entry, max) {
  const next = [entry, ...(Array.isArray(list) ? list : [])];
  return next.slice(0, max);
}

export function snapshotRule(row = {}) {
  return {
    sourceKey: row.sourceKey || '',
    sourceUrl: row.sourceUrl || '',
    destinationUrl: row.destinationUrl || '',
    destinationKey: row.destinationKey || '',
    isEnabled: row.isEnabled !== false,
    expiresAt: row.expiresAt || null,
    reason: row.reason || '',
  };
}
