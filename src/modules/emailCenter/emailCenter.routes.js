import { Router } from 'express';
import { PERMISSIONS } from '../../config/constants.js';
import { authenticate, requireAdmin, requirePermission } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/helpers.js';
import {
  getEmailCenterOverview,
  getEmailCenterSettings,
  listEmailDeliveries,
  listEmailTemplates,
  listEmailTriggers,
  processEmailQueue,
  sendSmtpTest,
  updateEmailCenterSettings,
  updateEmailTemplate,
  updateEmailTrigger,
} from './emailCenter.service.js';

const router = Router();
const canManageEmailCenter = requirePermission(PERMISSIONS.ALL);

router.use(authenticate);
router.use(canManageEmailCenter);

function requestMeta(req) {
  return {
    ip: req.ip || null,
    userAgent: req.headers['user-agent'] || null,
  };
}

router.get(
  '/overview',
  asyncHandler(async (_req, res) => {
    const data = await getEmailCenterOverview();
    res.json({ data });
  })
);

router.get(
  '/settings',
  asyncHandler(async (_req, res) => {
    const data = await getEmailCenterSettings();
    res.json({ data });
  })
);

router.put(
  '/settings',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await updateEmailCenterSettings(req.body || {}, req.user, requestMeta(req));
    res.json({ data });
  })
);

router.post(
  '/test',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await sendSmtpTest({
      to: req.body?.to,
      actor: req.user,
      requestMeta: requestMeta(req),
    });
    res.json({ data });
  })
);

router.post(
  '/process-queue',
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const data = await processEmailQueue({ limit: 50 });
    res.json({ data });
  })
);

router.get(
  '/templates',
  asyncHandler(async (_req, res) => {
    const data = await listEmailTemplates();
    res.json({ data });
  })
);

router.patch(
  '/templates/:code',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await updateEmailTemplate(req.params.code, req.body || {}, req.user, requestMeta(req));
    res.json({ data });
  })
);

router.get(
  '/triggers',
  asyncHandler(async (_req, res) => {
    const data = await listEmailTriggers();
    res.json({ data });
  })
);

router.patch(
  '/triggers/:code',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await updateEmailTrigger(req.params.code, req.body || {}, req.user, requestMeta(req));
    res.json({ data });
  })
);

router.get(
  '/deliveries',
  asyncHandler(async (req, res) => {
    const data = await listEmailDeliveries(req.query || {});
    res.json({ data });
  })
);

export default router;
