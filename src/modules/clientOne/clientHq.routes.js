import { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, AppError } from '../../utils/helpers.js';
import { PERMISSIONS } from '../../config/constants.js';
import {
  createClientHq,
  listClientHqs,
  updateClientHq,
} from './clientHq.service.js';

const router = Router();
router.use(authenticate);

/**
 * Client Territory master (Client One geo; API path stays /client-hqs).
 * Distinct from Device / HCW Base (Master One / hq-masters).
 */
router.get(
  '/',
  requirePermission(
    PERMISSIONS.CAMPS_READ,
    PERMISSIONS.MASTERS_READ,
    PERMISSIONS.DEVICE_SCHEDULE_READ,
    PERMISSIONS.HQ_MASTER,
  ),
  asyncHandler(async (req, res) => {
    const clientId = String(req.query.clientId || '').trim();
    if (!clientId) throw new AppError('clientId is required', 400, 'VALIDATION_ERROR');
    const data = await listClientHqs(clientId, {
      includeInactive: req.query.includeInactive === 'true',
    });
    res.json({ data });
  }),
);

router.post(
  '/',
  requirePermission(
    PERMISSIONS.CAMPS_REQUEST,
    PERMISSIONS.DEVICE_SCHEDULE_MANAGE,
    PERMISSIONS.HQ_MASTER,
    PERMISSIONS.ASSETS_WRITE,
  ),
  asyncHandler(async (req, res) => {
    const data = await createClientHq({
      clientId: req.body?.clientId,
      code: req.body?.code,
      name: req.body?.name,
      districtIds: req.body?.districtIds,
      districtNames: req.body?.districtNames,
      cityIds: req.body?.cityIds,
      cityNames: req.body?.cityNames,
      isActive: req.body?.isActive,
      actor: req.user,
      requestId: req.id,
    });
    res.status(201).json({ data });
  }),
);

router.patch(
  '/:id',
  requirePermission(
    PERMISSIONS.CAMPS_REQUEST,
    PERMISSIONS.DEVICE_SCHEDULE_MANAGE,
    PERMISSIONS.HQ_MASTER,
    PERMISSIONS.ASSETS_WRITE,
  ),
  asyncHandler(async (req, res) => {
    const data = await updateClientHq(req.params.id, req.body || {}, {
      actor: req.user,
      requestId: req.id,
    });
    res.json({ data });
  }),
);

export default router;
