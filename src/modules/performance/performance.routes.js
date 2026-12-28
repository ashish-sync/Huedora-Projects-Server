import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/helpers.js';
import { isCampSuperAdmin, requireCampAuth } from '../campOps/campOps.auth.js';
import { buildHcwScorecards } from './performance.service.js';

/**
 * Scores cover every client's camps, so only Super Admins, who see them all, get them.
 * A score from part of a worker's camps would mislead.
 */
export const canSeeHcwScores = (user) => isCampSuperAdmin(user);

const router = Router();
router.use(authenticate);

router.get(
  '/hcw',
  requireCampAuth(canSeeHcwScores, 'Only a Super Admin can see healthcare worker scores'),
  asyncHandler(async (req, res) => {
    const data = await buildHcwScorecards(req.query.month);
    res.set('Cache-Control', 'private, no-store');
    res.json({ data });
  }),
);

export default router;
