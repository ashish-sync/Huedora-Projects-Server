import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';

/**
 * One general limit for the whole API, on top of the stricter limits on sign-in,
 * public links, imports and AI. Generous on purpose: dashboards fire many calls at
 * once, so normal use never comes near it; a runaway script or stolen login does.
 *
 * Signed-in callers are counted per user (so an office sharing one IP is fine);
 * everyone else per IP.
 */
const WINDOW_MS = 5 * 60 * 1000;
const PER_USER = Number(process.env.API_RATE_LIMIT_PER_USER) || (env.isProd ? 1500 : 20000);
const PER_IP = Number(process.env.API_RATE_LIMIT_PER_IP) || (env.isProd ? 600 : 20000);

/** Probes, Meta's webhook bursts and image links (opened without a Bearer header) are not counted. */
const SKIP_PREFIXES = [
  '/api/v1/health',
  '/api/v1/live',
  '/api/v1/ready',
  '/api/v1/files/signed',
  '/api/v1/whatsapp/webhook',
  '/api/v1/ingest/whatsapp/webhook',
];

const USER_KEY = Symbol('apiRateLimitUser');

export function signedInUserId(req) {
  if (req[USER_KEY] !== undefined) return req[USER_KEY];
  let userId = '';
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ')) {
    try {
      const payload = jwt.verify(header.slice(7), env.jwtAccessSecret);
      userId = payload?.sub ? String(payload.sub) : '';
    } catch {
      userId = '';
    }
  }
  req[USER_KEY] = userId;
  return userId;
}

export function apiRateLimitKey(req) {
  const userId = signedInUserId(req);
  return userId ? `u:${userId}` : `ip:${req.ip || 'unknown'}`;
}

export function shouldSkipApiRateLimit(req) {
  const url = String(req.originalUrl || req.url || '');
  if (!url.startsWith('/api/')) return true;
  return SKIP_PREFIXES.some((p) => url === p || url.startsWith(`${p}?`) || url.startsWith(`${p}/`));
}

export function createApiRateLimiter({ perUser = PER_USER, perIp = PER_IP, windowMs = WINDOW_MS } = {}) {
  return rateLimit({
    windowMs,
    limit: (req) => (signedInUserId(req) ? perUser : perIp),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: apiRateLimitKey,
    skip: shouldSkipApiRateLimit,
    message: {
      error: { message: 'Too many requests. Wait a few minutes and try again.', code: 'RATE_LIMIT' },
    },
  });
}

export const apiRateLimiter = createApiRateLimiter();
