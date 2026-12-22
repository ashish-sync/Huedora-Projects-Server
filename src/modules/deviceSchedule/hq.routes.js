import { Router } from 'express';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { PERMISSIONS } from '../../config/constants.js';
import { writeAudit } from '../../utils/audit.js';
import { HqMaster } from './hq.model.js';
import { isRename, renameMasterWithLinks, renameSummary } from '../masters/masterRename.js';

const router = Router();
router.use(authenticate);

function trimStr(v) {
  return v == null ? '' : String(v).trim();
}

function normalizeCityIds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = trimStr(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

router.get(
  '/',
  requirePermission(PERMISSIONS.DEVICE_SCHEDULE_READ, PERMISSIONS.HQ_MASTER, PERMISSIONS.MASTERS_READ),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = { isDeleted: false };
    if (req.query.isActive === 'true') filter.isActive = true;
    if (req.query.isActive === 'false') filter.isActive = false;
    const q = trimStr(req.query.q);
    if (q) {
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ code: re }, { name: re }];
    }
    const [rows, total] = await Promise.all([
      HqMaster.find(filter).sort('code').skip(skip).limit(limit),
      HqMaster.countDocuments(filter),
    ]);
    res.json(paginated(rows, total, page, limit));
  }),
);

router.post(
  '/',
  requirePermission(PERMISSIONS.HQ_MASTER),
  asyncHandler(async (req, res) => {
    const code = trimStr(req.body?.code).toUpperCase();
    const name = trimStr(req.body?.name);
    if (!code || !name) throw new AppError('code and name are required', 400, 'VALIDATION_ERROR');
    const existing = await HqMaster.findOne({ code, isDeleted: false });
    if (existing) throw new AppError('HQ code already exists', 409, 'DUPLICATE');
    const cityIds = normalizeCityIds(req.body?.cityIds);
    const cityNames = Array.isArray(req.body?.cityNames)
      ? req.body.cityNames.map((n) => trimStr(n)).filter(Boolean)
      : [];
    const row = await HqMaster.create({
      code,
      name,
      cityIds,
      cityNames,
      timezone: 'Asia/Kolkata',
      workingDays: Array.isArray(req.body?.workingDays) ? req.body.workingDays : [1, 2, 3, 4, 5, 6],
      isActive: req.body?.isActive !== false,
      createdBy: req.user?._id,
      updatedBy: req.user?._id,
    });
    await writeAudit({
      actorId: req.user?._id,
      actorEmail: req.user?.email,
      action: 'HQ_MASTER.CREATE',
      entityType: 'HqMaster',
      entityId: row._id,
      after: { code: row.code, name: row.name },
      requestId: req.id,
    });
    res.status(201).json({ data: row });
  }),
);

router.patch(
  '/:id',
  requirePermission(PERMISSIONS.HQ_MASTER),
  asyncHandler(async (req, res) => {
    const row = await HqMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('HQ not found', 404, 'NOT_FOUND');
    const before = { code: row.code, name: row.name, cityIds: row.cityIds, isActive: row.isActive };
    if (req.body?.name !== undefined) row.name = trimStr(req.body.name) || row.name;
    if (req.body?.cityIds !== undefined) row.cityIds = normalizeCityIds(req.body.cityIds);
    if (req.body?.cityNames !== undefined) {
      row.cityNames = Array.isArray(req.body.cityNames)
        ? req.body.cityNames.map((n) => trimStr(n)).filter(Boolean)
        : [];
    }
    if (req.body?.workingDays !== undefined && Array.isArray(req.body.workingDays)) {
      row.workingDays = req.body.workingDays;
    }
    if (req.body?.isActive !== undefined) row.isActive = Boolean(req.body.isActive);
    row.updatedBy = req.user?._id;
    let renameResult = null;
    if (isRename(before.name, row.name)) {
      // HQ name copies on client HQ / City grants follow the correction.
      renameResult = await renameMasterWithLinks({
        kind: 'hq',
        masterId: row._id,
        context: { id: String(row._id), from: String(before.name || '').trim(), to: String(row.name || '').trim() },
        actor: { id: req.user?._id, email: req.user?.email },
        req,
        saveMaster: () => row.save(),
      });
    } else {
      await row.save();
    }
    await writeAudit({
      actorId: req.user?._id,
      actorEmail: req.user?.email,
      action: 'HQ_MASTER.UPDATE',
      entityType: 'HqMaster',
      entityId: row._id,
      before,
      after: { code: row.code, name: row.name, cityIds: row.cityIds, isActive: row.isActive },
      requestId: req.id,
    });
    const linked = renameSummary(renameResult);
    res.json({ data: row, ...(linked?.total || linked?.failed ? { meta: { renamePropagation: linked } } : {}) });
  }),
);

export default router;
