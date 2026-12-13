import crypto from 'crypto';

/**
 * Verify Meta's X-Hub-Signature-256 over the exact raw request bytes (ADR-005).
 * Fails closed: missing secret, missing/garbled header or length mismatch → false.
 */
export function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret || !Buffer.isBuffer(rawBody)) return false;
  const header = String(signatureHeader || '');
  if (!header.startsWith('sha256=')) return false;
  const received = header.slice(7).trim();
  if (!/^[a-f0-9]{64}$/i.test(received)) return false;
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(received, 'hex'));
}

export function signPayloadForTests(rawBody, appSecret) {
  return `sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
}

/** Constant-time string compare for the GET verify token. */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  if (!x.length || x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}
