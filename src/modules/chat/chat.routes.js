import { Router } from 'express';
import fs from 'fs';
import multer from 'multer';
import { withImageSizeLimit } from '../../storage/media/enforceImageMaxBytes.js';
import { randomUUID } from 'crypto';
import path from 'path';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../config/constants.js';
import { asyncHandler, paginated, AppError } from '../../utils/helpers.js';
import { uploadDir } from '../../config/paths.js';
import {
  applyProcessResultToMulterInfo,
  processUploadedMedia,
} from '../../storage/media/processUpload.js';
import { toSignedUploadUrl } from '../files/file.routes.js';
import {
  authorizeChatSocketAccess,
  assertConversationAccess,
  editMessage,
  findOrCreateDm,
  getTyping,
  listConversationsForUser,
  listDirectory,
  listMessages,
  markConversationRead,
  pinMessage,
  sendMessage,
  setTyping,
  softDeleteMessage,
  toggleReaction,
  unreadTotalForUser,
} from './chat.service.js';

const router = Router();
router.use(authenticate);
// Gate Chat behind RBAC while allowing any active Tylo One permission holder (not just dashboards/notifications).
router.use(requirePermission(...Object.values(PERMISSIONS)));

/**
 * Chat is HTTP-polled today. Any future WebSocket subscribe/join must call
 * authorizeChatSocketAccess(userId, conversationId) with the same membership gate.
 */
router.authorizeChatSocketAccess = authorizeChatSocketAccess;

const chatUploadRoot = uploadDir('chat');
fs.mkdirSync(chatUploadRoot, { recursive: true });

const chatUpload = multer({
  storage: withImageSizeLimit(multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, chatUploadRoot),
    filename: (_req, file, cb) => {
      const ext = path.extname(String(file.originalname || '')).slice(0, 20);
      cb(null, `${Date.now()}-${randomUUID()}${ext}`);
    },
  })),
  limits: { fileSize: 15 * 1024 * 1024, files: 5 },
});

function isAdmin(req) {
  return Boolean(req.permissions?.has?.(PERMISSIONS.ALL) || req.permissions?.has?.('*'));
}

/** Active colleagues available to message (any authenticated employee). */
router.get(
  '/directory',
  asyncHandler(async (req, res) => {
    const data = await listDirectory(req.user._id, { q: req.query.q });
    res.json({ data });
  }),
);

router.get(
  '/unread-count',
  asyncHandler(async (req, res) => {
    const count = await unreadTotalForUser(req.user._id);
    res.json({ data: { count } });
  }),
);

router.get(
  '/conversations',
  asyncHandler(async (req, res) => {
    const data = await listConversationsForUser(req.user._id);
    res.json({ data });
  }),
);

router.post(
  '/conversations',
  asyncHandler(async (req, res) => {
    const peerUserId = req.body?.peerUserId || req.body?.userId;
    const data = await findOrCreateDm(req.user._id, peerUserId);
    res.status(201).json({ data });
  }),
);

router.get(
  '/conversations/:id/messages',
  asyncHandler(async (req, res) => {
    const result = await listMessages(req.params.id, req.user._id, {
      page: req.query.page,
      limit: req.query.limit,
    });
    const envelope = paginated(result.data, result.total, result.page, result.limit);
    envelope.meta = {
      ...envelope.meta,
      pinnedMessageId: result.pinnedMessageId,
      typingUserIds: result.typingUserIds,
    };
    envelope.pinnedMessage = result.pinnedMessage;
    envelope.typingUserIds = result.typingUserIds;
    res.json(envelope);
  }),
);

router.post(
  '/conversations/:id/messages',
  asyncHandler(async (req, res) => {
    const data = await sendMessage(req.params.id, req.user._id, {
      body: req.body?.body ?? req.body?.text,
      replyToMessageId: req.body?.replyToMessageId || req.body?.replyTo,
      mentionUserIds: req.body?.mentionUserIds,
      attachments: req.body?.attachments,
    });
    res.status(201).json({ data });
  }),
);

router.post(
  '/conversations/:id/attachments',
  (req, res, next) => {
    chatUpload.array('files', 5)(req, res, (err) => {
      if (err) {
        if (err instanceof multer.MulterError) {
          return next(new AppError(err.message || 'Upload failed', 400, 'VALIDATION_ERROR'));
        }
        return next(err);
      }
      return next();
    });
  },
  asyncHandler(async (req, res) => {
    await assertConversationAccess(req.params.id, req.user._id);
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) throw new AppError('No files uploaded', 400, 'VALIDATION_ERROR');
    const data = [];
    for (const file of files) {
      const processed = await processUploadedMedia(file.path, {
        originalName: file.originalname,
        mimetype: file.mimetype,
        // Preserve animated GIFs exactly as uploaded; still mirror/register durably in R2.
        skipOptimize: /image\/gif/i.test(String(file.mimetype || '')),
      });
      applyProcessResultToMulterInfo(file, processed);
      const urlKey = String(
        file.objectKey || path.join('chat', file.filename).replace(/\\/g, '/'),
      ).trim();
      data.push({
        fileId: randomUUID(),
        fileName: String(file.originalname || file.filename),
        mimeType: String(file.mimetype || 'application/octet-stream'),
        size: Number(file.size) || 0,
        urlKey,
        url: toSignedUploadUrl(urlKey),
      });
    }
    res.status(201).json({ data });
  }),
);

router.patch(
  '/conversations/:id/messages/:messageId',
  asyncHandler(async (req, res) => {
    const data = await editMessage(
      req.params.id,
      req.params.messageId,
      req.user._id,
      req.body?.body ?? req.body?.text,
    );
    res.json({ data });
  }),
);

router.delete(
  '/conversations/:id/messages/:messageId',
  asyncHandler(async (req, res) => {
    const data = await softDeleteMessage(
      req.params.id,
      req.params.messageId,
      req.user._id,
      { isAdmin: isAdmin(req), req },
    );
    res.json({ data });
  }),
);

router.post(
  '/conversations/:id/messages/:messageId/reactions',
  asyncHandler(async (req, res) => {
    const data = await toggleReaction(
      req.params.id,
      req.params.messageId,
      req.user._id,
      req.body?.emoji,
      { remove: false },
    );
    res.json({ data });
  }),
);

router.delete(
  '/conversations/:id/messages/:messageId/reactions',
  asyncHandler(async (req, res) => {
    const data = await toggleReaction(
      req.params.id,
      req.params.messageId,
      req.user._id,
      req.body?.emoji || req.query?.emoji,
      { remove: true },
    );
    res.json({ data });
  }),
);

router.post(
  '/conversations/:id/messages/:messageId/pin',
  asyncHandler(async (req, res) => {
    const data = await pinMessage(req.params.id, req.params.messageId, req.user._id, { unpin: false });
    res.json({ data });
  }),
);

router.delete(
  '/conversations/:id/messages/:messageId/pin',
  asyncHandler(async (req, res) => {
    const data = await pinMessage(req.params.id, req.params.messageId, req.user._id, { unpin: true });
    res.json({ data });
  }),
);

router.post(
  '/conversations/:id/typing',
  asyncHandler(async (req, res) => {
    const data = await setTyping(req.params.id, req.user._id);
    res.json({ data });
  }),
);

router.get(
  '/conversations/:id/typing',
  asyncHandler(async (req, res) => {
    const data = await getTyping(req.params.id, req.user._id);
    res.json({ data });
  }),
);

router.post(
  '/conversations/:id/read',
  asyncHandler(async (req, res) => {
    const data = await markConversationRead(req.params.id, req.user._id);
    res.json({ data });
  }),
);

export default router;
