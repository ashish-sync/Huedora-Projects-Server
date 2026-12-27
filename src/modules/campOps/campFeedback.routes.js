/** Public feedback form for the contact person, opened from message 7 (/camp-feedback/:token). No sign-in. */
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { asyncHandler } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { hashExecutionToken } from './campExecute.service.js';
import { lowRatings, openFeedbackForm, submitFeedback } from './campFeedback.js';
import { alertLowRating } from './campFeedbackMessages.js';

const limiter = (max, keyGenerator) => rateLimit({
  windowMs: 15 * 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator,
  message: { error: { message: 'Too many requests. Try again later.', code: 'RATE_LIMIT' } },
});
// People in one office share an internet address, so each link also has its own limit.
const byAddress = limiter(300, (req) => req.ip || 'unknown');
const byLink = limiter(40, (req) => hashExecutionToken(req.params.token) || 'invalid');

const router = Router();

router.get('/:token', byAddress, byLink, asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ data: await openFeedbackForm(req.params.token) });
}));

router.post('/:token', byAddress, byLink, asyncHandler(async (req, res) => {
  const { row, camp, view } = await submitFeedback(req.params.token, req.body);
  // The answer is saved: nothing after this may tell the client that it failed. The sweep repeats a missed alert.
  try {
    await writeAudit({
      action: 'camp_ops.feedback_received', entityType: 'camp_ops_camp', entityId: camp._id, after: { campId: camp.campId },
      actorEmail: 'feedback-link', actorType: 'SYSTEM', requestId: req.correlationId,
    });
    if (lowRatings(row.ratings).length) await alertLowRating(row, camp);
  } catch (err) {
    console.error(`[camp-feedback] after the answer for ${camp.campId || camp._id}:`, err?.code || err?.message);
  }
  res.set('Cache-Control', 'no-store');
  res.json({ data: view });
}));

export default router;
