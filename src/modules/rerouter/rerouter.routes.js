import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate, requirePermission, requireDeleteAccess } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../config/constants.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { escapeRegex } from '../../utils/escapeRegex.js';
import { assignPreservingExisting } from '../../store/dataIntegrity.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import {
  MAX_CHANGE_HISTORY,
  RerouteRule,
  normalizeReroutePayload,
  pushCapped,
  snapshotRule,
} from './rerouter.model.js';
import { assertNoRedirectLoop, resolveReroute } from './rerouter.resolve.js';

const router = Router();

const publicLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  message: { error: { message: 'Too many redirect lookups. Try again shortly.', code: 'RATE_LIMIT' } },
});

const canRead = requirePermission(
  PERMISSIONS.AGREEMENTS_READ,
  PERMISSIONS.AGREEMENTS_WRITE,
  PERMISSIONS.MASTERS_READ,
  PERMISSIONS.MASTERS_PEOPLE_READ,
  PERMISSIONS.MASTERS_PEOPLE_WRITE,
);
const canWrite = requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE);

function actorMeta(req) {
  return {
    actorId: req.user?._id || null,
    actorEmail: req.user?.email || '',
  };
}

function appendChange(row, { action, req, before = null, after = null, reason = '' }) {
  const { actorId, actorEmail } = actorMeta(req);
  row.changeHistory = pushCapped(
    row.changeHistory,
    {
      at: new Date().toISOString(),
      action,
      actorId,
      actorEmail,
      reason: String(reason || row.reason || ''),
      before,
      after,
    },
    MAX_CHANGE_HISTORY,
  );
}

function requestUrlFromQuery(req) {
  const raw = req.query.url || req.query.path || req.query.from || '';
  return String(raw || '').trim();
}

/** Public resolve — no auth. Used by SPA guard and HTTP redirect helper. */
router.get(
  '/resolve',
  publicLimiter,
  asyncHandler(async (req, res) => {
    const raw = requestUrlFromQuery(req);
    if (!raw) throw new AppError('url or path is required', 400, 'VALIDATION_ERROR');
    const result = await resolveReroute(raw, { recordHit: true, req });
    if (!result.matched) {
      res.json({ data: { matched: false, code: result.code || null, reason: result.reason || null } });
      return;
    }
    res.json({
      data: {
        matched: true,
        ruleId: result.ruleId,
        destinationUrl: result.destinationUrl,
        hops: result.hops,
        reason: result.reason,
        expiresAt: result.expiresAt,
      },
    });
  }),
);

/** Public HTTP 302 for API-origin / tooling use. Preserves query via resolve engine. */
router.get(
  '/go',
  publicLimiter,
  asyncHandler(async (req, res) => {
    const raw = requestUrlFromQuery(req);
    if (!raw) throw new AppError('url or path is required', 400, 'VALIDATION_ERROR');
    const result = await resolveReroute(raw, { recordHit: true, req });
    if (!result.matched) {
      throw new AppError(result.reason || 'No active redirect for this URL', 404, result.code || 'NOT_FOUND');
    }
    res.redirect(302, result.destinationUrl);
  }),
);

router.use(authenticate);

router.get(
  '/',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = { isDeleted: false };
    if (req.query.enabled === 'true') filter.isEnabled = true;
    if (req.query.enabled === 'false') filter.isEnabled = false;
    if (req.query.q) {
      const q = escapeRegex(String(req.query.q));
      filter.$or = [
        { sourceUrl: new RegExp(q, 'i') },
        { sourceKey: new RegExp(q, 'i') },
        { destinationUrl: new RegExp(q, 'i') },
        { reason: new RegExp(q, 'i') },
      ];
    }
    const [data, total] = await Promise.all([
      RerouteRule.find(filter).sort(sort || '-updatedAt').skip(skip).limit(limit),
      RerouteRule.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  }),
);

router.get(
  '/:id',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await RerouteRule.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Redirect rule not found', 404);
    res.json({ data: row });
  }),
);

router.get(
  '/:id/history',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await RerouteRule.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Redirect rule not found', 404);
    res.json({
      data: {
        changeHistory: Array.isArray(row.changeHistory) ? row.changeHistory : [],
        hitHistory: Array.isArray(row.hitHistory) ? row.hitHistory : [],
        hitCount: Number(row.hitCount || 0),
        lastHitAt: row.lastHitAt || null,
      },
    });
  }),
);

router.post(
  '/',
  canWrite,
  asyncHandler(async (req, res) => {
    const fallbackOrigin = primaryClientOrigin() || '';
    const payload = normalizeReroutePayload(req.body, { fallbackOrigin });
    if (!payload.ok) throw new AppError(payload.error, 400, 'VALIDATION_ERROR');
    if (!payload.reason) throw new AppError('Reason for redirection is required', 400, 'VALIDATION_ERROR');

    const duplicate = await RerouteRule.findOne({
      sourceKey: payload.sourceKey,
      isDeleted: false,
    });
    if (duplicate) {
      throw new AppError('A redirect already exists for this source URL', 400, 'DUPLICATE');
    }

    try {
      await assertNoRedirectLoop(payload.sourceKey, payload.destinationUrl);
    } catch (err) {
      throw new AppError(err.message, 400, err.code || 'REDIRECT_LOOP');
    }

    const row = await RerouteRule.create({
      sourceKey: payload.sourceKey,
      sourceUrl: payload.sourceUrl,
      destinationUrl: payload.destinationUrl,
      destinationKey: payload.destinationKey,
      isEnabled: payload.isEnabled,
      expiresAt: payload.expiresAt,
      reason: payload.reason,
      hitCount: 0,
      hitHistory: [],
      changeHistory: [],
      createdBy: req.user._id,
      updatedBy: req.user._id,
    });

    appendChange(row, {
      action: 'CREATE',
      req,
      after: snapshotRule(row),
      reason: payload.reason,
    });
    await row.save();

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'REROUTER.CREATE',
      entityType: 'RerouteRule',
      entityId: row._id,
      after: snapshotRule(row),
      reason: payload.reason,
      requestId: req.requestId,
    });

    res.status(201).json({ data: row });
  }),
);

router.patch(
  '/:id',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await RerouteRule.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Redirect rule not found', 404);

    const fallbackOrigin = primaryClientOrigin() || '';
    const merged = {
      sourceUrl: req.body.sourceUrl ?? row.sourceUrl,
      destinationUrl: req.body.destinationUrl ?? row.destinationUrl,
      expiresAt: req.body.expiresAt !== undefined ? req.body.expiresAt : row.expiresAt,
      reason: req.body.reason !== undefined ? req.body.reason : row.reason,
      isEnabled: req.body.isEnabled !== undefined ? req.body.isEnabled : row.isEnabled,
    };
    const payload = normalizeReroutePayload(merged, { fallbackOrigin });
    if (!payload.ok) throw new AppError(payload.error, 400, 'VALIDATION_ERROR');
    if (!payload.reason) throw new AppError('Reason for redirection is required', 400, 'VALIDATION_ERROR');

    if (payload.sourceKey !== row.sourceKey) {
      const duplicate = await RerouteRule.findOne({
        sourceKey: payload.sourceKey,
        isDeleted: false,
        _id: { $ne: row._id },
      });
      if (duplicate) {
        throw new AppError('A redirect already exists for this source URL', 400, 'DUPLICATE');
      }
    }

    try {
      await assertNoRedirectLoop(payload.sourceKey, payload.destinationUrl, { excludeId: row._id });
    } catch (err) {
      throw new AppError(err.message, 400, err.code || 'REDIRECT_LOOP');
    }

    const before = snapshotRule(row);
    assignPreservingExisting(row, {
      sourceKey: payload.sourceKey,
      sourceUrl: payload.sourceUrl,
      destinationUrl: payload.destinationUrl,
      destinationKey: payload.destinationKey,
      isEnabled: payload.isEnabled,
      expiresAt: payload.expiresAt,
      reason: payload.reason,
      updatedBy: req.user._id,
    });

    appendChange(row, {
      action: 'UPDATE',
      req,
      before,
      after: snapshotRule(row),
      reason: payload.reason,
    });
    await row.save();

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'REROUTER.UPDATE',
      entityType: 'RerouteRule',
      entityId: row._id,
      before,
      after: snapshotRule(row),
      reason: payload.reason,
      requestId: req.requestId,
    });

    res.json({ data: row });
  }),
);

router.post(
  '/:id/enable',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await RerouteRule.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Redirect rule not found', 404);
    const before = snapshotRule(row);
    row.isEnabled = true;
    row.updatedBy = req.user._id;
    appendChange(row, {
      action: 'ENABLE',
      req,
      before,
      after: snapshotRule(row),
      reason: req.body?.reason || row.reason,
    });
    await row.save();
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'REROUTER.ENABLE',
      entityType: 'RerouteRule',
      entityId: row._id,
      before,
      after: snapshotRule(row),
      requestId: req.requestId,
    });
    res.json({ data: row });
  }),
);

router.post(
  '/:id/disable',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await RerouteRule.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Redirect rule not found', 404);
    const before = snapshotRule(row);
    row.isEnabled = false;
    row.updatedBy = req.user._id;
    appendChange(row, {
      action: 'DISABLE',
      req,
      before,
      after: snapshotRule(row),
      reason: req.body?.reason || row.reason,
    });
    await row.save();
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'REROUTER.DISABLE',
      entityType: 'RerouteRule',
      entityId: row._id,
      before,
      after: snapshotRule(row),
      requestId: req.requestId,
    });
    res.json({ data: row });
  }),
);

router.delete(
  '/:id',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await RerouteRule.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Redirect rule not found', 404);
    const before = row.toObject ? row.toObject() : { ...row };
    appendChange(row, {
      action: 'DELETE',
      req,
      before: snapshotRule(row),
      reason: req.body?.reason || row.reason,
    });
    await row.save();

    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'reroute_rules',
      doc: row,
      before,
      module: 'rerouter',
      entityType: 'RerouteRule',
      action: 'REROUTER.DELETE',
    });

    res.json({ data: { ok: true } });
  }),
);

export default router;
