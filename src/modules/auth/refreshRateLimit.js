import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { env } from '../../config/env.js';

const WINDOW_MS = 15 * 60 * 1000;
const LIMIT = env.isProd ? 120 : 300;

/**
 * Who a session refresh counts against. A genuine refresh token counts per user, so an office
 * sharing one internet address is not signed out together. Missing or forged tokens count per
 * address, so guessing is limited exactly as before.
 */
export function refreshRateLimitKey(req) {
  const token = req.cookies?.refreshToken || req.body?.refreshToken;
  if (token) {
    try {
      const payload = jwt.verify(String(token), env.jwtRefreshSecret);
      if (payload?.sub) return `u:${payload.sub}`;
    } catch {
      /* not a genuine token: fall through to the address */
    }
  }
  return `ip:${req.ip || 'unknown'}`;
}

export function createRefreshRateLimiter({ limit = LIMIT, windowMs = WINDOW_MS } = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: refreshRateLimitKey,
    message: { error: { message: 'Too many refresh attempts. Try again later.', code: 'RATE_LIMIT' } },
  });
}
