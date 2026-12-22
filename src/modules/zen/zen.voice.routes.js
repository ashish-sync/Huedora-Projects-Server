import { Readable } from 'stream';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../config/constants.js';
import { env } from '../../config/env.js';

/**
 * Zen Voice: text to speech for signed-in Tylo One users.
 *
 * The voice engine (zen-tts/ in this repo) runs as its own small service on the same
 * server, reachable only from localhost. This route is the only way in: it checks the
 * Tylo One login, then passes the request through and streams the audio back as it is made.
 * QA and Prod share the one engine, which runs one job at a time.
 */
const router = Router();

const voiceLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: env.isProd ? 20 : 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `zen-voice:${req.user?._id || req.ip || 'anon'}`,
  message: { error: { code: 'VOICE_RATE_LIMITED', message: 'Too many requests. Wait a minute and try again.' } },
});

function engineHeaders(req, extra = {}) {
  return {
    // The engine limits per caller and allows one job each: key it by user, not by this server's IP.
    'X-Forwarded-For': `user:${req.user?._id || 'unknown'}`,
    ...(env.zenVoiceKey ? { Authorization: `Bearer ${env.zenVoiceKey}` } : {}),
    ...extra,
  };
}

async function engineFetch(req, path, init = {}) {
  return fetch(`${env.zenVoiceUrl}${path}`, { ...init, headers: engineHeaders(req, init.headers) });
}

const unavailable = (res) =>
  res.status(503).json({
    error: { code: 'VOICE_UNAVAILABLE', message: 'Zen Voice is not running on this server right now.' },
  });

/** Voices, limits and whether the engine is up. */
// Same gate as the Zen assistant: any Tylo One staff user (any module permission).
const requireAnyModulePermission = requirePermission(...Object.values(PERMISSIONS));

router.get('/status', authenticate, requireAnyModulePermission, async (req, res) => {
  try {
    const r = await engineFetch(req, '/api/voices', { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return unavailable(res);
    const info = await r.json();
    res.json({
      data: {
        available: true,
        voices: info.voices,
        speed: info.speed,
        maxChars: info.maxChars,
      },
    });
  } catch {
    unavailable(res);
  }
});

/**
 * Streams speech: frames of [1-byte type][4-byte length][payload] (see zen-tts/README.md).
 * Body: { text, voice, speed }.
 */
router.post('/stream', authenticate, requireAnyModulePermission, voiceLimiter, async (req, res) => {
  const { text, voice, speed, store } = req.body || {};
  if (typeof text !== 'string' || !text.trim()) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Type some text first.' } });
    return;
  }
  const upstream = new AbortController();
  // Closing the tab or pressing Stop frees the engine for the next person.
  res.on('close', () => upstream.abort());
  let r;
  try {
    r = await engineFetch(req, '/api/tts/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // store: false keeps private text (assistant answers) out of the engine's audio cache.
      body: JSON.stringify({ text, voice, speed, ...(store === false ? { store: false } : {}) }),
      signal: upstream.signal,
    });
  } catch {
    if (!res.headersSent) unavailable(res);
    return;
  }
  if (!r.ok || !r.body) {
    // Busy, too long, rate limited: pass the engine's own message on.
    const body = await r.json().catch(() => ({}));
    const message = body?.error || 'Zen Voice could not make this audio.';
    res.status(r.status || 502).json({ error: { code: r.status === 503 ? 'VOICE_BUSY' : 'VOICE_ERROR', message } });
    return;
  }
  res.status(200);
  res.setHeader('Content-Type', 'application/octet-stream');
  // no-transform keeps the compression middleware from buffering the stream
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  const rate = r.headers.get('x-sample-rate');
  if (rate) res.setHeader('X-Sample-Rate', rate);
  res.flushHeaders();
  const body = Readable.fromWeb(r.body);
  body.on('data', (chunk) => {
    res.write(chunk);
    res.flush?.();
  });
  body.on('end', () => res.end());
  body.on('error', () => res.end());
});

export default router;
