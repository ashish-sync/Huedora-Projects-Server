import { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../config/constants.js';
import { asyncHandler, paginated } from '../../utils/helpers.js';
import {
  addComment,
  createPost,
  getPost,
  listComments,
  listFeed,
  toggleLike,
  votePoll,
} from './buzz.service.js';

const router = Router();
router.use(authenticate);
router.use(requirePermission(PERMISSIONS.DASHBOARDS_READ, PERMISSIONS.NOTIFICATIONS_READ));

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
