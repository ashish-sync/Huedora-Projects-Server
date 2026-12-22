import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/helpers.js';
import { isCampAdmin, requireCampAuth } from '../campOps/campOps.auth.js';
import { requiresTeamDataScope } from '../users/userTeamScope.js';
import { buildHcwScorecards } from './performance.service.js';

/**
 * Scores cover every client's camps, so Team Leaders, who see only their own programmes, are
 * left out while scores are on trial. A score from part of a worker's camps would mislead.
 */
export const canSeeHcwScores = (user) => isCampAdmin(user) && !requiresTeamDataScope(user);

const router = Router();
router.use(authenticate);

router.get(
  '/hcw',
  requireCampAuth(canSeeHcwScores, 'Only Admin or Super Admin can see healthcare worker scores'),
  asyncHandler(async (req, res) => {
    const data = await buildHcwScorecards(req.query.month);
    res.set('Cache-Control', 'private, no-store');
    res.json({ data });
  }),
);

export default router;
