import { Router } from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { AppError, asyncHandler, parsePagination, paginated } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { createUploadStorage } from '../../storage/createUploadStorage.js';
import { ensureUploadCommit } from '../../storage/uploadLifecycle.js';
import { multerStoredUploadFileNameWithPurpose } from '../../storage/uploadKeys.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { normalizeCampName } from '../campOps/campOps.constants.js';
import { GeoCity, GeoState } from '../geo/geo.model.js';
import { escapeRegex } from '../../utils/escapeRegex.js';
import { assertCanBookCamps, assertClientOneFeature } from './clientOne.features.js';
import {
  buildCampScopeFilter,
  computeClientOneKpis,
  defaultDashboardWindow,
  changeClientOnePin,
  changeClientOnePassword,
  computeClientOneDashboardAnalytics,
  loadClientMasterOrThrow,
  loadScopedCamps,
  resolveClientOneSessionAccess,
  signClientOneSession,
  toClientOneCampDto,
  verifyClientOnePin,
  verifyClientOneSessionToken,
  isClientOnePreviewToken,
} from './clientOne.service.js';

async function masterForAccess(access) {
  if (!access?.clientMasterId) return null;
  try {
    return await loadClientMasterOrThrow(access.clientMasterId);
  } catch {
    return null;
  }
}
import {
  appendClientOnePoFiles,
  buildClientOneCalendar,
  buildClientOneMis,
  campUploadRoot,
  deleteClientOnePoFile,
  getClientOneCampRequestLink,
  listClientOneAnnexures,
  listClientOneInvoices,
  listClientOnePurchaseOrders,
  misToCsv,
  sendClientOneAnnexure,
  sendClientOneInvoicePdf,
  sendClientOnePoFile,
} from './clientOne.portal.js';

const router = Router();

// Portal SPA remounts (HMR / tab switches) hit many authenticated endpoints;
// keep PIN auth strict but allow normal portal traffic.
const isDev = process.env.NODE_ENV !== 'production';

const linkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDev ? 5000 : 600,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  message: { error: { message: 'Too many requests. Try again later.', code: 'RATE_LIMIT' } },
});

const pinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDev ? 200 : 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  message: { error: { message: 'Too many PIN attempts. Try again later.', code: 'RATE_LIMIT' } },
});

const poUpload = multer({
  storage: createUploadStorage({
    destination: (_req, _file, cb) => cb(null, campUploadRoot),
    filename: multerStoredUploadFileNameWithPurpose('po'),
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    const name = String(file.originalname || '').toLowerCase();
    const allowed =
      mime === 'application/pdf'
      || mime.startsWith('image/')
      || mime.includes('word')
      || mime.includes('sheet')
      || mime.includes('excel')
      || /\.(pdf|png|jpe?g|webp|docx?|xlsx?)$/i.test(name);
    cb(allowed ? null : new Error('PO file type not allowed'), allowed);
  },
});

router.use(linkLimiter);

async function requireClientOneSession(req, _res, next) {
  try {
    const header = String(req.headers.authorization || '');
    const bearer = header.toLowerCase().startsWith('bearer ')
      ? header.slice(7).trim()
      : '';
    const decoded = verifyClientOneSessionToken(bearer);
    const access = await resolveClientOneSessionAccess(decoded);
    const member = access.sessionMember || null;
    req.clientOne = {
      decoded,
      access,
      member,
      isPreview: isClientOnePreviewToken(decoded) || access.isPreview === true,
    };
    const passwordChange = req.method === 'POST' && req.path === '/account/password';
    if (
      !req.clientOne.isPreview
      && req.clientOne.member?.mustChangePassword
      && !passwordChange
    ) {
      throw new AppError(
        'Change your password before continuing',
        403,
        'PASSWORD_CHANGE_REQUIRED',
      );
    }
    next();
  } catch (err) {
    next(err);
  }
}

function requireFeature(featureKey) {
  return (req, _res, next) => {
    try {
      assertClientOneFeature(req.clientOne.access, featureKey, req.clientOne.member);
      next();
    } catch (err) {
      next(err);
    }
  };
}

function rangeFromQuery(req) {
  const defaults = defaultDashboardWindow();
  const from = req.query.from ? String(req.query.from).slice(0, 10) : defaults.from;
  const to = req.query.to ? String(req.query.to).slice(0, 10) : defaults.to;
  return { from, to };
}

router.post(
  '/session',
  pinLimiter,
  asyncHandler(async (req, res) => {
    const pin = req.body?.pin;
    const password = req.body?.password || '';
    const accessId = req.body?.accessId || '';
    const identifier = req.body?.identifier || req.body?.mobile || req.body?.email || '';
    let verified;
    try {
      verified = await verifyClientOnePin({ pin, password, accessId, identifier });
    } catch (err) {
      await writeAudit({
        action: 'CLIENT_ONE.LOGIN_FAILURE',
        entityType: 'client_one_access',
        entityId: accessId || null,
        result: 'FAILURE',
        message: err?.message || 'Invalid credentials',
        source: 'UI',
        actorType: 'USER',
        ip: req.ip,
        requestId: req.requestId,
      });
      throw err;
    }

    const { access, member, signedInWithPin } = verified;
    const master = await masterForAccess(access);
    const session = signClientOneSession(access, { master, member, signedInWithPin });
    await writeAudit({
      action: 'CLIENT_ONE.LOGIN_SUCCESS',
      entityType: member?._id ? 'client_one_member' : 'client_one_access',
      entityId: member?._id || access._id,
      after: {
        accessId: access.accessId,
        memberId: member?._id || null,
        memberLevel: member?.level || null,
        clientName: access.clientName,
        programName: access.programName,
        campName: access.campName,
      },
      source: 'UI',
      actorType: 'USER',
      actorEmail: member?._id
        ? `client-one-member:${member._id}`
        : `client-one:${access.accessId}`,
      ip: req.ip,
      requestId: req.requestId,
      programmeId: access.programName,
    });

    res.json({ data: session });
  }),
);

router.post(
  '/session/logout',
  asyncHandler(async (_req, res) => {
    res.json({ data: { ok: true } });
  }),
);

router.get(
  '/me',
  requireClientOneSession,
  asyncHandler(async (req, res) => {
    const master = await masterForAccess(req.clientOne.access);
    const session = signClientOneSession(req.clientOne.access, {
      preview: req.clientOne.isPreview,
      master,
      member: req.clientOne.member,
    });
    res.json({
      data: {
        client: session.client,
        member: session.member,
        features: session.features,
        mode: req.clientOne.isPreview ? 'preview' : 'external',
      },
    });
  }),
);

router.post(
  '/account/pin',
  requireClientOneSession,
  asyncHandler(async (req, res) => {
    if (req.clientOne.isPreview) {
      throw new AppError('PIN cannot be changed in staff preview', 403, 'FORBIDDEN');
    }
    const result = await changeClientOnePin(req.clientOne.access, {
      currentPin: req.body?.currentPin,
      newPin: req.body?.pin || req.body?.newPin,
      member: req.clientOne.member,
    });
    await writeAudit({
      action: 'CLIENT_ONE.PIN_SELF_UPDATE',
      entityType: result.memberId ? 'client_one_member' : 'client_one_access',
      entityId: result.memberId || req.clientOne.access._id,
      after: { accessId: result.accessId, memberId: result.memberId || null },
      source: 'UI',
      actorType: 'USER',
      actorEmail: result.memberId
        ? `client-one-member:${result.memberId}`
        : `client-one:${req.clientOne.access.accessId}`,
      ip: req.ip,
      requestId: req.requestId,
    });
    res.json({
      data: {
        ok: true,
        accessId: result.accessId,
        memberId: result.memberId || null,
        pin: result.pin,
      },
    });
  }),
);

router.post(
  '/account/password',
  requireClientOneSession,
  asyncHandler(async (req, res) => {
    if (req.clientOne.isPreview) {
      throw new AppError('Password cannot be changed in staff preview', 403, 'FORBIDDEN');
    }
    if (!req.clientOne.member?._id) {
      throw new AppError('Sign in required', 401, 'UNAUTHORIZED');
    }
    const member = await changeClientOnePassword(req.clientOne.member, {
      currentPassword: req.body?.currentPassword,
      newPassword: req.body?.newPassword || req.body?.password,
      signedInWithPin: req.clientOne.decoded?.signedInWithPin === true,
    });
    await writeAudit({
      action: 'CLIENT_ONE.PASSWORD_SELF_UPDATE',
      entityType: 'client_one_member',
      entityId: member._id,
      after: { memberId: String(member._id), mustChangePassword: false },
      source: 'UI',
      actorType: 'USER',
      actorEmail: `client-one-member:${member._id}`,
      ip: req.ip,
      requestId: req.requestId,
    });
    const master = await masterForAccess(req.clientOne.access);
    const session = signClientOneSession(req.clientOne.access, {
      master,
      member,
    });
    res.json({
      data: {
        ok: true,
        mustChangePassword: false,
        member: session.member,
        client: session.client,
      },
    });
  }),
);

router.get(
  '/dashboard',
  requireClientOneSession,
  requireFeature('dashboard'),
  asyncHandler(async (req, res) => {
    const { from, to } = rangeFromQuery(req);
    const camps = await loadScopedCamps(req.clientOne.access, {
      from,
      to,
      member: req.clientOne.member,
    });
    const kpis = computeClientOneKpis(camps, { from, to });
    const analytics = computeClientOneDashboardAnalytics(camps);
    const master = await masterForAccess(req.clientOne.access);
    const session = signClientOneSession(req.clientOne.access, {
      preview: req.clientOne.isPreview,
      master,
      member: req.clientOne.member,
    });
    res.json({
      data: {
        client: session.client,
        member: session.member,
        features: session.features,
        mode: req.clientOne.isPreview ? 'preview' : 'external',
        kpis,
        charts: analytics.charts,
        leaderboards: analytics.leaderboards,
      },
    });
  }),
);

router.get(
  '/camps',
  requireClientOneSession,
  requireFeature('campTracker'),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, { maxLimit: 2000 });
    const { from, to } = rangeFromQuery(req);
    const { applyMemberCampVisibility } = await import('./clientOne.members.js');
    let filter = buildCampScopeFilter(req.clientOne.access);
    filter = applyMemberCampVisibility(filter, req.clientOne.member);
    filter.campDate = { $gte: from, $lte: to };
    const rows = await CampOpsCamp.find(filter);
    const list = (Array.isArray(rows) ? rows : [])
      .slice()
      .sort((a, b) => String(a.campDate || '').localeCompare(String(b.campDate || '')));
    const total = list.length;
    const pageRows = list.slice(skip, skip + limit).map(toClientOneCampDto);
    res.json(paginated(pageRows, total, page, limit));
  }),
);

router.get(
  '/camps/:id',
  requireClientOneSession,
  requireFeature('campTracker'),
  asyncHandler(async (req, res) => {
    const { applyMemberCampVisibility } = await import('./clientOne.members.js');
    let filter = buildCampScopeFilter(req.clientOne.access);
    filter = applyMemberCampVisibility(filter, req.clientOne.member);
    const camp = await CampOpsCamp.findOne({
      _id: req.params.id,
      ...filter,
    });
    if (!camp) throw new AppError('Camp not found', 404, 'NOT_FOUND');
    res.json({ data: toClientOneCampDto(camp) });
  }),
);

router.get(
  '/hcw',
  requireClientOneSession,
  requireFeature('hcw'),
  asyncHandler(async (req, res) => {
    const { from, to } = rangeFromQuery(req);
    const camps = await loadScopedCamps(req.clientOne.access, {
      from,
      to,
      member: req.clientOne.member,
    });
    const rows = camps
      .map(toClientOneCampDto)
      .filter((row) => row.hcwName || row.assignmentStatus)
      .map((row) => ({
        campId: row.campId,
        campDate: row.campDate,
        status: row.status,
        hcwName: row.hcwName || '',
        hcwContact: row.hcwContact || '',
        hcwCategory: row.hcwCategory || '',
        assignmentStatus: row.assignmentStatus || '',
        campAddress: row.campAddress || '',
        city: row.city || '',
        _id: row._id,
      }))
      .sort((a, b) => String(a.campDate || '').localeCompare(String(b.campDate || '')));
    res.json({ data: rows });
  }),
);

router.get(
  '/calendar',
  requireClientOneSession,
  requireFeature('calendar'),
  asyncHandler(async (req, res) => {
    const { from, to } = rangeFromQuery(req);
    const data = await buildClientOneCalendar(req.clientOne.access, {
      from,
      to,
      member: req.clientOne.member,
    });
    res.json({ data });
  }),
);

router.get(
  '/invoices',
  requireClientOneSession,
  requireFeature('invoices'),
  asyncHandler(async (req, res) => {
    const data = await listClientOneInvoices(req.clientOne.access);
    res.json({ data });
  }),
);

router.get(
  '/invoices/:id/pdf',
  requireClientOneSession,
  requireFeature('invoices'),
  asyncHandler(async (req, res) => {
    const download = String(req.query.download || '') === '1';
    await sendClientOneInvoicePdf(res, req.clientOne.access, req.params.id, { download });
  }),
);

router.get(
  '/annexures',
  requireClientOneSession,
  requireFeature('annexures'),
  asyncHandler(async (req, res) => {
    const data = await listClientOneAnnexures(req.clientOne.access);
    res.json({ data });
  }),
);

router.get(
  '/annexures/:id/download',
  requireClientOneSession,
  requireFeature('annexures'),
  asyncHandler(async (req, res) => {
    await sendClientOneAnnexure(res, req.clientOne.access, req.params.id, { download: true });
  }),
);

router.get(
  '/mis',
  requireClientOneSession,
  requireFeature('mis'),
  asyncHandler(async (req, res) => {
    const { from, to } = rangeFromQuery(req);
    const data = await buildClientOneMis(req.clientOne.access, {
      from,
      to,
      member: req.clientOne.member,
    });
    res.json({ data });
  }),
);

router.get(
  '/mis/export',
  requireClientOneSession,
  requireFeature('mis'),
  asyncHandler(async (req, res) => {
    const { from, to } = rangeFromQuery(req);
    const data = await buildClientOneMis(req.clientOne.access, {
      from,
      to,
      member: req.clientOne.member,
    });
    const csv = misToCsv(data);
    const name = `client-one-mis-${from || 'all'}-${to || 'all'}.csv`.replace(/[^\w.-]+/g, '_');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(csv);
  }),
);

router.get(
  '/camp-request-link',
  requireClientOneSession,
  requireFeature('campRequestLink'),
  asyncHandler(async (req, res) => {
    const data = await getClientOneCampRequestLink(req.clientOne.access, { rotate: false });
    res.json({ data });
  }),
);

router.post(
  '/camp-request-link/rotate',
  requireClientOneSession,
  requireFeature('campRequestLink'),
  asyncHandler(async (req, res) => {
    const data = await getClientOneCampRequestLink(req.clientOne.access, { rotate: true });
    await writeAudit({
      action: 'CLIENT_ONE.CAMP_REQUEST_LINK_ROTATE',
      entityType: 'camp_ops_client_master',
      entityId: req.clientOne.access.clientMasterId,
      after: { path: data.path },
      source: 'UI',
      actorType: 'USER',
      actorEmail: `client-one:${req.clientOne.access.accessId}`,
      ip: req.ip,
      requestId: req.requestId,
    });
    res.json({ data });
  }),
);

router.get(
  '/purchase-orders',
  requireClientOneSession,
  requireFeature('poUpload'),
  asyncHandler(async (req, res) => {
    const data = await listClientOnePurchaseOrders(req.clientOne.access);
    res.json({ data });
  }),
);

router.post(
  '/purchase-orders',
  requireClientOneSession,
  requireFeature('poUpload'),
  poUpload.fields([
    { name: 'files', maxCount: 10 },
    { name: 'poFile', maxCount: 1 },
  ]),
  ensureUploadCommit(),
  asyncHandler(async (req, res) => {
    const uploaded = [
      ...(Array.isArray(req.files?.files) ? req.files.files : []),
      ...(Array.isArray(req.files?.poFile) ? req.files.poFile : []),
    ];
    const poId = String(req.body?.poId || req.query?.poId || '').trim();
    const data = await appendClientOnePoFiles(req.clientOne.access, uploaded, poId);
    await writeAudit({
      action: 'CLIENT_ONE.PO_UPLOAD',
      entityType: 'camp_ops_client_master',
      entityId: req.clientOne.access.clientMasterId,
      after: { count: uploaded.length, poId: poId || null },
      source: 'UI',
      actorType: 'USER',
      actorEmail: `client-one:${req.clientOne.access.accessId}`,
      ip: req.ip,
      requestId: req.requestId,
    });
    res.status(201).json({ data });
  }),
);

router.get(
  '/purchase-orders/:poId/files/:fileId',
  requireClientOneSession,
  requireFeature('poUpload'),
  asyncHandler(async (req, res) => {
    await sendClientOnePoFile(res, req.clientOne.access, req.params.poId, req.params.fileId);
  }),
);

router.delete(
  '/purchase-orders/:poId/files/:fileId',
  requireClientOneSession,
  requireFeature('poUpload'),
  asyncHandler(async (req, res) => {
    const { requireDeletionReason } = await import('../deletion/deletionRemark.js');
    const { upsertDocument } = await import('../../store/persistence.js');
    const deletionReason = requireDeletionReason(req);
    const before = {
      poId: req.params.poId,
      fileId: req.params.fileId,
      clientMasterId: req.clientOne.access.clientMasterId,
    };
    // Independent history before permanent file removal
    const at = new Date().toISOString();
    await upsertDocument(
      'deletion_history',
      {
        _id: `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`,
        at,
        userId: null,
        userEmail: `client-one:${req.clientOne.access.accessId}`,
        module: 'client_one',
        entityType: 'ClientOnePoFile',
        entityId: String(req.params.fileId),
        action: 'CLIENT_ONE.PO_FILE_DELETE',
        deletionReason,
        deletionKind: 'hard',
        requestId: req.requestId || null,
        source: 'UI',
        beforeSnapshot: before,
        createdAt: at,
      },
      { replace: true },
    );
    const data = await deleteClientOnePoFile(
      req.clientOne.access,
      req.params.poId,
      req.params.fileId,
    );
    await writeAudit({
      action: 'CLIENT_ONE.PO_FILE_DELETE',
      entityType: 'camp_ops_client_master',
      entityId: req.clientOne.access.clientMasterId,
      before,
      after: { poId: req.params.poId, fileId: req.params.fileId, removed: true },
      source: 'UI',
      actorType: 'USER',
      actorEmail: `client-one:${req.clientOne.access.accessId}`,
      ip: req.ip,
      requestId: req.requestId,
      reason: deletionReason,
    });
    res.json({ data });
  }),
);

router.get(
  '/purchase-orders/:poId/file',
  requireClientOneSession,
  requireFeature('poUpload'),
  asyncHandler(async (req, res) => {
    await sendClientOnePoFile(res, req.clientOne.access, req.params.poId, '');
  }),
);

/* ── Client HQ (portal read for User Base mapping) ──────────── */

router.get(
  '/client-hqs',
  requireClientOneSession,
  requireFeature('campRequestLink'),
  asyncHandler(async (req, res) => {
    const { listClientHqs } = await import('./clientHq.service.js');
    const clientId = req.clientOne.access?.clientId;
    if (!clientId) {
      res.json({ data: [] });
      return;
    }
    const data = await listClientHqs(clientId, { includeInactive: false });
    res.json({ data });
  }),
);

/* ── Visibility Matrix (tier × module) ──────────────────────── */

router.get(
  '/module-visibility',
  requireClientOneSession,
  requireFeature('campRequestLink'),
  asyncHandler(async (req, res) => {
    const { actorCapabilities } = await import('./clientOne.members.js');
    const {
      normalizeModuleVisibility,
      MODULE_VISIBILITY_FEATURE_KEYS,
      MODULE_VISIBILITY_FEATURE_LABELS,
      CAMP_BOOKER_KEYS,
    } = await import('./clientOne.features.js');
    const session = {
      access: req.clientOne.access,
      member: req.clientOne.member,
      isPreview: req.clientOne.isPreview,
    };
    const caps = actorCapabilities(session);
    const canEdit = caps.canManage && ['programme', 'ho', 'zonal', 'preview'].includes(caps.role);
    res.json({
      data: {
        moduleVisibility: normalizeModuleVisibility(req.clientOne.access?.moduleVisibility),
        tiers: CAMP_BOOKER_KEYS,
        modules: MODULE_VISIBILITY_FEATURE_KEYS.map((key) => ({
          key,
          label: MODULE_VISIBILITY_FEATURE_LABELS[key] || key,
        })),
        capabilities: {
          canManage: caps.canManage,
          canEdit,
          role: caps.role,
        },
      },
    });
  }),
);

router.patch(
  '/module-visibility',
  requireClientOneSession,
  requireFeature('campRequestLink'),
  asyncHandler(async (req, res) => {
    const { actorCapabilities } = await import('./clientOne.members.js');
    const {
      normalizeModuleVisibility,
      MODULE_VISIBILITY_FEATURE_KEYS,
      MODULE_VISIBILITY_FEATURE_LABELS,
      CAMP_BOOKER_KEYS,
    } = await import('./clientOne.features.js');
    const session = {
      access: req.clientOne.access,
      member: req.clientOne.member,
      isPreview: req.clientOne.isPreview,
    };
    const caps = actorCapabilities(session);
    const canEdit = caps.canManage && ['programme', 'ho', 'zonal', 'preview'].includes(caps.role);
    if (!canEdit) {
      throw new AppError('Only Zonal / programme admins can edit the Visibility Matrix', 403, 'FORBIDDEN');
    }
    const access = req.clientOne.access;
    access.moduleVisibility = normalizeModuleVisibility(req.body?.moduleVisibility);
    await access.save();
    await writeAudit({
      action: 'CLIENT_ONE.MODULE_VISIBILITY',
      entityType: 'client_one_access',
      entityId: access._id,
      after: { moduleVisibility: access.moduleVisibility },
      source: 'UI',
      actorType: 'USER',
      actorEmail: caps.role === 'preview'
        ? (req.user?.email || 'preview')
        : (req.clientOne.member?._id
          ? `client-one-member:${req.clientOne.member._id}`
          : `client-one:${access.accessId}`),
      ip: req.ip,
      requestId: req.requestId,
    });
    res.json({
      data: {
        moduleVisibility: normalizeModuleVisibility(access.moduleVisibility),
        tiers: CAMP_BOOKER_KEYS,
        modules: MODULE_VISIBILITY_FEATURE_KEYS.map((key) => ({
          key,
          label: MODULE_VISIBILITY_FEATURE_LABELS[key] || key,
        })),
        capabilities: {
          canManage: caps.canManage,
          canEdit,
          role: caps.role,
        },
      },
    });
  }),
);

/* ── User Base members (organogram) ─────────────────────────── */

router.get(
  '/members',
  requireClientOneSession,
  requireFeature('campRequestLink'),
  asyncHandler(async (req, res) => {
    const {
      listMembersForAccess,
      buildMemberTree,
      actorCapabilities,
      publicMemberDto,
    } = await import('./clientOne.members.js');
    const session = {
      access: req.clientOne.access,
      member: req.clientOne.member,
      isPreview: req.clientOne.isPreview,
    };
    const rows = await listMembersForAccess(req.clientOne.access, session);
    const caps = actorCapabilities(session);
    res.json({
      data: {
        tree: buildMemberTree(rows),
        members: rows.map((row) => publicMemberDto(row)),
        capabilities: {
          canManage: caps.canManage,
          role: caps.role,
          maxCreateLevel: caps.maxCreateLevel,
          actorMemberId: caps.actorMemberId,
        },
      },
    });
  }),
);

router.post(
  '/members',
  requireClientOneSession,
  requireFeature('campRequestLink'),
  asyncHandler(async (req, res) => {
    const { createMember } = await import('./clientOne.members.js');
    const session = {
      access: req.clientOne.access,
      member: req.clientOne.member,
      isPreview: req.clientOne.isPreview,
    };
    const data = await createMember(req.clientOne.access, session, req.body || {});
    await writeAudit({
      action: 'CLIENT_ONE.MEMBER_CREATE',
      entityType: 'client_one_member',
      entityId: data.id,
      after: { level: data.level, fullName: data.fullName, mobile: data.mobile },
      source: 'UI',
      actorType: 'USER',
      actorEmail: req.clientOne.member?._id
        ? `client-one-member:${req.clientOne.member._id}`
        : `client-one:${req.clientOne.access.accessId}`,
      ip: req.ip,
      requestId: req.requestId,
    });
    res.status(201).json({ data });
  }),
);

router.post(
  '/members/import',
  requireClientOneSession,
  requireFeature('campRequestLink'),
  asyncHandler(async (req, res) => {
    const { importMembers } = await import('./clientOne.members.js');
    const session = {
      access: req.clientOne.access,
      member: req.clientOne.member,
      isPreview: req.clientOne.isPreview,
    };
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : (Array.isArray(req.body) ? req.body : []);
    const data = await importMembers(req.clientOne.access, session, rows);
    await writeAudit({
      action: 'CLIENT_ONE.MEMBERS_BULK_IMPORT',
      entityType: 'client_one_members',
      entityId: req.clientOne.access.clientMasterId,
      after: { createdCount: data.created?.length || 0, errorCount: data.errors?.length || 0 },
      source: 'UI',
      actorType: 'USER',
      actorEmail: req.clientOne.member?._id
        ? `client-one-member:${req.clientOne.member._id}`
        : `client-one:${req.clientOne.access.accessId}`,
      ip: req.ip,
      requestId: req.requestId,
    });
    res.status(201).json({ data });
  }),
);

router.patch(
  '/members/:id',
  requireClientOneSession,
  requireFeature('campRequestLink'),
  asyncHandler(async (req, res) => {
    const { updateMember } = await import('./clientOne.members.js');
    const session = {
      access: req.clientOne.access,
      member: req.clientOne.member,
      isPreview: req.clientOne.isPreview,
    };
    const data = await updateMember(
      req.clientOne.access,
      session,
      req.params.id,
      req.body || {},
    );
    await writeAudit({
      action: 'CLIENT_ONE.MEMBER_UPDATE',
      entityType: 'client_one_member',
      entityId: data.id,
      after: { level: data.level, status: data.status, fullName: data.fullName },
      source: 'UI',
      actorType: 'USER',
      actorEmail: req.clientOne.member?._id
        ? `client-one-member:${req.clientOne.member._id}`
        : `client-one:${req.clientOne.access.accessId}`,
      ip: req.ip,
      requestId: req.requestId,
    });
    res.json({ data });
  }),
);

router.post(
  '/members/:id/pin/rotate',
  requireClientOneSession,
  requireFeature('campRequestLink'),
  asyncHandler(async (req, res) => {
    const { rotateMemberPin } = await import('./clientOne.members.js');
    const session = {
      access: req.clientOne.access,
      member: req.clientOne.member,
      isPreview: req.clientOne.isPreview,
    };
    const data = await rotateMemberPin(req.clientOne.access, session, req.params.id);
    await writeAudit({
      action: 'CLIENT_ONE.MEMBER_PIN_ROTATE',
      entityType: 'client_one_member',
      entityId: data.id,
      after: { rotated: true },
      source: 'UI',
      actorType: 'USER',
      actorEmail: req.clientOne.member?._id
        ? `client-one-member:${req.clientOne.member._id}`
        : `client-one:${req.clientOne.access.accessId}`,
      ip: req.ip,
      requestId: req.requestId,
    });
    res.json({ data });
  }),
);

router.get(
  '/geo/states',
  requireClientOneSession,
  asyncHandler(async (_req, res) => {
    const { isExcludedGeoStateName } = await import('../geo/excludedGeoStates.js');
    let states = await GeoState.find({ isDeleted: false, isActive: true }).sort('name');
    if (!states.length) {
      try {
        const { forceReseedGeoMasters } = await import('../geo/geo.seed.js');
        await forceReseedGeoMasters();
        states = await GeoState.find({ isDeleted: false, isActive: true }).sort('name');
      } catch {
        // Fallback gracefully
      }
    }
    states = (states || []).filter((s) => !isExcludedGeoStateName(s.name));
    res.json({
      data: states.map((s) => ({
        id: String(s._id),
        name: s.name,
        code: s.iso2 || '',
      })),
    });
  }),
);

router.get(
  '/geo/pin/:pin',
  requireClientOneSession,
  asyncHandler(async (req, res) => {
    const { lookupProgramFormPin } = await import('../campOps/campRequestForm.service.js');
    const result = await lookupProgramFormPin(req.params.pin);
    res.json(result);
  }),
);

router.get(
  '/geo/cities',
  requireClientOneSession,
  asyncHandler(async (req, res) => {
    // Camp One style: prefer stateId(s). Names are resolved to ids for compatibility.
    const stateIdsParam = req.query.stateIds || req.query.stateId || '';
    const stateIds = (Array.isArray(stateIdsParam) ? stateIdsParam : String(stateIdsParam).split(','))
      .map((s) => s.trim())
      .filter(Boolean);

    const statesParam = req.query.states || req.query.state || '';
    const stateNames = (Array.isArray(statesParam) ? statesParam : String(statesParam).split(','))
      .map((s) => s.trim())
      .filter(Boolean);

    let resolvedStateIds = [...stateIds];
    if (!resolvedStateIds.length && stateNames.length) {
      const nameMatchers = stateNames.map((n) => new RegExp(`^${escapeRegex(n)}$`, 'i'));
      const matchedStates = await GeoState.find({
        isDeleted: false,
        isActive: true,
        $or: nameMatchers.map((re) => ({ name: re })),
      }).select('_id name');
      resolvedStateIds = matchedStates.map((s) => String(s._id));
    }

    // Require a state selection — same gate as Camp One /geo/cities?stateId=
    if (!resolvedStateIds.length) {
      res.json({ data: [] });
      return;
    }

    const cities = await GeoCity.find({
      isDeleted: false,
      isActive: true,
      stateId: { $in: resolvedStateIds },
    })
      .sort('name')
      .limit(5000);

    res.json({
      data: cities.map((c) => ({
        id: String(c._id),
        name: c.name,
        stateId: c.stateId ? String(c.stateId) : '',
        stateName: c.stateName || '',
      })),
    });
  }),
);

/* ── Device booking (Client One) ─────────────────────────────── */

/**
 * Programme Booking Notice (Client configuration > SPOC & Communication) —
 * same lead-time rule as the Request Form.
 */
async function loadClientOneBookingNotice(req) {
  const { CampOpsClientMaster } = await import('../campOps/campOps.model.js');
  const { programBookingNotice } = await import('../campOps/campRequestForm.service.js');
  const masterId = req.clientOne.access?.clientMasterId;
  const master = masterId
    ? await CampOpsClientMaster.findOne({ _id: masterId, isDeleted: false })
    : null;
  return programBookingNotice(master);
}

router.get(
  '/device-booking/booking-notice',
  requireClientOneSession,
  requireFeature('deviceBooking'),
  asyncHandler(async (req, res) => {
    res.json({ data: await loadClientOneBookingNotice(req) });
  }),
);

function resolveMemberClientHqIds(req) {
  const fromMember = Array.isArray(req.clientOne.member?.clientHqIds)
    ? req.clientOne.member.clientHqIds.map(String).filter(Boolean)
    : [];
  if (fromMember.length) return fromMember;
  // Programme SPOC / preview: use all Client HQs for the company.
  return null;
}

async function resolveClientOneBookingGeoContext(req, {
  campCityId = null,
  campDistrictId = null,
} = {}) {
  const { listClientHqs } = await import('./clientHq.service.js');
  let clientHqIds = resolveMemberClientHqIds(req);
  if (clientHqIds === null) {
    const all = await listClientHqs(req.clientOne.access.clientId, { includeInactive: false });
    clientHqIds = all.map((row) => row.id);
  }
  const member = req.clientOne.member || {};
  return {
    clientHqIds: Array.isArray(clientHqIds) ? clientHqIds : [],
    campCityId: campCityId || null,
    campDistrictId: campDistrictId || null,
    memberStateNames: Array.isArray(member.regions) ? member.regions.map(String).filter(Boolean) : [],
    memberCityNames: Array.isArray(member.locations) ? member.locations.map(String).filter(Boolean) : [],
    memberDistrictIds: [],
  };
}

router.get(
  '/device-booking/requirements',
  requireClientOneSession,
  requireFeature('deviceBooking'),
  asyncHandler(async (req, res) => {
    const { listProgrammeDeviceRequirements } = await import(
      '../deviceSchedule/clientMapping.js'
    );
    const { DeviceMaster } = await import('../devices/device.model.js');
    const masterId = req.clientOne.access?.clientMasterId;
    const rows = masterId ? await listProgrammeDeviceRequirements(masterId) : [];
    const enriched = [];
    for (const row of rows || []) {
      const type = await DeviceMaster.findOne({ _id: row.deviceMasterId, isDeleted: false });
      enriched.push({
        deviceMasterId: String(row.deviceMasterId),
        qty: Math.max(1, Number(row.qty) || 1),
        mandatory: row.mandatory !== false,
        deviceName: type?.name || '',
      });
    }
    res.json({ data: enriched });
  }),
);

router.get(
  '/device-booking/availability/calendar',
  requireClientOneSession,
  requireFeature('deviceBooking'),
  asyncHandler(async (req, res) => {
    const { getTypeAvailabilityCalendar } = await import(
      '../deviceBooking/deviceBooking.availability.js'
    );
    const geo = await resolveClientOneBookingGeoContext(req, {
      campCityId: req.query.campCityId || null,
      campDistrictId: req.query.campDistrictId || null,
    });
    const data = await getTypeAvailabilityCalendar({
      clientId: req.clientOne.access.clientId,
      deviceMasterId: req.query.deviceMasterId,
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
      ...geo,
    });
    res.json({ data });
  }),
);

router.post(
  '/device-booking/holds',
  requireClientOneSession,
  requireFeature('deviceBooking'),
  asyncHandler(async (req, res) => {
    assertCanBookCamps(req.clientOne.access, req.clientOne.member);
    const { createSoftLockHold } = await import('../deviceBooking/deviceBooking.allocate.js');
    const { assertAdvanceBookingAllowed } = await import('../campOps/campAdvanceBooking.js');
    const { bookingNoticeHours } = await loadClientOneBookingNotice(req);
    if (req.body?.campDate && req.body?.startTime) {
      assertAdvanceBookingAllowed({
        campDate: req.body.campDate,
        startTime: req.body.startTime,
      }, new Date(), { requiredHours: bookingNoticeHours });
    }
    const { listProgrammeDeviceRequirements } = await import(
      '../deviceSchedule/clientMapping.js'
    );
    const geo = await resolveClientOneBookingGeoContext(req, {
      campCityId: req.body?.campCityId || null,
      campDistrictId: req.body?.campDistrictId || null,
    });

    let requirements = Array.isArray(req.body?.requirements) ? req.body.requirements : null;
    if (!requirements?.length) {
      const rows = await listProgrammeDeviceRequirements(req.clientOne.access.clientMasterId);
      requirements = (rows || []).map((row) => ({
        deviceMasterId: String(row.deviceMasterId),
        quantity: Math.max(1, Number(row.qty) || 1),
      }));
    }
    if (!requirements.length) {
      throw new AppError(
        'No programme device requirements configured. Ask Tylo ops to set type + qty on Program Config.',
        400,
        'NO_REQUIREMENTS',
      );
    }

    const data = await createSoftLockHold({
      clientId: req.clientOne.access.clientId,
      campDate: req.body?.campDate,
      startTime: req.body?.startTime,
      endTime: req.body?.endTime,
      requirements,
      holderId: req.clientOne.member?._id || req.clientOne.access?._id || null,
      ...geo,
    });
    await writeAudit({
      action: 'CLIENT_ONE.DEVICE_BOOKING_HOLD',
      entityType: 'DeviceBookingHold',
      entityId: data.softLockToken,
      after: {
        campDate: data.campDate,
        reservationCount: data.reservations?.length || 0,
      },
      source: 'UI',
      actorType: 'USER',
      actorEmail: req.clientOne.member?._id
        ? `client-one-member:${req.clientOne.member._id}`
        : `client-one:${req.clientOne.access.accessId}`,
      ip: req.ip,
      requestId: req.requestId,
    });
    res.status(201).json({ data });
  }),
);

router.post(
  '/device-booking/holds/:token/confirm',
  requireClientOneSession,
  requireFeature('deviceBooking'),
  asyncHandler(async (req, res) => {
    assertCanBookCamps(req.clientOne.access, req.clientOne.member);
    const { confirmHoldAsCamp } = await import('../deviceBooking/deviceBooking.campBridge.js');
    const { bookingNoticeHours } = await loadClientOneBookingNotice(req);
    const data = await confirmHoldAsCamp({
      softLockToken: req.params.token,
      bookingNoticeHours,
      camp: {
        clientId: req.clientOne.access.clientId,
        clientMasterId: req.clientOne.access.clientMasterId,
        campDate: req.body?.campDate,
        startTime: req.body?.startTime,
        endTime: req.body?.endTime,
        cityId: req.body?.cityId || req.body?.campCityId,
        city: req.body?.city,
        state: req.body?.state,
        stateId: req.body?.stateId,
        district: req.body?.district,
        districtId: req.body?.districtId,
        zone: req.body?.zone,
        pincode: req.body?.pincode || req.body?.pinCode,
        campAddress: req.body?.campAddress,
        googlePlaceId: req.body?.googlePlaceId,
        latitude: req.body?.latitude,
        longitude: req.body?.longitude,
        addressManualEntry: req.body?.addressManualEntry,
        doctorName: req.body?.doctorName,
        doctorCode: req.body?.doctorCode,
        speciality: req.body?.speciality,
        contactPersonLevel: req.body?.contactPersonLevel,
        fieldPersonName: req.body?.fieldPersonName || req.body?.contactPersonName,
        fieldPersonPhone: req.body?.fieldPersonPhone || req.body?.contactPersonPhone,
        contactPersons: req.body?.contactPersons,
        hq: req.body?.hq,
        expectedPatients: req.body?.expectedPatients,
        campaignType: req.clientOne.access.programName,
        campaignName: normalizeCampName(req.clientOne.access.campName || 'BMD'),
        campName: normalizeCampName(req.clientOne.access.campName || 'BMD'),
        remarks: req.body?.remarks,
      },
      actor: {
        _id: req.clientOne.member?._id || null,
        email: req.clientOne.member?._id
          ? `client-one-member:${req.clientOne.member._id}`
          : `client-one:${req.clientOne.access.accessId}`,
        clientOneRaisedByMemberId: req.clientOne.member?._id
          ? String(req.clientOne.member._id)
          : null,
      },
      requestId: req.requestId,
    });
    await writeAudit({
      action: 'CLIENT_ONE.DEVICE_BOOKING_CONFIRM',
      entityType: 'CampOpsCamp',
      entityId: data.camp?.id,
      after: {
        campId: data.camp?.campId,
        softLockToken: data.hold?.softLockToken,
      },
      source: 'UI',
      actorType: 'USER',
      actorEmail: req.clientOne.member?._id
        ? `client-one-member:${req.clientOne.member._id}`
        : `client-one:${req.clientOne.access.accessId}`,
      ip: req.ip,
      requestId: req.requestId,
    });
    res.json({ data });
  }),
);

router.delete(
  '/device-booking/holds/:token',
  requireClientOneSession,
  requireFeature('deviceBooking'),
  asyncHandler(async (req, res) => {
    const { releaseSoftLockHold } = await import('../deviceBooking/deviceBooking.allocate.js');
    const data = await releaseSoftLockHold({
      softLockToken: req.params.token,
      reason: req.body?.reason || 'Client released soft lock',
    });
    res.json({ data });
  }),
);

router.get(
  '/clinic-insights/today',
  requireClientOneSession,
  requireFeature('clinicInsights'),
  asyncHandler(async (req, res) => {
    const { buildClientOneClinicInsights } = await import('./clientOne.clinicInsights.js');
    const data = await buildClientOneClinicInsights(
      {
        access: req.clientOne.access,
        member: req.clientOne.member || null,
        isPreview: Boolean(req.clientOne.isPreview),
      },
      {
        filters: {
          city: String(req.query.city || '').trim(),
          hcw: String(req.query.hcw || req.query.hcwName || '').trim(),
          attendance: String(req.query.attendance || req.query.attendanceStatus || '').trim(),
          selfie: String(req.query.selfie || req.query.selfieStatus || '').trim(),
        },
      },
    );
    res.set('Cache-Control', 'private, max-age=20');
    res.json({ data });
  }),
);

export default router;
