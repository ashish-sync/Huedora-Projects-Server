import { Router } from 'express';
import { asyncHandler } from '../../utils/helpers.js';
import { authenticate, requireAdmin } from '../../middleware/auth.js';
import { SupportRequest } from './support.model.js';

const router = Router();

router.use(authenticate);
router.use(requireAdmin);

/** Admin-only list for operational triage (Email Centre remains the mail pipeline). */
router.get(
  '/requests',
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
