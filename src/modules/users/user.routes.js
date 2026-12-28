import { Router } from 'express';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import multer from 'multer';
import {
  authenticate,
  requirePermission,
  requireAdmin,
  requireSuperAdmin,
  requireSuperAdminOrTeamLeader,
} from '../../middleware/auth.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { PERMISSIONS } from '../../config/constants.js';
import { env } from '../../config/env.js';
import { uploadDir } from '../../config/paths.js';
import { User } from './user.model.js';
import { Role } from './role.model.js';
import { PERMISSION_CATALOG, MODULE_ACCESS_CATALOG, ALL_PERMISSION_KEYS, ACCESS_ACTIONS } from './permission.catalog.js';
import { writeAudit } from '../../utils/audit.js';
import { notifyEmailChanged, notifyPasswordChanged } from '../emailCenter/accountEmails.js';
import { assertEmailMayChange, saveWithNewEmail } from './userEmailChange.js';
import { assertPasswordAllowed, publicUser } from '../auth/auth.service.js';
import { isEnabled as isBreakMonitoringOn } from '../breaks/breaks.access.js';
import { SHIFT_IDS, shiftLabel } from '../breaks/breaks.rules.js';
import { applyUsualShift } from '../breaks/breaks.store.js';
import { sendExcel } from '../../utils/excelExport.js';
import { normalizeEmail, normalizePhone, throwIfIdentityClash, assertValidEmail, assertValidPhone } from '../../utils/identityNormalize.js';
import { escapeRegex } from '../../utils/escapeRegex.js';
import { USER_DESIGNATIONS } from './user.constants.js';
import { resolveRenamedDesignation } from './designationRename.js';
import {
  assertReportingManager,
  buildHierarchyTree,
  moveReportsUp,
} from './user.hierarchy.js';
import {
  assertActorMayManageTeamMember,
  requiresTeamDataScope,
  userListFilterForActor,
} from './userTeamScope.js';
import { findAccessGaps } from './accessGaps.js';
import { DESIGNATION_ACCESS_TEMPLATES } from './designationAccess.js';
import {
  SYSTEM_ROLES,
  assertValidSystemRole,
  resolveSystemRole,
  userIsSuperAdmin,
} from './systemRole.js';
import {
  assertAccessPayload,
  assertActorMayAssignAccess,
  assertActorMaySetRolePermissions,
  normalizeGrantedPermissions,
} from './userAccess.js';
import { createUploadStorage } from '../../storage/createUploadStorage.js';
import { finalizeRequestUploads } from '../../storage/uploadLifecycle.js';

const avatarUploadRoot = uploadDir('avatars');
fs.mkdirSync(avatarUploadRoot, { recursive: true });

const AVATAR_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const avatarMaxBytes = Math.min(Number(env.uploadMaxBytes) || 5_000_000, 2_000_000);

const avatarUpload = multer({
  storage: createUploadStorage({
    destination: (_req, _file, cb) => cb(null, avatarUploadRoot),
  }),
  limits: { fileSize: avatarMaxBytes },
  fileFilter: (_req, file, cb) => {
    if (AVATAR_MIME.has(String(file.mimetype || '').toLowerCase())) {
      cb(null, true);
      return;
    }
    const err = new Error('Avatar must be a JPEG, PNG, WebP, or GIF image');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    cb(err);
  },
});

import { applyPersonalDetails, PERSONAL_DETAIL_KEYS, readPersonalDetails } from '../common/personalDetails.js';

const router = Router();

/** A shift id, or empty for "not set". */
function assertShift(value) {
  const shift = String(value || '');
  if (shift && !SHIFT_IDS.includes(shift)) throw new AppError('Choose a shift from the list', 400, 'VALIDATION_ERROR');
  return shift;
}

async function assertUserIdentityAvailable({ email, phone, excludeId } = {}) {
  if (email) assertValidEmail(email, 'Email');
  if (phone) assertValidPhone(phone, 'Mobile number');
  const emailKey = normalizeEmail(email);
  const phoneKey = normalizePhone(phone);
  if (!emailKey && !phoneKey) return { emailKey, phoneKey };
  const users = await User.find({ isDeleted: false }).limit(20000);
  throwIfIdentityClash(users, {
    email: emailKey,
    phone: phoneKey,
    excludeId,
    emailFields: ['email'],
    phoneFields: ['phone'],
    label: 'User',
  });
  return { emailKey, phoneKey };
}

function normalizeDesignation(value) {
  return resolveRenamedDesignation(String(value || '').trim()).slice(0, 120);
}

function usernameFromEmail(email) {
  const local = String(email || '')
    .split('@')[0]
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
  return local || 'user';
}

async function allocateUniqueUsername(preferred, { excludeId } = {}) {
  const base = String(preferred || '').trim() || 'user';
  let candidate = base.slice(0, 64);
  let n = 0;
  while (n < 500) {
    const clash = await User.findOne({ username: candidate, isDeleted: false });
    if (!clash || (excludeId && String(clash._id) === String(excludeId))) {
      return candidate;
    }
    n += 1;
    candidate = `${base.slice(0, 50)}${n}`;
  }
  throw new AppError('Unable to allocate a unique sign-in name', 409, 'DUPLICATE_USERNAME');
}

function asRoleIdList(roleIds) {
  if (!Array.isArray(roleIds)) return [];
  return [...new Set(roleIds.map((id) => String(id?._id || id)).filter(Boolean))];
}

router.use(authenticate);

router.post(
  '/system/fresh-start',
  requireAdmin,
  asyncHandler(async (req, res) => {
    if (String(req.body?.confirm || '').trim() !== 'FRESH_START_KEEP_USERS') {
      throw new AppError(
        'Confirmation required. Send { "confirm": "FRESH_START_KEEP_USERS" }',
        400,
        'VALIDATION_ERROR',
      );
    }

    const { freshStartKeepUsers } = await import('../../utils/freshStartKeepUsers.js');
    const { ensureSeed } = await import('../../seed.js');
    const result = await freshStartKeepUsers();
    await ensureSeed();

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'SYSTEM.FRESH_START_KEEP_USERS',
      entityType: 'System',
      entityId: null,
      after: {
        clearedCount: result.cleared.length,
        kept: result.kept,
      },
      requestId: req.requestId,
    });

    res.json({
      data: {
        ok: true,
        message: 'Application data cleared. Users, logins, and geo city masters were preserved.',
        clearedCount: result.cleared.length,
        kept: result.kept,
      },
    });
  })
);

router.post(
  '/system/dedupe-asset-serials',
  requirePermission(PERMISSIONS.ALL),
  asyncHandler(async (req, res) => {
    if (String(req.body?.confirm || '').trim() !== 'DEDUPE_ASSET_SERIALS') {
      throw new AppError(
        'Confirmation required. Send { "confirm": "DEDUPE_ASSET_SERIALS", "dryRun": true|false }',
        400,
        'VALIDATION_ERROR',
      );
    }

    const dryRun = req.body?.dryRun === true || String(req.body?.dryRun || '').toLowerCase() === 'true';
    const { dedupeAssetsBySerialNumber } = await import('../../utils/dedupeAssetsBySerial.js');
    const result = await dedupeAssetsBySerialNumber({
      actorId: req.user._id,
      dryRun,
    });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'SYSTEM.DEDUPE_ASSET_SERIALS',
      entityType: 'asset',
      entityId: null,
      after: result,
      requestId: req.requestId,
    });

    res.json({
      data: {
        ok: true,
        message: dryRun
          ? 'Dry-run complete — no assets were deleted.'
          : 'Duplicate Asset One serial numbers were soft-deleted (one row kept per serial).',
        ...result,
      },
    });
  })
);

router.post(
  '/system/set-all-assets-available',
  requirePermission(PERMISSIONS.ALL),
  asyncHandler(async (req, res) => {
    if (String(req.body?.confirm || '').trim() !== 'SET_ALL_ASSETS_AVAILABLE') {
      throw new AppError(
        'Confirmation required. Send { "confirm": "SET_ALL_ASSETS_AVAILABLE", "dryRun": true|false }',
        400,
        'VALIDATION_ERROR',
      );
    }

    const dryRun = req.body?.dryRun === true || String(req.body?.dryRun || '').toLowerCase() === 'true';
    const { setAllAssetsAvailable } = await import('../../utils/setAllAssetsAvailable.js');
    const result = await setAllAssetsAvailable({
      actorId: req.user._id,
      dryRun,
    });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'SYSTEM.SET_ALL_ASSETS_AVAILABLE',
      entityType: 'asset',
      entityId: null,
      after: result,
      requestId: req.requestId,
    });

    res.json({
      data: {
        ok: true,
        message: dryRun
          ? 'Dry-run complete — no asset lifecycle stages were changed.'
          : 'All active Asset One rows were moved to lifecycle stage Available.',
        ...result,
      },
    });
  })
);

router.post(
  '/system/purge-all-camps',
  requirePermission(PERMISSIONS.CAMPS_APPROVE, PERMISSIONS.ALL),
  asyncHandler(async (req, res) => {
    if (String(req.body?.confirm || '').trim() !== 'PURGE_ALL_CAMPS') {
      throw new AppError(
        'Confirmation required. Send { "confirm": "PURGE_ALL_CAMPS" }',
        400,
        'VALIDATION_ERROR',
      );
    }

    const { purgeAllCamps } = await import('../../utils/purgeAllCamps.js');
    const result = await purgeAllCamps({ actorId: req.user._id });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'SYSTEM.PURGE_ALL_CAMPS',
      entityType: 'camp_ops_camp',
      entityId: null,
      after: result,
      requestId: req.requestId,
    });

    res.json({
      data: {
        ok: true,
        message: 'All Camp One camps were soft-deleted across every lifecycle stage.',
        ...result,
      },
    });
  })
);

router.post(
  '/system/purge-camps-by-campaign-type',
  requirePermission(PERMISSIONS.CAMPS_APPROVE, PERMISSIONS.ALL),
  asyncHandler(async (req, res) => {
    if (String(req.body?.confirm || '').trim() !== 'PURGE_CAMPS_BY_CAMPAIGN_TYPE') {
      throw new AppError(
        'Confirmation required. Send { "confirm": "PURGE_CAMPS_BY_CAMPAIGN_TYPE", "campaignType": "MOM" }',
        400,
        'VALIDATION_ERROR',
      );
    }

    const {
      normalizeCampaignTypesInput,
      countCampsByCampaignTypes,
      purgeCampsByCampaignTypes,
    } = await import('../../utils/purgeAllCamps.js');

    const campaignTypes = normalizeCampaignTypesInput(
      req.body?.campaignTypes ?? req.body?.campaignType,
    );
    if (!campaignTypes.length) {
      throw new AppError(
        'campaignType is required (Division / Therapy), e.g. "MOM"',
        400,
        'VALIDATION_ERROR',
      );
    }

    const preview = await countCampsByCampaignTypes(campaignTypes);
    const result = await purgeCampsByCampaignTypes(campaignTypes, { actorId: req.user._id });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'SYSTEM.PURGE_CAMPS_BY_CAMPAIGN_TYPE',
      entityType: 'camp_ops_camp',
      entityId: null,
      after: { preview, result },
      requestId: req.requestId,
    });

    res.json({
      data: {
        ok: true,
        message: `Soft-deleted Camp One camps for Division/Therapy: ${campaignTypes.join(', ')}.`,
        preview,
        ...result,
      },
    });
  })
);

router.post(
  '/system/purge-camp',
  requirePermission(PERMISSIONS.CAMPS_APPROVE, PERMISSIONS.ALL),
  asyncHandler(async (req, res) => {
    if (String(req.body?.confirm || '').trim() !== 'PURGE_CAMP') {
      throw new AppError(
        'Confirmation required. Send { "confirm": "PURGE_CAMP", "campId": "<id or campId>" }',
        400,
        'VALIDATION_ERROR',
      );
    }

    const key = String(req.body?.campId || req.body?.id || '').trim();
    if (!key) {
      throw new AppError('campId is required', 400, 'VALIDATION_ERROR');
    }

    const { purgeCampByKey } = await import('../../utils/purgeAllCamps.js');
    const result = await purgeCampByKey(key, { actorId: req.user._id });
    if (!result.purged) {
      throw new AppError('Camp not found or already deleted', 404, 'NOT_FOUND');
    }

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'SYSTEM.PURGE_CAMP',
      entityType: 'camp_ops_camp',
      entityId: result.camp?._id || null,
      after: result,
      requestId: req.requestId,
    });

    res.json({
      data: {
        ok: true,
        message: 'Camp was soft-deleted and removed from Manage Camps.',
        ...result,
      },
    });
  })
);

router.get(
  '/designations',
  requireSuperAdmin,
  asyncHandler(async (_req, res) => {
    res.json({
      data: USER_DESIGNATIONS,
      systemRoles: SYSTEM_ROLES,
      accessTemplates: DESIGNATION_ACCESS_TEMPLATES,
    });
  })
);

router.get(
  '/hierarchy',
  requireSuperAdminOrTeamLeader,
  asyncHandler(async (req, res) => {
    const teamFilter = await userListFilterForActor(req.user);
    const filter = { isDeleted: false, ...(teamFilter || {}) };
    const rows = await User.find(filter)
      .populate('roleIds', 'name')
      .populate('reportingManagerId', 'fullName email designation');
    const people = rows.map(publicUser);
    res.json({
      data: {
        tree: buildHierarchyTree(people),
        people,
      },
    });
  })
);

/** Missing links that leave work visible only to Super Admins. */
router.get(
  '/access-gaps',
  requireSuperAdmin,
  asyncHandler(async (_req, res) => {
    res.json({ data: await findAccessGaps() });
  })
);

router.get(
  '/permissions',
  requireSuperAdmin,
  asyncHandler(async (_req, res) => {
    res.json({
      data: {
        modules: MODULE_ACCESS_CATALOG,
        actions: ACCESS_ACTIONS,
        catalog: PERMISSION_CATALOG,
        keys: ALL_PERMISSION_KEYS,
      },
    });
  })
);

router.get(
  '/roles/export',
  requireSuperAdmin,
  asyncHandler(async (_req, res) => {
    const roles = await Role.find({ isDeleted: false }).sort('name');
    sendExcel(
      res,
      'Roles_Master.xlsx',
      ['Role Name', 'Description', 'System', 'Permissions'],
      roles.map((r) => [
        r.name,
        r.description,
        r.isSystem ? 'Yes' : 'No',
        Array.isArray(r.permissions) ? r.permissions.join(', ') : '',
      ]),
      { sheetName: 'Roles' }
    );
  })
);

router.get(
  '/export',
  requireSuperAdmin,
  asyncHandler(async (_req, res) => {
    const users = await User.find({ isDeleted: false })
      .populate('roleIds', 'name')
      .populate('reportingManagerId', 'fullName email')
      .sort('fullName');
    sendExcel(
      res,
      'Users_Master.xlsx',
      ['Full Name', 'Email', 'System Role', 'Phone', 'Designation', 'Reporting Manager', 'Active', 'Roles', 'Shift'],
      users.map((u) => [
        u.fullName,
        u.email,
        u.systemRole || '',
        u.phone,
        u.designation || '',
        u.reportingManagerId?.fullName || u.reportingManagerId?.email || '',
        u.isActive === false ? 'No' : 'Yes',
        (u.roleIds || []).map((r) => r.name || r).filter(Boolean).join(', '),
        shiftLabel(u.shift),
      ]),
      { sheetName: 'Users' }
    );
  })
);

router.get(
  '/roles',
  requireSuperAdmin,
  asyncHandler(async (_req, res) => {
    const roles = await Role.find({ isDeleted: false }).sort('name');
    res.json({ data: roles });
  })
);

router.get(
  '/roles/:id',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const role = await Role.findOne({ _id: req.params.id, isDeleted: false });
    if (!role) throw new AppError('Role not found', 404);
    res.json({ data: role });
  })
);

router.post(
  '/roles',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const name = String(req.body.name || '').trim();
    if (!name) throw new AppError('Role name is required', 400, 'VALIDATION_ERROR');
    const existing = await Role.findOne({ name, isDeleted: false });
    if (existing) throw new AppError('Role name already exists', 409, 'DUPLICATE');

    let permissions = Array.isArray(req.body.permissions) ? req.body.permissions.map(String) : [];
    permissions = permissions.filter((p) => ALL_PERMISSION_KEYS.includes(p) || p === PERMISSIONS.ALL);
    if (permissions.includes(PERMISSIONS.ALL)) permissions = [PERMISSIONS.ALL];

    const grantOk = assertActorMaySetRolePermissions(req.permissions, permissions, {
      roleName: name,
      actorUser: req.user,
    });
    if (!grantOk.ok) {
      throw new AppError(grantOk.message, 403, grantOk.code || 'PRIVILEGE_ESCALATION');
    }

    const role = await Role.create({
      name,
      description: String(req.body.description || '').trim(),
      permissions,
      isSystem: false,
    });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ROLE.CREATE',
      entityType: 'Role',
      entityId: role._id,
      after: { name: role.name, permissions: role.permissions },
      requestId: req.requestId,
      source: 'UI',
      reason: String(req.body?.reason || '').trim() || `Created role ${role.name}`,
    });

    res.status(201).json({ data: role });
  })
);

router.patch(
  '/roles/:id',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const role = await Role.findOne({ _id: req.params.id, isDeleted: false });
    if (!role) throw new AppError('Role not found', 404);

    const before = { name: role.name, description: role.description, permissions: role.permissions };

    if (req.body.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) throw new AppError('Role name is required', 400, 'VALIDATION_ERROR');
      if (role.name === 'Admin' && name !== 'Admin') {
        throw new AppError('Cannot rename the Admin role', 400, 'LOCKED');
      }
      role.name = name;
    }
    if (req.body.description !== undefined) {
      role.description = String(req.body.description || '').trim();
    }
    if (req.body.permissions !== undefined) {
      let permissions = Array.isArray(req.body.permissions)
        ? req.body.permissions.map(String)
        : [];
      permissions = permissions.filter((p) => ALL_PERMISSION_KEYS.includes(p) || p === PERMISSIONS.ALL);
      if (role.name === 'Admin') {
        permissions = [PERMISSIONS.ALL];
      } else if (permissions.includes(PERMISSIONS.ALL)) {
        permissions = [PERMISSIONS.ALL];
      }
      const grantOk = assertActorMaySetRolePermissions(req.permissions, permissions, {
        roleName: role.name,
        actorUser: req.user,
      });
      if (!grantOk.ok) {
        throw new AppError(grantOk.message, 403, grantOk.code || 'PRIVILEGE_ESCALATION');
      }
      role.permissions = permissions;
    }

    await role.save();
    const { invalidateAuthCache } = await import('../../middleware/auth.js');
    invalidateAuthCache();

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ROLE.UPDATE',
      entityType: 'Role',
      entityId: role._id,
      before,
      after: { name: role.name, description: role.description, permissions: role.permissions },
      requestId: req.requestId,
      source: 'UI',
      reason: String(req.body?.reason || '').trim() || `Updated role ${role.name}`,
    });

    res.json({ data: role });
  })
);

router.delete(
  '/roles/:id',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const role = await Role.findOne({ _id: req.params.id, isDeleted: false });
    if (!role) throw new AppError('Role not found', 404);
    if (role.isSystem || role.name === 'Admin') {
      throw new AppError('System roles cannot be deleted', 400, 'LOCKED');
    }
    const before = role.toObject ? role.toObject() : { ...role };
    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'roles',
      doc: role,
      before,
      module: 'users',
      entityType: 'Role',
      action: 'ROLE.DELETE',
    });
    const { invalidateAuthCache } = await import('../../middleware/auth.js');
    invalidateAuthCache();
    res.json({ data: { ok: true } });
  })
);

router.get(
  '/',
  requireSuperAdminOrTeamLeader,
  asyncHandler(async (req, res) => {
    // The people screens load everyone and search on the page.
    const { page, limit, skip, sort } = parsePagination(req.query, { maxLimit: 2000 });
    const filter = { isDeleted: false };
    const teamFilter = await userListFilterForActor(req.user);
    if (teamFilter) Object.assign(filter, teamFilter);
    if (req.query.q) {
      const q = escapeRegex(String(req.query.q));
      filter.$or = [
        { email: new RegExp(q, 'i') },
        { fullName: new RegExp(q, 'i') },
        { username: new RegExp(q, 'i') },
      ];
    }
    const [rows, total] = await Promise.all([
      User.find(filter)
        .populate('roleIds')
        .populate('reportingManagerId', 'fullName email designation')
        .sort(sort)
        .skip(skip)
        .limit(limit),
      User.countDocuments(filter),
    ]);
    res.json(paginated(rows.map(publicUser), total, page, limit));
  })
);

router.post(
  '/',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const { email, username, fullName, password, phone, roleIds, grantedPermissions, designation, systemRole, reportingManagerId } =
      req.body;
    const shift = assertShift(req.body.shift);
    const personal = readPersonalDetails(req.body);
    const access = assertAccessPayload({ roleIds, grantedPermissions });
    if (!access.ok) {
      throw new AppError(access.message, 400, 'VALIDATION_ERROR');
    }
    const roleRows = await Role.find({ isDeleted: false });
    const valid = new Set(roleRows.map((r) => String(r._id)));
    if (access.roleIds.some((id) => !valid.has(id))) {
      throw new AppError('One or more roles are invalid', 400, 'VALIDATION_ERROR');
    }
    const grantOk = assertActorMayAssignAccess(req.permissions, access, roleRows, req.user);
    if (!grantOk.ok) {
      throw new AppError(grantOk.message, 403, grantOk.code || 'PRIVILEGE_ESCALATION');
    }
    if (!email || !fullName || !password) {
      throw new AppError('Missing required fields', 400, 'VALIDATION_ERROR');
    }
    if (password.length < 12) throw new AppError('Password must be at least 12 characters', 400, 'VALIDATION_ERROR');
    await assertPasswordAllowed(password);
    const systemRoleCheck = assertValidSystemRole(systemRole, { required: true });
    if (!systemRoleCheck.ok) {
      throw new AppError(systemRoleCheck.message, 400, 'VALIDATION_ERROR');
    }
    const { emailKey, phoneKey } = await assertUserIdentityAvailable({ email, phone });
    const usernamePreferred = String(username || '').trim() || usernameFromEmail(emailKey);
    const usernameKey = await allocateUniqueUsername(usernamePreferred);
    const managerId = await assertReportingManager({ reportingManagerId });
    const passwordHash = await bcrypt.hash(password, 12);
    const designationValue = normalizeDesignation(designation);
    const systemRoleValue = resolveSystemRole({
      systemRole: systemRoleCheck.value,
      designation: designationValue,
    });
    const user = await User.create({
      email: emailKey,
      username: usernameKey,
      fullName,
      phone: phoneKey || String(phone || '').trim(),
      designation: designationValue,
      systemRole: systemRoleValue,
      reportingManagerId: managerId,
      shift,
      ...personal,
      roleIds: access.roleIds,
      grantedPermissions: access.grantedPermissions,
      passwordHash,
      passwordChangedAt: new Date().toISOString(),
    });
    await user.populate('roleIds');
    await user.populate('reportingManagerId', 'fullName email designation');
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'USER.CREATE',
      entityType: 'User',
      entityId: user._id,
      after: publicUser(user),
      requestId: req.requestId,
      source: 'UI',
    });
    res.status(201).json({ data: publicUser(user) });
  })
);

router.post(
  '/:id/avatar',
  requireSuperAdmin,
  (req, res, next) => {
    avatarUpload.single('avatar')(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return next(new AppError('Avatar must be 2 MB or smaller', 400, 'VALIDATION_ERROR'));
      }
      return next(err);
    });
  },
  asyncHandler(async (req, res) => {
    const user = await User.findOne({ _id: req.params.id, isDeleted: false });
    if (!user) throw new AppError('User not found', 404);
    if (!req.file?.filename) {
      throw new AppError('Choose an image to upload', 400, 'VALIDATION_ERROR');
    }

    await finalizeRequestUploads(req);
    const before = { avatarUrl: String(user.avatarUrl || '').trim() };
    user.avatarUrl = `/uploads/avatars/${req.file.filename}`;
    await user.save();
    const { invalidateAuthCache } = await import('../../middleware/auth.js');
    invalidateAuthCache(user._id);
    await user.populate('roleIds');
    await user.populate('reportingManagerId', 'fullName email designation');
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'USER.AVATAR_UPDATE',
      entityType: 'User',
      entityId: user._id,
      before,
      after: { avatarUrl: user.avatarUrl },
      requestId: req.requestId,
      source: 'UI',
    });
    res.json({ data: publicUser(user) });
  }),
);

router.delete(
  '/:id/avatar',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const user = await User.findOne({ _id: req.params.id, isDeleted: false });
    if (!user) throw new AppError('User not found', 404);
    const before = { avatarUrl: String(user.avatarUrl || '').trim() };
    if (!before.avatarUrl) {
      await user.populate('roleIds');
      await user.populate('reportingManagerId', 'fullName email designation');
      res.json({ data: publicUser(user) });
      return;
    }
    user.avatarUrl = '';
    await user.save();
    const { invalidateAuthCache } = await import('../../middleware/auth.js');
    invalidateAuthCache(user._id);
    await user.populate('roleIds');
    await user.populate('reportingManagerId', 'fullName email designation');
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'USER.AVATAR_CLEAR',
      entityType: 'User',
      entityId: user._id,
      before,
      after: { avatarUrl: '' },
      requestId: req.requestId,
      source: 'UI',
    });
    res.json({ data: publicUser(user) });
  }),
);

router.patch(
  '/:id',
  requireSuperAdminOrTeamLeader,
  asyncHandler(async (req, res) => {
    const user = await User.findOne({ _id: req.params.id, isDeleted: false });
    if (!user) throw new AppError('User not found', 404);

    const teamScoped = requiresTeamDataScope(req.user);
    if (teamScoped) {
      await assertActorMayManageTeamMember(req.user, user._id);
    }

    // Snapshot before mutating, and always keep roleIds as string ids in the DB
    // (populate() would otherwise persist nested role docs and break later loads).
    const beforeDoc = await User.findOne({ _id: user._id, isDeleted: false });
    await beforeDoc.populate('roleIds');
    await beforeDoc.populate('reportingManagerId', 'fullName email designation');
    const before = publicUser(beforeDoc);

    // Normalize any previously populated / nested role ids back to strings
    user.roleIds = asRoleIdList(user.roleIds);

    // Team Leaders may only update profile/status for their reports — not access control.
    if (teamScoped) {
      const forbiddenKeys = [
        'roleIds',
        'grantedPermissions',
        'systemRole',
        'designation',
        'reportingManagerId',
        'shift',
        ...PERSONAL_DETAIL_KEYS,
        'password',
        'email',
      ];
      if (forbiddenKeys.some((key) => req.body[key] !== undefined)) {
        throw new AppError(
          'Team Leaders can update name, phone, and active status for their team only',
          403,
          'FORBIDDEN',
        );
      }
    }

    const oldEmail = normalizeEmail(user.email);
    if (req.body.fullName !== undefined) user.fullName = req.body.fullName;
    if (req.body.phone !== undefined || (!teamScoped && req.body.email !== undefined)) {
      const nextEmail = !teamScoped && req.body.email !== undefined ? req.body.email : user.email;
      const nextPhone = req.body.phone !== undefined ? req.body.phone : user.phone;
      const { emailKey, phoneKey } = await assertUserIdentityAvailable({
        email: nextEmail,
        phone: nextPhone,
        excludeId: user._id,
      });
      if (!teamScoped && req.body.email !== undefined) {
        if (!emailKey) throw new AppError('Email is required', 400, 'VALIDATION_ERROR');
        if (emailKey !== oldEmail) assertEmailMayChange(oldEmail);
        user.email = emailKey;
      }
      if (req.body.phone !== undefined) user.phone = phoneKey || String(nextPhone || '').trim();
    }
    let deactivated = false;
    if (req.body.isActive !== undefined) {
      if (String(req.user._id) === String(user._id) && req.body.isActive === false) {
        throw new AppError('You cannot deactivate your own account', 400, 'LOCKED');
      }
      const nextActive = req.body.isActive !== false;
      deactivated = user.isActive !== false && !nextActive;
      user.isActive = nextActive;
    }
    if (!teamScoped && req.body.designation !== undefined) {
      user.designation = normalizeDesignation(req.body.designation);
    }
    if (!teamScoped && req.body.systemRole !== undefined) {
      const systemRoleCheck = assertValidSystemRole(req.body.systemRole, { required: true });
      if (!systemRoleCheck.ok) {
        throw new AppError(systemRoleCheck.message, 400, 'VALIDATION_ERROR');
      }
      user.systemRole = systemRoleCheck.value;
    }
    if (!teamScoped && (req.body.roleIds !== undefined || req.body.grantedPermissions !== undefined)) {
      const nextIds =
        req.body.roleIds !== undefined ? asRoleIdList(req.body.roleIds) : asRoleIdList(user.roleIds);
      const nextPerms =
        req.body.grantedPermissions !== undefined
          ? normalizeGrantedPermissions(req.body.grantedPermissions)
          : normalizeGrantedPermissions(user.grantedPermissions);
      const access = assertAccessPayload({ roleIds: nextIds, grantedPermissions: nextPerms });
      if (!access.ok) {
        throw new AppError(access.message, 400, 'VALIDATION_ERROR');
      }
      const roleRows = await Role.find({ isDeleted: false });
      const valid = new Set(roleRows.map((r) => String(r._id)));
      if (access.roleIds.some((id) => !valid.has(id))) {
        throw new AppError('One or more roles are invalid', 400, 'VALIDATION_ERROR');
      }
      const grantOk = assertActorMayAssignAccess(req.permissions, access, roleRows, req.user);
      if (!grantOk.ok) {
        throw new AppError(grantOk.message, 403, grantOk.code || 'PRIVILEGE_ESCALATION');
      }
      // Exact replace (same as POST create). Empty [] must clear via __clearKeys —
      // blank-preserve merge otherwise keeps prior roleIds / grantedPermissions.
      user.roleIds = access.roleIds;
      user.grantedPermissions = access.grantedPermissions;
      user.__clearKeys = [
        ...(Array.isArray(user.__clearKeys) ? user.__clearKeys : []),
        'roleIds',
        'grantedPermissions',
      ];
    }
    if (!teamScoped && req.body.reportingManagerId !== undefined) {
      user.reportingManagerId = await assertReportingManager({
        userId: user._id,
        reportingManagerId: req.body.reportingManagerId,
      });
      if (!user.reportingManagerId) user.__clearKeys = [...(Array.isArray(user.__clearKeys) ? user.__clearKeys : []), 'reportingManagerId'];
    }
    const oldShift = user.shift || '';
    if (!teamScoped && req.body.shift !== undefined) {
      user.shift = assertShift(req.body.shift);
      if (!user.shift) user.__clearKeys = [...(Array.isArray(user.__clearKeys) ? user.__clearKeys : []), 'shift'];
    }
    if (!teamScoped) applyPersonalDetails(user, req.body);
    const shiftChanged = (user.shift || '') !== oldShift;
    if (!teamScoped && req.body.password) {
      if (String(req.body.password).length < 12) {
        throw new AppError('Password must be at least 12 characters', 400, 'VALIDATION_ERROR');
      }
      await assertPasswordAllowed(String(req.body.password));
      user.passwordHash = await bcrypt.hash(String(req.body.password), 12);
      user.passwordChangedAt = new Date().toISOString();
      user.tokenVersion = (user.tokenVersion || 0) + 1;
    }
    if (deactivated) {
      user.tokenVersion = (user.tokenVersion || 0) + 1;
    }
    const emailChanged = normalizeEmail(user.email) !== oldEmail;
    if (emailChanged) {
      await saveWithNewEmail(user, oldEmail);
      void notifyEmailChanged(user, oldEmail);
    } else {
      await user.save();
    }
    if (!teamScoped && req.body.password) {
      void notifyPasswordChanged(user, { byAdmin: String(req.user._id) !== String(user._id) });
    }
    const { invalidateAuthCache } = await import('../../middleware/auth.js');
    invalidateAuthCache(user._id);
    if (shiftChanged && isBreakMonitoringOn()) await applyUsualShift(String(user._id), user.shift, Date.now());
    if (deactivated) {
      const { RefreshToken } = await import('../auth/refreshToken.model.js');
      await RefreshToken.updateMany(
        { userId: user._id, revokedAt: null },
        { $set: { revokedAt: new Date() } }
      );
      await moveReportsUp(user);
    }
    await user.populate('roleIds');
    await user.populate('reportingManagerId', 'fullName email designation');
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'USER.UPDATE',
      entityType: 'User',
      entityId: user._id,
      before,
      after: publicUser(user),
      requestId: req.requestId,
      source: 'UI',
    });
    res.json({ data: publicUser(user) });
  })
);

router.delete(
  '/:id',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const user = await User.findOne({ _id: req.params.id, isDeleted: false });
    if (!user) throw new AppError('User not found', 404);
    if (String(req.user._id) === String(user._id)) {
      throw new AppError('You cannot delete your own account', 400, 'LOCKED');
    }
    const before = user.toObject ? user.toObject() : { ...user };
    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'users',
      doc: user,
      before,
      module: 'users',
      entityType: 'User',
      action: 'USER.DELETE',
      mutate: (doc) => {
        doc.tokenVersion = (doc.tokenVersion || 0) + 1;
      },
    });
    const { invalidateAuthCache } = await import('../../middleware/auth.js');
    invalidateAuthCache(user._id);
    await moveReportsUp(user);
    res.json({ data: { ok: true } });
  })
);

export default router;
