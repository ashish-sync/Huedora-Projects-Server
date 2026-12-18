import { Router } from 'express';
import fs from 'fs';
import multer from 'multer';
import { withImageSizeLimit } from '../../storage/media/enforceImageMaxBytes.js';
import { randomUUID } from 'crypto';
import path from 'path';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../config/constants.js';
import { env } from '../../config/env.js';
import { asyncHandler, paginated, AppError } from '../../utils/helpers.js';
import { uploadDir } from '../../config/paths.js';
import { toSignedUploadUrl } from '../files/file.routes.js';
import { publicUploadPath, multerStoredUploadFileName } from '../../storage/uploadKeys.js';
import { applyProcessResultToMulterInfo, processUploadedMedia } from '../../storage/media/processUpload.js';
import {
  addComment,
  createPost,
  deletePost,
  getPost,
  listComments,
  listFeed,
  toggleLike,
  updatePost,
  votePoll,
} from './buzz.service.js';

const router = Router();
router.use(authenticate);
router.use(requirePermission(PERMISSIONS.DASHBOARDS_READ, PERMISSIONS.NOTIFICATIONS_READ));

const buzzUploadRoot = uploadDir('buzz');
fs.mkdirSync(buzzUploadRoot, { recursive: true });

const IMAGE_MIME = /^image\/(jpeg|jpg|png|gif|webp)$/i;

const buzzUpload = multer({
  storage: withImageSizeLimit(multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, buzzUploadRoot),
    filename: multerStoredUploadFileName,
  })),
  limits: { fileSize: 5 * 1024 * 1024, files: 4 },
  fileFilter: (_req, file, cb) => {
    if (!IMAGE_MIME.test(String(file.mimetype || ''))) {
      return cb(new AppError('Only JPEG, PNG, GIF, or WebP images are allowed', 400, 'BUZZ_BAD_IMAGE'));
    }
    return cb(null, true);
  },
});

router.get(
  '/feed',
  asyncHandler(async (req, res) => {
    const result = await listFeed(req.user._id, {
      page: req.query.page,
      limit: req.query.limit,
    });
    res.json(paginated(result.data, result.total, result.page, result.limit));
  }),
);

/**
 * GIPHY key for signed-in Buzz users. GIPHY requires searches to come straight from the browser
 * (no server proxy), so this key is a browser key by design — never reuse it for anything else.
 */
router.get('/media-config', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ data: { giphyApiKey: env.giphyApiKey || null } });
});

router.post(
  '/attachments',
  (req, res, next) => {
    buzzUpload.array('files', 4)(req, res, (err) => {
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
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) throw new AppError('No images uploaded', 400, 'VALIDATION_ERROR');
    const data = [];
    for (const file of files) {
      const processed = await processUploadedMedia(file.path, {
        originalName: file.originalname,
        mimetype: file.mimetype,
        // Preserve animated GIFs exactly as uploaded; still mirror/register them durably.
        skipOptimize: /image\/gif/i.test(String(file.mimetype || '')),
      });
      applyProcessResultToMulterInfo(file, processed);
      const urlKey = String(file.objectKey || path.join('buzz', file.filename).replace(/\\/g, '/')).trim();
      data.push({
        fileId: randomUUID(),
        fileName: String(file.originalname || file.filename),
        storedName: String(file.filename || ''),
        mimeType: String(file.mimetype || 'image/jpeg'),
        size: Number(file.size) || 0,
        path: publicUploadPath(urlKey),
        urlKey,
        url: toSignedUploadUrl(urlKey),
      });
    }
    res.status(201).json({ data });
  }),
);

router.post(
  '/posts',
  asyncHandler(async (req, res) => {
    const data = await createPost(req.user._id, req.body || {}, {
      permissions: req.permissions,
      systemRole: req.user?.systemRole,
      role: req.user?.role,
    });
    res.status(201).json({ data });
  }),
);

router.get(
  '/posts/:id',
  asyncHandler(async (req, res) => {
    const recordView = String(req.query.view || '') === '1' || String(req.query.view || '') === 'true';
    const data = await getPost(req.params.id, req.user._id, { recordView });
    res.json({ data });
  }),
);

router.patch(
  '/posts/:id',
  asyncHandler(async (req, res) => {
    const data = await updatePost(req.params.id, req.user._id, req.body || {}, {
      systemRole: req.user?.systemRole,
      role: req.user?.role,
      permissions: req.permissions,
    });
    res.json({ data });
  }),
);

router.delete(
  '/posts/:id',
  asyncHandler(async (req, res) => {
    const data = await deletePost(
      req.params.id,
      req.user._id,
      {
        systemRole: req.user?.systemRole,
        role: req.user?.role,
        permissions: req.permissions,
      },
      { req },
    );
    res.json({ data });
  }),
);

router.post(
  '/posts/:id/like',
  asyncHandler(async (req, res) => {
    const data = await toggleLike(req.params.id, req.user._id);
    res.json({ data });
  }),
);

router.post(
  '/posts/:id/vote',
  asyncHandler(async (req, res) => {
    const data = await votePoll(req.params.id, req.user._id, {
      optionId: req.body?.optionId,
      optionIds: req.body?.optionIds,
    });
    res.json({ data });
  }),
);

router.get(
  '/posts/:id/comments',
  asyncHandler(async (req, res) => {
    const data = await listComments(req.params.id, req.user._id);
    res.json({ data });
  }),
);

router.post(
  '/posts/:id/comments',
  asyncHandler(async (req, res) => {
    const result = await addComment(req.params.id, req.user._id, req.body?.body ?? req.body?.text);
    res.status(201).json({ data: result.comment, post: result.post });
  }),
);

export default router;
