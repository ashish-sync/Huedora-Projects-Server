import { Router } from 'express';
import { PERMISSIONS } from '../../config/constants.js';
import { authenticate, hasPermission, requireAdmin, requirePermission } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/helpers.js';
import { requireDeletionReason } from '../deletion/deletionRemark.js';
import {
  clearEmailDeliveries,
  composeDirectEmail,
  deleteEmailDelivery,
  getEmailCenterOverview,
  getEmailCenterSettings,
  listEmailDeliveries,
  listEmailTemplates,
  listEmailTriggers,
  processEmailQueue,
  restoreEmailTemplate,
  sendSmtpTest,
  updateEmailCenterSettings,
  updateEmailTemplate,
  updateEmailTrigger,
} from './emailCenter.service.js';
import { cancelEmail, correctEmail, describeCorrection, findEmail, requireReason, sendHeldNow } from './emailRecall.js';
import { withSamples } from './emailSamples.js';
import { correctMis, describeMisCorrection, isMisEmail } from '../clientMis/clientMis.correction.js';

const router = Router();
const canManageEmailCenter = requirePermission(PERMISSIONS.ALL);
/** Document One / Contact Directory staff can compose to a contact without full Email Centre admin. */
const canComposeDirect = requirePermission(PERMISSIONS.AGREEMENTS_WRITE);

router.use(authenticate);

router.post(
  '/compose',
  canComposeDirect,
  asyncHandler(async (req, res) => {
    const data = await composeDirectEmail({
      to: req.body?.to,
      subject: req.body?.subject,
      message: req.body?.message,
      recipientName: req.body?.recipientName,
      contactId: req.body?.contactId,
      agreementId: req.body?.agreementId,
      source: req.body?.source,
      processNow: req.body?.processNow !== false,
      actor: req.user,
      requestMeta: requestMeta(req),
    });
    res.json({ data });
  })
);

/** Admins can cancel any email; anyone else only one they sent, straight after sending it. */
router.post(
  '/deliveries/:id/cancel',
  canComposeDirect,
  asyncHandler(async (req, res) => {
    const isAdmin = hasPermission(req, PERMISSIONS.ALL);
    const row = await findEmail(req.params.id, { actor: req.user, ownOnly: !isAdmin });
    const undo = req.body?.undo === true && String(row.createdBy) === String(req.user?._id);
    const data = await cancelEmail(row, {
      reason: undo ? 'Cancelled by the sender' : requireReason(req.body?.reason),
      wholeMis: req.body?.wholeMis === true,
      actor: req.user,
      requestMeta: requestMeta(req),
    });
    res.json({ data });
  })
);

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
    data.templates = data.templates.map(withSamples);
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
    res.json({ data: data.map(withSamples) });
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

router.post(
  '/templates/:code/restore',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await restoreEmailTemplate(req.params.code, req.user, requestMeta(req));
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

router.post(
  '/deliveries/:id/send-now',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await sendHeldNow(await findEmail(req.params.id), {
      wholeMis: req.body?.wholeMis === true,
      actor: req.user,
      requestMeta: requestMeta(req),
    });
    res.json({ data });
  })
);

router.get(
  '/deliveries/:id/correction',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = await findEmail(req.params.id);
    res.json({ data: isMisEmail(row) ? await describeMisCorrection(row) : describeCorrection(row) });
  })
);

router.post(
  '/deliveries/:id/correct',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = await findEmail(req.params.id);
    const data = isMisEmail(row)
      ? await correctMis(req, row)
      : await correctEmail(row, req.body || {}, { actor: req.user, requestMeta: requestMeta(req) });
    res.json({ data });
  })
);

router.post(
  '/deliveries/clear',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await clearEmailDeliveries({
      status: req.body?.status,
      reason: requireDeletionReason(req),
      actor: req.user,
      requestMeta: requestMeta(req),
    });
    res.json({ data });
  })
);

router.delete(
  '/deliveries/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const data = await deleteEmailDelivery(req.params.id, {
      reason: requireDeletionReason(req),
      actor: req.user,
      requestMeta: requestMeta(req),
    });
    res.json({ data });
  })
);

export default router;
