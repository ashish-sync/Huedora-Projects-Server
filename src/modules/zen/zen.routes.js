import { randomUUID } from 'crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../config/constants.js';
import { asyncHandler } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { env } from '../../config/env.js';
import {
  isZenAiEnabled,
  parseZenChatRequest,
  streamZenReply,
  zenModel,
  zenProvider,
} from './zen.service.js';
import { prepareZenAnswer } from './zen.answer.js';
import { resolveQuestion } from './skills/index.js';
import { createMasker, createStreamUnmasker, loadNameIndex } from './zen.mask.js';
import { findGuides } from './zen.knowledge.js';
import { buildGuestSystemPrompt, guestGuideAnswer, verifyGuestPass } from './zen.guest.js';
import { staffCampBrief } from './zen.brief.js';

/** The AI is busy, slow or unreachable (not a cancel, a bad question or a blocked prompt). */
const AI_OUTAGE = new Set(['AI_RATE_LIMITED', 'AI_PROVIDER_ERROR', 'AI_TIMEOUT', 'AI_REQUEST_FAILED', 'AI_EMPTY_RESPONSE']);

/**
 * When the AI cannot answer a how-to question, the best matching guide still can.
 * Only for questions without live figures, so a guide is never passed off as a data answer.
 */
export function guideFallback(question, module) {
  const [guide] = findGuides(question, { module, limit: 1 });
  if (!guide) return null;
  return `Zen’s AI is busy right now, so here is the guide for this.\n\n${guide.title} (${guide.module})\n${guide.text}`;
}

const router = Router();

const zenChatLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: env.isProd ? 12 : 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `zen:${req.user?._id || req.ip || 'anon'}`,
  message: {
    error: {
      code: 'AI_RATE_LIMITED',
      message: 'You are sending messages too quickly. Wait a minute and try again.',
    },
  },
});

/** Lets the client decide between live AI and preview guidance, and whether to offer dictation. */
router.get('/status', authenticate, (_req, res) => {
  const enabled = isZenAiEnabled();
  res.json({
    data: {
      enabled,
      mode: enabled ? 'live' : 'preview',
      voiceInput: env.zenVoiceInputEnabled !== false,
    },
  });
});

const zenBriefLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `zen-brief:${req.user?._id || req.ip || 'anon'}`,
  message: { error: { code: 'RATE_LIMIT', message: 'Please wait a minute and try again.' } },
});

/** GET /api/v1/zen/brief: today's camps at a glance, for the screen Zen opens with. Null without camp access. */
router.get(
  '/brief',
  authenticate,
  requirePermission(...Object.values(PERMISSIONS)),
  zenBriefLimiter,
  asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: await staffCampBrief({ user: req.user }) });
  }),
);

/**
 * POST /api/v1/zen/chat
 * Body: { messages: [{role, content}], context: {module, pageId} }
 * Response: application/x-ndjson lines:
 *   {"type":"delta","text":"…"} … then {"type":"done","id","text","createdAt"[,"card","cards","source"]}
 *   or {"type":"error","code","message"} if the provider fails mid-stream.
 * Errors before streaming starts use the normal JSON error format.
 *
 * Read-only skills run first, as the signed-in user with their own permissions:
 *   server_only skills (e.g. SPOC phone numbers) answer here and never reach the AI;
 *   ai_context skills (e.g. pipeline counts) add a short summary to the AI request;
 *   harder questions are planned by the AI first (see zen.answer.js).
 * Names are replaced by stand-ins before anything reaches the AI, and put back here.
 */
// Same gate as internal chat: any valid module permission. Each live-data skill still checks the
// permission of the screen it reads from.
const requireAnyModulePermission = requirePermission(...Object.values(PERMISSIONS));

router.post(
  '/chat',
  authenticate,
  requireAnyModulePermission,
  zenChatLimiter,
  asyncHandler(async (req, res) => {
    const { messages, context } = parseZenChatRequest(req.body);
    const startedAt = Date.now();
    const replyId = `zen-${randomUUID()}`;
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    let answer;
    try {
      answer = await prepareZenAnswer({
        messages,
        user: req.user,
        permissions: req.permissions,
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) return; // the user pressed Stop; nobody is listening
      throw err;
    }
    const skillMeta = answer.meta || {};

    if (answer.kind === 'data') {
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(`${JSON.stringify({
        type: 'done',
        id: replyId,
        text: answer.text,
        card: answer.card,
        source: 'data',
        createdAt: new Date().toISOString(),
      })}\n`);
      // Metadata only: no question text, names or contact details in the activity log.
      void writeAudit({
        actorId: req.user?._id || null,
        actorEmail: req.user?.email || null,
        action: 'ZEN.LOOKUP',
        entityType: 'zen_chat',
        entityId: replyId,
        ip: req.ip,
        userAgent: req.headers['user-agent'] || null,
        requestId: req.requestId || null,
        result: answer.ok ? 'SUCCESS' : 'FAILURE',
        severity: 'informational',
        activityType: 'system',
        source: 'UI',
        message: JSON.stringify({ module: context.module, ...skillMeta, ms: Date.now() - startedAt }),
      });
      return;
    }

    if (answer.kind === 'off') {
      res.status(503).json({
        error: { code: 'AI_NOT_CONFIGURED', message: 'Zen AI is not configured on this server' },
      });
      return;
    }

    let headersSent = false;
    const writeLine = (obj) => {
      if (!headersSent) {
        res.status(200);
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        // no-transform keeps the compression middleware from buffering the stream
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        headersSent = true;
      }
      res.write(`${JSON.stringify(obj)}\n`);
      res.flush?.();
    };

    let result = 'SUCCESS';
    let errorCode = null;
    let usage = null;
    try {
      const names = createStreamUnmasker(answer.masker, (text) => writeLine({ type: 'delta', text }));
      const reply = await streamZenReply({
        messages: answer.messages,
        context,
        liveData: answer.liveData,
        signal: controller.signal,
        onDelta: names.push,
      });
      names.flush();
      usage = reply.usage;
      writeLine({
        type: 'done',
        id: replyId,
        text: answer.masker.unmask(reply.text),
        ...(answer.cards.length ? { card: answer.cards[0], cards: answer.cards } : {}),
        createdAt: new Date().toISOString(),
      });
      res.end();
    } catch (err) {
      result = err?.cancelled ? 'CANCELLED' : 'FAILURE';
      errorCode = err?.code || 'INTERNAL_ERROR';
      // The figures are already known; only the wording is missing
      const plain = !headersSent && AI_OUTAGE.has(errorCode) ? answer.plain : null;
      const guide = !headersSent && !answer.liveData && AI_OUTAGE.has(errorCode)
        ? guideFallback(messages[messages.length - 1].content, context.module)
        : null;
      if (plain) {
        result = 'SUCCESS';
        writeLine({ type: 'done', id: replyId, text: plain.text, card: plain.card, source: 'data', createdAt: new Date().toISOString() });
        res.end();
      } else if (guide) {
        result = 'SUCCESS';
        writeLine({ type: 'done', id: replyId, text: guide, source: 'guide', createdAt: new Date().toISOString() });
        res.end();
      } else if (err?.cancelled) {
        if (!res.writableEnded) res.end();
      } else if (headersSent) {
        writeLine({
          type: 'error',
          code: errorCode,
          message: err?.status && err.status < 500 ? err.message : 'Zen could not finish this answer. Please try again.',
        });
        res.end();
      } else {
        throw err;
      }
    } finally {
      // Metadata only: never store prompt or answer text in the activity log.
      void writeAudit({
        actorId: req.user?._id || null,
        actorEmail: req.user?.email || null,
        action: 'ZEN.CHAT',
        entityType: 'zen_chat',
        entityId: replyId,
        ip: req.ip,
        userAgent: req.headers['user-agent'] || null,
        requestId: req.requestId || null,
        result,
        severity: 'informational',
        activityType: 'system',
        source: 'UI',
        message: JSON.stringify({
          module: context.module,
          turns: messages.length,
          promptChars: messages[messages.length - 1].content.length,
          provider: zenProvider(),
          model: zenModel(),
          ...skillMeta,
          ms: Date.now() - startedAt,
          tokens: usage?.total_tokens ?? null,
          error: errorCode,
        }),
      });
    }
  }),
);

/* ------------------------------------------------------------------ */
/* Help-only Zen on outside pages: Camp Request Form, Activity Form,   */
/* Client One. No staff sign-in; the page's own link or PIN session.   */
/* ------------------------------------------------------------------ */

/** Loaded only when a guest asks, so staff Zen stays light. What a resolver returns is that page's session. */
export const guestResolvers = {
  'request-form': async (token) => {
    const { resolveProgramByRequestToken } = await import('../campOps/campRequestForm.service.js');
    await resolveProgramByRequestToken(token);
  },
  'activity-form': async (token) => {
    const { resolveExecutionInvite } = await import('../campOps/campExecute.service.js');
    await resolveExecutionInvite(token);
  },
  'client-one': async (token) => {
    const { verifyClientOneSessionToken, resolveClientOneSessionAccess } = await import('../clientOne/clientOne.service.js');
    const access = await resolveClientOneSessionAccess(verifyClientOneSessionToken(token));
    if (!access || access.isActive === false || access.revokedAt) throw new Error('inactive');
    const member = access.sessionMember || null;
    // Same rule as Client One itself: no camp data until a first password is changed. Help still works.
    return member?.mustChangePassword && !access.isPreview ? null : { access, member };
  },
};

const isClientOnePass = (req) => String(req.get('x-zen-pass') || '').startsWith('client-one ');

const zenGuestLimiter = rateLimit({
  windowMs: 60 * 1000,
  // A client's office shares one address and asks about camps, which costs no AI
  max: (req) => (env.isProd ? (isClientOnePass(req) ? 30 : 8) : 60),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `zen-guest:${isClientOnePass(req) ? 'client-one:' : ''}${req.ip || 'anon'}`,
  message: {
    error: { code: 'AI_RATE_LIMITED', message: 'You are sending messages too quickly. Wait a minute and try again.' },
  },
});

/** GET /api/v1/zen/guest/status: live AI or guides only. Dictation stays off for guests. */
router.get('/guest/status', zenGuestLimiter, (_req, res) => {
  const enabled = isZenAiEnabled();
  res.json({ data: { enabled, mode: enabled ? 'live' : 'preview', voiceInput: false } });
});

/** GET /api/v1/zen/guest/brief: a client's own camps at a glance. Null on the other outside pages. */
router.get(
  '/guest/brief',
  zenBriefLimiter,
  asyncHandler(async (req, res) => {
    const { page, session } = await verifyGuestPass(req.get('x-zen-pass'), guestResolvers);
    res.setHeader('Cache-Control', 'no-store');
    if (page !== 'client-one' || !session?.access) return res.json({ data: null });
    const { clientCampBrief } = await import('./zen.client.js');
    return res.json({ data: await clientCampBrief({ session }) });
  }),
);

/**
 * POST /api/v1/zen/guest/chat
 * Header X-Zen-Pass: "request-form <link token>" | "activity-form <link token>" | "client-one <session token>"
 * Body and response as /chat. On Client One, questions about camps are answered from the client's own
 * camps (zen.client.js), without AI. Everything else comes only from the page's guides.
 */
router.post(
  '/guest/chat',
  zenGuestLimiter,
  asyncHandler(async (req, res) => {
    const { page, session } = await verifyGuestPass(req.get('x-zen-pass'), guestResolvers);
    const { messages: sent } = parseZenChatRequest(req.body);
    const question = sent[sent.length - 1].content;
    const context = { module: page, pageId: page };
    const replyId = `zen-${randomUUID()}`;
    const startedAt = Date.now();
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    let headersSent = false;
    const writeLine = (obj) => {
      if (!headersSent) {
        res.status(200);
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        headersSent = true;
      }
      res.write(`${JSON.stringify(obj)}\n`);
      res.flush?.();
    };
    const finishWithGuide = (busy) => {
      writeLine({ type: 'done', id: replyId, text: guestGuideAnswer(question, page, { busy }), source: 'guide', createdAt: new Date().toISOString() });
      res.end();
    };

    let result = 'SUCCESS';
    let source = 'ai';
    let data = null;
    // What the AI may see. Client One answers hold camp details, so there only the question goes, names hidden.
    let messages = sent;
    let masker = null;
    if (page === 'client-one' && session?.access) {
      try {
        const { answerClientQuestion } = await import('./zen.client.js');
        data = await answerClientQuestion({ question: resolveQuestion(sent), session });
      } catch (err) {
        console.warn(`[zen] client answer failed: ${err?.message || err}`);
        data = { text: 'I couldn’t look that up right now. Please try again in a moment, or open Camps.', card: null, failed: true };
      }
      masker = data || !isZenAiEnabled() ? null : await loadNameIndex().then(createMasker).catch(() => null);
      messages = masker ? [{ role: 'user', content: masker.mask(question) }] : null;
    }
    if (data) {
      source = 'data';
      if (data.failed) result = 'FAILURE';
      writeLine({ type: 'done', id: replyId, text: data.text, card: data.card || null, source: 'data', createdAt: new Date().toISOString() });
      res.end();
    } else if (!isZenAiEnabled() || !messages) {
      source = 'guide';
      finishWithGuide(false);
    } else {
      try {
        const names = masker ? createStreamUnmasker(masker, (text) => writeLine({ type: 'delta', text })) : null;
        const reply = await streamZenReply({
          messages,
          context,
          systemPrompt: (q) => buildGuestSystemPrompt(page, q),
          signal: controller.signal,
          onDelta: names ? names.push : (text) => writeLine({ type: 'delta', text }),
        });
        names?.flush();
        writeLine({ type: 'done', id: replyId, text: masker ? masker.unmask(reply.text) : reply.text, createdAt: new Date().toISOString() });
        res.end();
      } catch (err) {
        if (err?.cancelled) {
          result = 'CANCELLED';
          if (!res.writableEnded) res.end();
        } else if (!headersSent) {
          source = 'guide';
          finishWithGuide(AI_OUTAGE.has(err?.code));
        } else {
          result = 'FAILURE';
          writeLine({ type: 'error', code: err?.code || 'INTERNAL_ERROR', message: 'Zen could not finish this answer. Please try again.' });
          res.end();
        }
      }
    }
    // Metadata only: which page, how long, AI or guide. Never the question or the link.
    void writeAudit({
      actorId: null,
      actorEmail: null,
      action: 'ZEN.GUEST',
      entityType: 'zen_chat',
      entityId: replyId,
      ip: req.ip,
      userAgent: req.headers['user-agent'] || null,
      requestId: req.requestId || null,
      result,
      severity: 'informational',
      activityType: 'system',
      source: 'UI',
      message: JSON.stringify({ page, source, ms: Date.now() - startedAt }),
    });
  }),
);

export default router;
