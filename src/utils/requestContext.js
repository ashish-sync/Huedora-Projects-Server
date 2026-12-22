import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Who is doing what, for the whole life of one API request — so the Activity Log can
 * name the person, IP and request without every route passing them along.
 */
const storage = new AsyncLocalStorage();

export function requestContextMiddleware(req, res, next) {
  const ctx = { req, auditedIds: new Set(), wroteAudit: false, changes: [] };
  storage.run(ctx, () => {
    res.on('finish', () => {
      for (const fn of finishHandlers) {
        try {
          fn(ctx, req, res);
        } catch (err) {
          console.error('[request-context] finish handler failed', err?.message);
        }
      }
    });
    next();
  });
}

const finishHandlers = [];
/** Run `fn(ctx, req, res)` after every request's response is sent. */
export function onRequestFinish(fn) {
  finishHandlers.push(fn);
}

export function currentRequestContext() {
  return storage.getStore() || null;
}

/** Run `fn` inside a fresh context (tests, or work that should be attributed as a request). */
export function runWithRequestContext(ctx, fn) {
  return storage.run({ auditedIds: new Set(), wroteAudit: false, changes: [], ...ctx }, fn);
}

export function clientIp(req) {
  if (!req) return null;
  return req.ip || req.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || null;
}
