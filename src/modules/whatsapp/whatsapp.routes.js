/**
 * WhatsApp Centre REST API (authenticated). Mounted at /api/v1/whatsapp.
 * Permission model: ADR-008. Which conversations: conversationAccess.js, on every route that shows or changes one. Every mutation is gated by requirePermission and audited.
 */
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { PERMISSIONS } from '../../config/constants.js';
import { authenticate, hasPermission, requirePermission } from '../../middleware/auth.js';
import { AppError, asyncHandler } from '../../utils/helpers.js';
import { PolicyViolation } from './engine/policy.js';
import { previewRecipient, sendMessage } from './engine/messagingEngine.js';
import { getMessage, presentMessage } from './messages.service.js';
import { presentWaContact } from './contacts.service.js';
import { updateSettings } from './whatsapp.model.js';
import { listTemplates, presentTemplate, syncTemplates } from './templates.service.js';
import { resumeDispatcher } from './engine/dispatcher.js';
import { waAudit } from './whatsapp.audit.js';
import { assertMayMessage, loadAccess, ownContact, ownConversation, ownMessage } from './conversationAccess.js';
import {
  getContactConsents,
  changeConversationGroup,
  getConversationDetail,
  getMessageMedia,
  getOverview,
  listConversations,
  listMessages,
  markConversationAnswered,
  markConversationRead,
  retryMessage,
  revealConversationPhone,
  searchRecipients,
  setContactOptOut,
} from './whatsapp.service.js';

const router = Router();
const P = PERMISSIONS;

const canRead = requirePermission(P.WHATSAPP_READ, P.WHATSAPP_SEND, P.WHATSAPP_MANAGE);
const canSend = requirePermission(P.WHATSAPP_SEND);
const canManage = requirePermission(P.WHATSAPP_MANAGE);
const canSeePii = requirePermission(P.WHATSAPP_PII);

/** Per-user send throttle — a UI safety net; bulk volume goes through campaigns (Phase 2). */
const sendLimiter = rateLimit({
  windowMs: 60_000,
  limit: Number(process.env.WHATSAPP_SEND_RATE_PER_MIN || 30),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `wa-send:${req.user?._id || req.ip}`,
  handler: (_req, _res, next) => next(new AppError('Too many messages in a minute. Wait and try again.', 429, 'RATE_LIMIT')),
});

router.use(authenticate);

function viewer(req) {
  return { revealPii: Boolean(hasPermission(req, P.WHATSAPP_PII)), access: req.waAccess };
}

function actorOf(req) {
  return {
    type: 'user',
    id: String(req.user._id),
    email: req.user.email || '',
    name: req.user.fullName || req.user.email || '',
    permissions: req.permissions,
  };
}

function requestMeta(req) {
  return { ip: req.ip, userAgent: req.get('user-agent') || '', requestId: req.requestId };
}

/** Map engine errors onto the app's AppError shape. */
function wrap(fn) {
  return asyncHandler(async (req, res, next) => {
    try {
      await fn(req, res, next);
    } catch (err) {
      if (err instanceof PolicyViolation) {
        throw new AppError(err.message, err.status, err.code, err.field ? { field: err.field } : undefined);
      }
      if (err?.code === 'VALIDATION_ERROR' && err.field) {
        throw new AppError(err.message, 400, 'VALIDATION_ERROR', { field: err.field });
      }
      throw err;
    }
  });
}

router.get('/overview', canRead, loadAccess, wrap(async (req, res) => {
  res.json({ data: await getOverview({ waContactIds: req.waAccess.ids }) });
}));

router.patch('/settings', canManage, wrap(async (req, res) => {
  const before = (await getOverview()).settings;
  const patch = {};
  for (const key of ['enabled', 'patientFormsAllowed', 'defaultCountryCode', 'retentionDays', 'optOutKeywords', 'optInKeywords']) {
    if (req.body?.[key] !== undefined) patch[key] = req.body[key];
  }
  const saved = await updateSettings(patch, String(req.user._id));
  if (patch.enabled === true) resumeDispatcher();
  await waAudit({
    action: 'WHATSAPP.SETTINGS.UPDATE',
    actor: actorOf(req),
    entityType: 'whatsapp_settings',
    entityId: 'default',
    before,
    after: {
      enabled: saved.enabled,
      patientFormsAllowed: saved.patientFormsAllowed,
      defaultCountryCode: saved.defaultCountryCode,
      retentionDays: saved.retentionDays,
      optOutKeywords: saved.optOutKeywords,
      optInKeywords: saved.optInKeywords,
    },
    requestMeta: requestMeta(req),
  });
  res.json({ data: (await getOverview()).settings });
}));

router.post('/dispatcher/resume', canManage, wrap(async (req, res) => {
  resumeDispatcher();
  await waAudit({ action: 'WHATSAPP.DISPATCH.RESUME', actor: actorOf(req), entityType: 'whatsapp_settings', entityId: 'default', requestMeta: requestMeta(req) });
  res.json({ data: { ok: true } });
}));

router.get('/templates', canRead, wrap(async (req, res) => {
  const rows = await listTemplates({ status: req.query.status || '' });
  // A link button opens one person's own page, so only Tylo One itself can fill it in.
  res.json({ data: rows.map(presentTemplate).map((t) => ({ ...t, usable: t.usable && !t.analysis?.linkButton })) });
}));

router.post('/templates/sync', canManage, wrap(async (req, res) => {
  const result = await syncTemplates();
  await waAudit({
    action: 'WHATSAPP.TEMPLATE.SYNC',
    actor: actorOf(req),
    entityType: 'whatsapp_template',
    message: `Synced ${result.upserted} template(s); ${result.missing} missing at Meta`,
    requestMeta: requestMeta(req),
  });
  res.json({ data: result });
}));

router.get('/recipients/search', canSend, wrap(async (req, res) => {
  res.json({ data: await searchRecipients(req.query.q, { limit: Number(req.query.limit) || 20 }) });
}));

router.post('/recipients/preview', canSend, loadAccess, wrap(async (req, res) => {
  const result = await previewRecipient({ to: req.body?.to, actor: actorOf(req), purpose: req.body?.purpose });
  assertMayMessage(req.waAccess, result.recipient.waContact._id);
  const v = viewer(req);
  res.json({
    data: {
      contact: presentWaContact(result.recipient.waContact, v),
      recipientSource: result.recipient.recipientSource,
      displayName: result.recipient.displayName || '',
      conversationId: result.conversation._id,
      windowOpen: result.windowOpen,
      serviceWindowExpiresAt: result.serviceWindowExpiresAt,
      canSendText: result.canSendText,
      textBlockedCode: result.textBlockedCode,
      textBlockedReason: result.textBlockedReason,
      canSendTemplate: result.canSendTemplate,
      templateBlockedCode: result.templateBlockedCode,
      templateBlockedReason: result.templateBlockedReason,
      needsAttestation: result.needsAttestation,
    },
  });
}));

router.post('/messages', canSend, sendLimiter, loadAccess, wrap(async (req, res) => {
  const body = req.body || {};
  if (req.waAccess.ids) {
    const { recipient } = await previewRecipient({ to: body.to, actor: actorOf(req) });
    assertMayMessage(req.waAccess, recipient.waContact._id);
  }
  const result = await sendMessage({
    to: body.to,
    type: body.type,
    text: body.text,
    template: body.template,
    purpose: body.purpose,
    attestation: body.attestation,
    contextWamid: body.contextWamid,
    idempotencyKey: req.get('Idempotency-Key') || body.idempotencyKey,
    sourceModule: 'whatsapp',
    sourceRef: body.sourceRef || null,
    actor: actorOf(req),
    requestMeta: requestMeta(req),
  });
  const data = presentMessage(result.message, viewer(req));
  if (result.blocked) {
    return res.status(422).json({
      error: { code: result.message.blockedCode, message: result.message.blockedReason, details: { messageId: data.id } },
      data,
    });
  }
  return res.status(result.created ? 201 : 200).json({ data, meta: { replayed: !result.created } });
}));

router.get('/messages/:id', canRead, ownMessage, wrap(async (req, res) => {
  const msg = await getMessage(req.params.id);
  if (!msg) throw new AppError('Message not found', 404, 'NOT_FOUND');
  res.json({ data: presentMessage(msg, viewer(req)) });
}));

router.get('/messages/:id/media', canRead, ownMessage, wrap(async (req, res) => {
  const { data, mimeType, viewable } = await getMessageMedia(req.params.id, actorOf(req), { requestMeta: requestMeta(req) });
  res.set({
    'Content-Type': mimeType,
    'Content-Disposition': viewable ? 'inline' : 'attachment',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.send(data);
}));

router.post('/messages/:id/retry', canManage, ownMessage, wrap(async (req, res) => {
  const msg = await retryMessage(req.params.id, actorOf(req), { reason: req.body?.reason, requestMeta: requestMeta(req) });
  res.json({ data: presentMessage(msg, viewer(req)) });
}));

router.get('/conversations', canRead, loadAccess, wrap(async (req, res) => {
  const result = await listConversations(
    {
      q: req.query.q,
      unreadOnly: req.query.unread === 'true',
      waitingOnly: req.query.waiting === 'true',
      group: String(req.query.group || ''),
      page: req.query.page,
      limit: req.query.limit,
      updatedSince: req.query.updatedSince || null,
    },
    viewer(req),
  );
  res.json({
    data: result.data,
    meta: { page: result.page, limit: result.limit, total: result.total, serverTime: result.serverTime },
  });
}));

router.get('/conversations/:id', canRead, ownConversation, wrap(async (req, res) => {
  res.json({ data: await getConversationDetail(req.params.id, viewer(req)) });
}));

router.get('/conversations/:id/messages', canRead, ownConversation, wrap(async (req, res) => {
  const result = await listMessages(req.params.id, { before: req.query.before || null, limit: req.query.limit }, viewer(req));
  res.json({ data: result.data, meta: { hasMore: result.hasMore } });
}));

router.post('/conversations/:id/read', canRead, ownConversation, wrap(async (req, res) => {
  res.json({ data: await markConversationRead(req.params.id, actorOf(req)) });
}));

router.post('/conversations/:id/answered', canSend, ownConversation, wrap(async (req, res) => {
  res.json({ data: await markConversationAnswered(req.params.id, actorOf(req), { requestMeta: requestMeta(req) }) });
}));

router.post('/conversations/:id/group', canSend, ownConversation, wrap(async (req, res) => {
  res.json({ data: await changeConversationGroup(req.params.id, String(req.body?.group || ''), actorOf(req), viewer(req), { requestMeta: requestMeta(req) }) });
}));

router.post('/conversations/:id/reveal-phone', canSeePii, ownConversation, wrap(async (req, res) => {
  res.json({
    data: await revealConversationPhone(req.params.id, actorOf(req), { reason: req.body?.reason, requestMeta: requestMeta(req) }),
  });
}));

router.get('/contacts/:id/consents', canRead, ownContact, wrap(async (req, res) => {
  res.json({ data: await getContactConsents(req.params.id, viewer(req)) });
}));

router.post('/contacts/:id/opt-out', canManage, ownContact, wrap(async (req, res) => {
  const saved = await setContactOptOut(req.params.id, actorOf(req), { optedOut: true, reason: req.body?.reason, requestMeta: requestMeta(req) });
  res.json({ data: presentWaContact(saved, viewer(req)) });
}));

router.post('/contacts/:id/opt-in', canManage, ownContact, wrap(async (req, res) => {
  const saved = await setContactOptOut(req.params.id, actorOf(req), { optedOut: false, reason: req.body?.reason, requestMeta: requestMeta(req) });
  res.json({ data: presentWaContact(saved, viewer(req)) });
}));

export default router;
