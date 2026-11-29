import fs from 'fs';
import path from 'path';
import { Router } from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { asyncHandler, AppError } from '../../utils/helpers.js';
import { optionalAuthenticate, authenticate, requireAdmin } from '../../middleware/auth.js';
import { uploadsRoot } from '../../config/paths.js';
import { multerStoredUploadFileName, publicUploadPath } from '../../storage/uploadKeys.js';
import {
  SUPPORT_ATTACHMENT_MAX_BYTES,
  SUPPORT_ALLOWED_MIME,
} from './support.constants.js';
import {
  createSupportRequest,
  getSupportRequestByTicketRef,
  listSupportMeta,
} from './support.service.js';
import { SupportRequest } from './support.model.js';

const router = Router();

const supportUploadRoot = path.join(uploadsRoot, 'support');
fs.mkdirSync(supportUploadRoot, { recursive: true });

const submitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMIT', message: 'Too many support requests. Try again later.' } },
});

const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMIT', message: 'Too many lookup attempts. Try again later.' } },
});

const supportUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, supportUploadRoot),
    filename: multerStoredUploadFileName,
  }),
  limits: { fileSize: SUPPORT_ATTACHMENT_MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    if (!SUPPORT_ALLOWED_MIME.has(mime)) {
      return cb(
        new AppError('Attachment must be PDF, JPEG, PNG, WebP, or plain text', 400, 'VALIDATION_ERROR'),
      );
    }
    return cb(null, true);
  },
});

router.get(
  '/meta',
  asyncHandler(async (_req, res) => {
    res.json({ data: listSupportMeta() });
  }),
);

router.get(
  '/tickets/:ticketRef',
  lookupLimiter,
  asyncHandler(async (req, res) => {
    const data = await getSupportRequestByTicketRef(req.params.ticketRef, req.query.email);
    res.json({ data });
  }),
);

router.post(
  '/requests',
  submitLimiter,
  optionalAuthenticate,
  (req, res, next) => {
    supportUpload.single('attachment')(req, res, (err) => {
      if (err) {
        if (err instanceof multer.MulterError) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            return next(
              new AppError(
                `Attachment must be ${Math.round(SUPPORT_ATTACHMENT_MAX_BYTES / (1024 * 1024))} MB or smaller`,
                400,
                'VALIDATION_ERROR',
              ),
            );
          }
          return next(new AppError(err.message || 'Upload failed', 400, 'VALIDATION_ERROR'));
        }
        return next(err);
      }
      return next();
    });
  },
  asyncHandler(async (req, res) => {
    const file = req.file;
    const attachment = file
      ? {
          filename: file.filename,
          originalName: file.originalname,
          mimeType: file.mimetype,
          size: file.size,
          url: publicUploadPath(`support/${file.filename}`),
        }
      : null;

    const data = await createSupportRequest(req.body || {}, {
      user: req.user || null,
      attachment,
      ip: req.ip,
      userAgent: req.get('user-agent') || '',
      requestId: req.id || req.headers['x-request-id'] || null,
    });

    res.status(201).json({ data });
  }),
);

/** Admin-only list for operational triage (Email Centre remains the mail pipeline). */
router.get(
  '/requests',
  authenticate,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const rows = await SupportRequest.find({ isDeleted: false })
      .sort({ createdAt: -1 })
      .limit(limit);
    res.json({
      data: rows.map((row) => ({
        ticketRef: row.ticketRef,
        status: row.status,
        category: row.category,
        module: row.module,
        subject: row.subject,
        requesterEmail: row.requesterEmail,
        accountSpecific: row.accountSpecific,
        createdAt: row.createdAt,
        ackEmailQueued: row.ackEmailQueued,
        staffEmailQueued: row.staffEmailQueued,
      })),
    });
  }),
);

export default router;
