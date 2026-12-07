import { Router } from 'express';
import { authenticate, hasPermission, requirePermission } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../config/constants.js';
import { asyncHandler, AppError } from '../../utils/helpers.js';
import { normalizeSystemRoleKey } from '../users/systemRole.js';
import {
  applyQieHrDecision,
  getQieVerification,
  listQieForContact,
  reanalyzeQieVerification,
} from './qie.service.js';
import { deriveQieIndicator } from './qieStatus.js';

const router = Router();
router.use(authenticate);

export function isQieAdminActor(user, permissions) {
  if (permissions?.has?.(PERMISSIONS.ALL) || permissions?.has?.('*')) return true;
  if (Array.isArray(permissions) && permissions.includes('*')) return true;
  const sysRole = normalizeSystemRoleKey(user?.systemRole);
  if (sysRole === 'admin' || sysRole === 'super admin') return true;
  const roles = Array.isArray(user?.roleIds) ? user.roleIds : [];
  return roles.some((r) => String(r?.name || r || '').trim().toLowerCase() === 'admin');
}

function serialize(record) {
  const obj = record?.toObject ? record.toObject() : { ...record };
  obj.indicator = deriveQieIndicator(obj);
  return obj;
}

router.get(
  '/verifications',
  requirePermission(PERMISSIONS.AGREEMENTS_READ),
  asyncHandler(async (req, res) => {
    const contactId = String(req.query.contactId || '').trim();
    if (!contactId) throw new AppError('contactId is required', 400, 'VALIDATION_ERROR');
    const data = await listQieForContact(contactId);
    res.json({ data: data.map(serialize) });
  }),
);

router.get(
  '/verifications/:id',
  requirePermission(PERMISSIONS.AGREEMENTS_READ),
  asyncHandler(async (req, res) => {
    const record = await getQieVerification(req.params.id);
    res.json({ data: serialize(record) });
  }),
);

router.post(
  '/verifications/:id/reanalyze',
  requirePermission(PERMISSIONS.AGREEMENTS_WRITE),
  asyncHandler(async (req, res) => {
    const record = await reanalyzeQieVerification(req.params.id, {
      actorId: req.user._id,
      actorEmail: req.user.email,
    });
    res.json({ data: serialize(record) });
  }),
);

router.post(
  '/verifications/:id/hr-decision',
  (req, _res, next) => {
    if (hasPermission(req, PERMISSIONS.AGREEMENTS_WRITE) || isQieAdminActor(req.user, req.permissions)) {
      return next();
    }
    return next(new AppError('Forbidden', 403, 'FORBIDDEN'));
  },
  asyncHandler(async (req, res) => {
    const record = await applyQieHrDecision(
      req.params.id,
      {
        action: req.body?.action,
        notes: req.body?.notes,
      },
      {
        actorId: req.user._id,
        actorEmail: req.user.email,
        isAdmin: isQieAdminActor(req.user, req.permissions),
      },
    );
    res.json({ data: serialize(record) });
  }),
);

export default router;
