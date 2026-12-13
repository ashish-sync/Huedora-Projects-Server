/**
 * Normalised provider errors (ADR-002 / ADR-004).
 *
 * kind:
 * - retryable     request certainly not processed (pre-send network error, 5xx, transient Meta codes)
 * - rate_limited  Meta throttled us; retry with longer backoff
 * - auth          token invalid/expired or permission missing — pause all dispatch (circuit breaker)
 * - permanent     never retry (bad number, template mismatch, policy)
 * - ambiguous     request may have been accepted (timeout after send) — never auto-resend
 */

export class ProviderError extends Error {
  constructor(message, { kind = 'permanent', code = '', httpStatus = 0, details = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.code = String(code || '');
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

const RATE_LIMIT_CODES = new Set(['4', '80007', '130429', '131056', '131048']);
const RETRYABLE_CODES = new Set(['1', '2', '131000', '131016', '133004']);
const AUTH_CODES = new Set(['0', '3', '10', '190', '200', '131005', '131031', '131042', '368']);

/** Node/undici error codes that occur before the request body reached the server. */
const PRE_SEND_NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
]);

/** Meta error codes that mean the person no longer wants marketing messages. */
export const MARKETING_OPT_OUT_CODES = new Set(['131050']);

export function classifyMetaError(httpStatus, body) {
  const err = body?.error || {};
  const code = String(err.code ?? '');
  const sub = String(err.error_subcode ?? '');
  const message = err.error_user_msg || err.message || `Meta API error (HTTP ${httpStatus})`;
  let kind = 'permanent';
  if (httpStatus === 401 || AUTH_CODES.has(code)) kind = 'auth';
  else if (httpStatus === 429 || RATE_LIMIT_CODES.has(code)) kind = 'rate_limited';
  else if (httpStatus >= 500 || RETRYABLE_CODES.has(code)) kind = 'retryable';
  return new ProviderError(message, {
    kind,
    code: code || String(httpStatus),
    httpStatus,
    details: {
      subcode: sub || undefined,
      type: err.type,
      fbtraceId: err.fbtrace_id,
      errorData: err.error_data?.details,
    },
  });
}

/**
 * Classify a thrown fetch error.
 * @param {Error} error
 * @param {{ timedOut: boolean }} ctx timedOut=true when our AbortController fired.
 */
export function classifyNetworkError(error, { timedOut = false } = {}) {
  const causeCode = String(error?.cause?.code || error?.code || '');
  if (PRE_SEND_NETWORK_CODES.has(causeCode)) {
    return new ProviderError(`Network error before send (${causeCode})`, { kind: 'retryable', code: causeCode });
  }
  if (timedOut || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
    return new ProviderError('Timed out waiting for Meta; the message may or may not have been accepted', {
      kind: 'ambiguous',
      code: 'TIMEOUT',
    });
  }
  // Socket reset mid-flight etc. — we cannot know whether Meta processed it.
  return new ProviderError(`Network error during send (${causeCode || error?.message || 'unknown'})`, {
    kind: 'ambiguous',
    code: causeCode || 'NETWORK',
  });
}

export function toProviderError(error) {
  if (error instanceof ProviderError) return error;
  return new ProviderError(String(error?.message || error), { kind: 'ambiguous', code: 'UNKNOWN' });
}
