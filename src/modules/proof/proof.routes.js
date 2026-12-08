import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { asyncHandler, AppError } from '../../utils/helpers.js';
import { verifyTrainingCertificate } from './proof.service.js';

const router = Router();

const verifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMIT', message: 'Too many verification attempts. Try again later.' } },
});

router.post(
  '/verify',
  verifyLimiter,
  asyncHandler(async (req, res) => {
    const certificateId = req.body?.certificateId;
    const recipientName = req.body?.recipientName;
    if (!String(certificateId || '').trim() || !String(recipientName || '').trim()) {
      throw new AppError(
        'Certificate ID and Recipient Name are required',
        400,
        'VALIDATION_ERROR',
      );
    }
    const data = await verifyTrainingCertificate({ certificateId, recipientName });
    res.json({ data });
  }),
);

export default router;
