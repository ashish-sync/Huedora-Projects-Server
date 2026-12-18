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
import { planZenSkills, resolveQuestion, runZenSkill } from './skills/index.js';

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

/**
 * POST /api/v1/zen/chat
 * Body: { messages: [{role, content}], context: {module, pageId} }
 * Response: application/x-ndjson lines:
 *   {"type":"delta","text":"…"} … then {"type":"done","id","text","createdAt"[,"card","source"]}
 *   or {"type":"error","code","message"} if the provider fails mid-stream.
 * Errors before streaming starts use the normal JSON error format.
 *
 * Read-only skills run first, as the signed-in user with their own permissions:
 *   server_only skills (e.g. SPOC phone numbers) answer here and never reach the AI;
 *   ai_context skills (e.g. pipeline counts) add a short summary to the single AI request.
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
    const question = resolveQuestion(messages);
    let plan = planZenSkills(question);
    const runAs = { user: req.user, permissions: req.permissions };
    const skipped = [];
    let planned;
    let runs;
    for (;;) {
      planned = plan.serverOnly ? [plan.serverOnly] : plan.aiContext;
      runs = await Promise.all(planned.map((m) => runZenSkill(m, runAs)));
      if (!plan.serverOnly || !runs[0].noMatch) break;
      // The lookup turned out not to fit (e.g. no such client): plan again without it
      skipped.push(plan.serverOnly.skill.id);
      plan = planZenSkills(question, undefined, skipped);
    }
    const skillRun = runs[0] || null;
    const skillMeta = planned.length
      ? {
          skill: planned.map((m) => m.skill.id).join('+'),
          skillStatus: runs.map((r) => r.status).join('+'),
          results: runs.reduce((n, r) => n + (r.resultCount ?? 0), 0),
        }
      : {};

    if (plan.serverOnly) {
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(`${JSON.stringify({
        type: 'done',
        id: replyId,
        text: skillRun.text,
        card: skillRun.card || null,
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
        result: skillRun.status === 'ok' ? 'SUCCESS' : 'FAILURE',
        severity: 'informational',
        activityType: 'system',
        source: 'UI',
        message: JSON.stringify({ module: context.module, ...skillMeta, ms: Date.now() - startedAt }),
      });
      return;
    }

    if (!isZenAiEnabled()) {
      res.status(503).json({
        error: { code: 'AI_NOT_CONFIGURED', message: 'Zen AI is not configured on this server' },
      });
      return;
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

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
      const reply = await streamZenReply({
        messages,
        context,
        liveData: runs.map((r) => r.context).filter(Boolean).join('\n\n'),
        signal: controller.signal,
        onDelta: (piece) => writeLine({ type: 'delta', text: piece }),
      });
      usage = reply.usage;
      writeLine({
        type: 'done',
        id: replyId,
        text: reply.text,
        createdAt: new Date().toISOString(),
      });
      res.end();
    } catch (err) {
      result = err?.cancelled ? 'CANCELLED' : 'FAILURE';
      errorCode = err?.code || 'INTERNAL_ERROR';
      if (err?.cancelled) {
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

export default router;
