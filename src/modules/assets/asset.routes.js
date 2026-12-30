import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { authenticate, requirePermission, hasPermission } from '../../middleware/auth.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { applyLinkedSearch, linkedTo } from '../../utils/textSearch.js';
import { PERMISSIONS } from '../../config/constants.js';
import { env } from '../../config/env.js';
import { Asset } from './asset.model.js';
import { AssetEvent } from './assetEvent.model.js';
import { createAsset, transitionAsset } from './asset.service.js';
import {
  REPAIR_KEYS,
  agreementStatusPatch,
  bookingsDuringRepair,
  isUnderRepairsStatus,
  readRepairReturnDate,
  repairClearedPatch,
  repairStartPatch,
} from './assetRepair.js';
import { AssetRequest } from '../assetRequests/assetRequest.model.js';
import { notifyRmAssetChanged } from '../users/rmNotify.js';
import { assertSerialNumberAvailable } from './serialNumber.js';
import { DeviceMaster } from '../devices/device.model.js';
import { LogisticsProduct } from '../logistics/logistics.model.js';
import { productMasterAssetName, productPurchaseCost } from '../logistics/productMasterLabel.js';
import { Contact } from '../contacts/contact.model.js';
import { findPerson } from '../contacts/contactWorkers.js';
import {
  Agreement,
  AgreementAsset,
  AgreementDocument,
  AgreementActivity,
} from '../agreements/agreement.model.js';
import { nextAgreementNumber } from '../agreements/agreementNumbering.js';
import { normalizeDocumentType } from '../templates/documentTypes.js';
import { writeAudit } from '../../utils/audit.js';
import { formatDate } from '../../utils/dateFormat.js';
import { sendExcel } from '../../utils/excelExport.js';
import { assertValidPhoneOrEmail } from '../../utils/identityNormalize.js';
import {
  OWNERSHIP_TYPE_OPTIONS,
  AGREEMENT_STATUS_OPTIONS,
  DEVICE_CUSTODY_OPTIONS,
  normalizeAgreementStatus,
  normalizeDeviceCustody,
  normalizeAssetType,
  formatOwnershipType,
  normalizeCustodianState,
  custodyRequiresCustodianContact,
  contactMatchesCustody,
  custodyContactTypeError,
  isAgreementSignedStatus,
} from '../devices/device.constants.js';
import {
  agreementDocumentHasContent,
  assertCanSetAgreementSigned,
  ensureAgreementSignedReconciled,
} from './assetAgreementDocument.js';
import { findContactForCustodian } from '../contacts/contactIdentity.js';
import { buildAssetPlaceholderSnapshot } from './assetPlaceholderSnapshot.js';
import { uploadDir } from '../../config/paths.js';
import { requireSafeUploads, UPLOAD_RULES } from '../../utils/rejectUnsafeUpload.js';
import { createUploadStorage } from '../../storage/createUploadStorage.js';
import { ensureUploadCommit } from '../../storage/uploadLifecycle.js';

const agreementUploadRoot = uploadDir('agreements');

/** Asset fields that describe the person holding it. */
const CUSTODIAN_KEYS = [
  'contactId',
  'hcwId',
  'hcwBusinessId',
  'custodianName',
  'custodianContact',
  'custodianCity',
  'custodianState',
];

const agreementUpload = multer({
  storage: createUploadStorage({
    destination: (_req, _file, cb) => cb(null, agreementUploadRoot),
  }),
  limits: { fileSize: env.uploadMaxBytes },
  fileFilter: (_req, file, cb) => {
    const ok =
      file.mimetype === 'application/pdf' ||
      String(file.originalname || '')
        .toLowerCase()
        .endsWith('.pdf') ||
      file.mimetype === 'application/msword' ||
      file.mimetype ===
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (!ok) return cb(new Error('Upload a PDF or Word document'));
    cb(null, true);
  },
});

const router = Router();
router.use(authenticate);

const canManageDocs = requirePermission(
  PERMISSIONS.AGREEMENTS_WRITE,
  PERMISSIONS.DOCUMENTS_WRITE,
  PERMISSIONS.ASSETS_WRITE
);

router.get(
  '/meta',
  requirePermission(
    PERMISSIONS.ASSETS_READ,
    PERMISSIONS.AGREEMENTS_READ,
    PERMISSIONS.AGREEMENTS_WRITE
  ),
  asyncHandler(async (_req, res) => {
    const { buildAssetsMeta } = await import('./assets.meta.js');
    res.json({ data: buildAssetsMeta() });
  })
);

const PURCHASE_RE = /^(0[1-9]|1[0-2])\/\d{4}$/;

function normalizePurchaseMonth(raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  if (PURCHASE_RE.test(v)) return v;
  const loose = /^(0?[1-9]|1[0-2])\/(\d{4})$/.exec(v);
  if (loose) return `${String(loose[1]).padStart(2, '0')}/${loose[2]}`;
  const iso = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(v);
  if (iso) return `${iso[2]}/${iso[1]}`;
  return null;
}

function purchaseMonthToDate(mmYyyy) {
  if (!mmYyyy || !PURCHASE_RE.test(mmYyyy)) return null;
  const [mm, yyyy] = mmYyyy.split('/');
  return `${yyyy}-${mm}-01`;
}

function stripValue(asset, req) {
  const obj = asset.toObject ? asset.toObject() : { ...asset };
  if (!hasPermission(req, PERMISSIONS.ASSETS_VIEW_VALUE)) delete obj.deviceValue;
  return obj;
}

/** What Document One needs to link a device. The full register needs Asset One access. */
const LINK_FIELDS = [
  '_id', 'assetTag', 'serialNumber', 'deviceNameSnapshot', 'name', 'productType', 'status', 'activeAgreementId',
];
function forLinking(asset) {
  return {
    ...Object.fromEntries(LINK_FIELDS.map((field) => [field, asset[field]])),
    deviceMasterId: asset.deviceMasterId?.name ? { _id: asset.deviceMasterId._id, name: asset.deviceMasterId.name } : null,
  };
}

router.get(
  '/',
  requirePermission(
    PERMISSIONS.ASSETS_READ,
    PERMISSIONS.AGREEMENTS_READ,
    PERMISSIONS.AGREEMENTS_WRITE
  ),
  asyncHandler(async (req, res) => {
    // Heal legacy Agreement Signed rows that have no Actions document.
    try {
      await ensureAgreementSignedReconciled();
    } catch {
      /* list still works if reconcile fails */
    }
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = { isDeleted: false };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.agreementStatus) filter.agreementStatus = req.query.agreementStatus;
    if (req.query.custody) filter.custody = req.query.custody;
    if (req.query.hcwId) filter.hcwId = req.query.hcwId;
    if (req.query.contactId) filter.contactId = req.query.contactId;
    if (req.query.productType) {
      const want = String(req.query.productType).trim();
      if (want === 'Medical Device') {
        // Legacy rows without productType count as Medical Device
        filter.$and = [
          ...(filter.$and || []),
          {
            $or: [
              { productType: 'Medical Device' },
              { productType: { $exists: false } },
              { productType: null },
              { productType: '' },
            ],
          },
        ];
      } else {
        filter.productType = want;
      }
    }
    if (req.query.q) {
      await applyLinkedSearch(
        filter,
        req.query.q,
        [
          'serialNumber', 'assetTag', 'deviceNameSnapshot', 'hcwBusinessId', 'location.city',
          'custody', 'agreementStatus', 'custodianName', 'custodianCity',
        ],
        async (regex) => {
          const [contacts, products] = await Promise.all([
            Contact.find({
              isDeleted: false,
              $or: [{ name: regex }, { city: regex }, { email: regex }, { contact: regex }],
            }),
            LogisticsProduct.find({
              isDeleted: false,
              $or: [{ model: regex }, { brand: regex }, { manufacturer: regex }, { name: regex }],
            }),
          ]);
          return [...linkedTo('contactId', contacts), ...linkedTo('productId', products)];
        },
      );
    }

    // Document One pickers: hide assets locked by a signed agreement until terminated.
    const availableFlag = String(req.query.availableForAgreement || '').toLowerCase();
    if (availableFlag === '1' || availableFlag === 'true') {
      const lockedLinks = await AgreementAsset.find({ isActive: true });
      const agreementIds = [
        ...new Set(lockedLinks.map((l) => String(l.agreementId || '')).filter(Boolean)),
      ];
      const signedAgreements = agreementIds.length
        ? await Agreement.find({
            _id: { $in: agreementIds },
            isDeleted: false,
            status: { $in: ['COMPLETED', 'ACTIVE'] },
          })
        : [];
      const signedIdSet = new Set(signedAgreements.map((a) => String(a._id)));
      const lockedAssetIds = lockedLinks
        .filter((l) => signedIdSet.has(String(l.agreementId)))
        .map((l) => l.assetId)
        .filter(Boolean);
      filter.$and = [
        ...(filter.$and || []),
        {
          $or: [{ activeAgreementId: null }, { activeAgreementId: { $exists: false } }],
        },
        ...(lockedAssetIds.length ? [{ _id: { $nin: lockedAssetIds } }] : []),
      ];
    }

    const [rows, total] = await Promise.all([
      Asset.find(filter)
        .populate('deviceMasterId', 'name assetType cost purchaseMonth description productId')
        .populate('hcwId', 'hcwId name contact city')
        .populate('contactId', 'name email city state contact resourceType profession')
        .sort(sort)
        .skip(skip)
        .limit(limit),
      Asset.countDocuments(filter),
    ]);
    const canSeeRegister = hasPermission(req, PERMISSIONS.ASSETS_READ);
    res.json(paginated(rows.map((a) => (canSeeRegister ? stripValue(a, req) : forLinking(a))), total, page, limit));
  })
);

router.get(
  '/export',
  requirePermission(PERMISSIONS.ASSETS_READ),
  asyncHandler(async (req, res) => {
    const rows = await Asset.find({ isDeleted: false })
      .populate('deviceMasterId', 'name assetType cost purchaseMonth description productId')
      .populate('contactId', 'name email city state contact')
      .populate('hcwId', 'name contact city')
      .sort('-createdAt');

    const showValue = hasPermission(req, PERMISSIONS.ASSETS_VIEW_VALUE);
    const headers = [
      'Asset Name',
      'Ownership Type',
      'Serial Number',
      'Asset Tag',
      'Status',
      'Asset Status',
      'Asset Custody',
      'Custodian Name',
      'Custodian Contact',
      'Custodian City',
      'Custodian State',
      ...(showValue ? ['Asset Value'] : []),
      'Purchase (MM/YYYY)',
      'Description',
    ];

    sendExcel(
      res,
      'Asset_Inventory.xlsx',
      headers,
      rows.map((a) => {
        const contact = a.contactId;
        const hcw = a.hcwId;
        const custodianName =
          a.custodianName || contact?.name || hcw?.name || '';
        const custodianContact =
          a.custodianContact || contact?.contact || contact?.email || hcw?.contact || '';
        const city = a.location?.city || contact?.city || hcw?.city || a.custodianCity || '';
        const state = a.location?.state || contact?.state || a.custodianState || '';
        const deviceName =
          a.deviceNameSnapshot || a.deviceMasterId?.name || '';
        const cols = [
          deviceName,
          formatOwnershipType(a.assetType || a.deviceMasterId?.assetType || ''),
          a.serialNumber,
          a.assetTag,
          a.status,
          a.agreementStatus,
          a.custody,
          custodianName,
          custodianContact,
          city,
          state,
        ];
        if (showValue) cols.push(a.deviceValue ?? a.deviceMasterId?.cost);
        cols.push(
          a.addedMonth || a.deviceMasterId?.purchaseMonth || '',
          a.remarks || a.deviceMasterId?.description || ''
        );
        return cols;
      }),
      { sheetName: 'Inventory' }
    );
  })
);

router.get(
  '/by-qr/:code',
  requirePermission(PERMISSIONS.ASSETS_READ),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ qrCode: req.params.code, isDeleted: false })
      .populate('deviceMasterId')
      .populate('hcwId');
    if (!asset) throw new AppError('Asset not found for QR', 404);
    res.json({ data: stripValue(asset, req) });
  })
);

router.get(
  '/:id/documents',
  requirePermission(PERMISSIONS.ASSETS_READ),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ _id: req.params.id, isDeleted: false });
    if (!asset) throw new AppError('Asset not found', 404);

    const links = await AgreementAsset.find({ assetId: asset._id });
    const agreementIds = new Set(
      links.map((l) => String(l.agreementId)).filter(Boolean)
    );
    if (asset.activeAgreementId) agreementIds.add(String(asset.activeAgreementId));

    const items = [];
    for (const agreementId of agreementIds) {
      const agreement = await Agreement.findOne({ _id: agreementId, isDeleted: false });
      if (!agreement) continue;
      const documents = await AgreementDocument.find({
        agreementId: agreement._id,
        isDeleted: false,
      }).sort('-createdAt');
      items.push({
        _id: agreement._id,
        agreementNumber: agreement.agreementNumber,
        title: agreement.title,
        status: agreement.status,
        type: agreement.type,
        partyName: agreement.partyName,
        startDate: agreement.startDate,
        endDate: agreement.endDate,
        completedAt: agreement.completedAt,
        documentSource: agreement.documentSource,
        isActiveLink: links.some(
          (l) => String(l.agreementId) === String(agreement._id) && l.isActive !== false
        ),
        documents: documents.map((d) => ({
          _id: d._id,
          fileName: d.name || d.fileName,
          name: d.name || d.fileName,
          mimeType: d.contentType || d.mimeType,
          contentType: d.contentType || d.mimeType,
          kind: d.docKind || d.kind,
          docKind: d.docKind || d.kind,
          version: d.version || 1,
          isPrimary: Boolean(d.isPrimary),
          sizeBytes: d.sizeBytes || 0,
          createdAt: d.createdAt,
          hasFile: agreementDocumentHasContent(d),
        })),
      });
    }

    items.sort((a, b) => {
      const ta = a.completedAt || a.startDate || '';
      const tb = b.completedAt || b.startDate || '';
      return String(tb).localeCompare(String(ta));
    });

    res.json({ data: items });
  })
);

/** Upload a signed agreement for this asset (creates envelope + link if needed). */
router.post(
  '/:id/documents',
  canManageDocs,
  agreementUpload.single('file'),
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.office),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ _id: req.params.id, isDeleted: false });
    if (!asset) throw new AppError('Asset not found', 404);
    if (!req.file) throw new AppError('Choose a signed agreement file to upload', 400, 'VALIDATION_ERROR');

    const title =
      String(req.body.title || '').trim() ||
      `Signed agreement: ${asset.deviceNameSnapshot || asset.assetTag || asset.serialNumber || 'asset'}`;

    const agreementType =
      normalizeDocumentType(req.body.type || req.body.documentType) || 'LEASE';
    const agreement = await Agreement.create({
      agreementNumber: await nextAgreementNumber(agreementType),
      title,
      status: 'COMPLETED',
      type: agreementType,
      documentSource: 'UPLOAD',
      signingType: 'NON_SIGNING',
      partyName: asset.custodianName || '',
      partyContact: asset.custodianContact || '',
      partyCity: asset.custodianCity || asset.location?.city || '',
      partyState: asset.custodianState || asset.location?.state || '',
      contactId: asset.contactId || null,
      completedAt: new Date().toISOString(),
      startDate: new Date().toISOString().slice(0, 10),
      termsSummary: 'Uploaded signed agreement from Asset Registry',
    });

    await AgreementAsset.create({
      agreementId: agreement._id,
      assetId: asset._id,
      isActive: true,
      linkedAt: new Date().toISOString(),
    });

    const doc = await AgreementDocument.create({
      agreementId: agreement._id,
      name: req.file.originalname,
      docKind: 'CONTRACT',
      contentType: req.file.mimetype,
      sizeBytes: req.file.size,
      storageKey: req.file.filename,
      version: 1,
      isPrimary: true,
      uploadedBy: req.user._id,
    });

    asset.activeAgreementId = agreement._id;
    Object.assign(
      asset,
      agreementStatusPatch(asset, normalizeAgreementStatus('Agreement Signed') || 'Agreement Signed')
    );
    await asset.save();

    await AgreementActivity.create({
      agreementId: agreement._id,
      at: new Date().toISOString(),
      actorId: req.user._id,
      actorName: req.user.fullName,
      actorEmail: req.user.email,
      action: 'DOCUMENT_UPLOADED',
      message: `Signed agreement uploaded from Asset Registry: ${doc.name}`,
    });

    await AssetEvent.create({
      assetId: asset._id,
      at: new Date().toISOString(),
      type: 'AGREEMENT_UPLOADED',
      message: `Signed agreement ${agreement.agreementNumber} uploaded`,
      actorId: req.user._id,
    });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET.AGREEMENT_UPLOAD',
      entityType: 'Asset',
      entityId: asset._id,
      after: { agreementId: agreement._id, documentId: doc._id },
      requestId: req.requestId,
    });

    res.status(201).json({
      data: {
        agreement,
        document: doc,
      },
    });
  })
);

/**
 * Replace the primary signed file on a linked agreement.
 * Previous files are kept (not deleted) for future reference.
 */
router.post(
  '/:id/documents/:agreementId/replace',
  canManageDocs,
  agreementUpload.single('file'),
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.office),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ _id: req.params.id, isDeleted: false });
    if (!asset) throw new AppError('Asset not found', 404);
    if (!req.file) throw new AppError('Choose a file to replace the agreement', 400, 'VALIDATION_ERROR');

    const link = await AgreementAsset.findOne({
      assetId: asset._id,
      agreementId: req.params.agreementId,
    });
    const isActiveAgreement = String(asset.activeAgreementId || '') === String(req.params.agreementId);
    if (!link && !isActiveAgreement) {
      throw new AppError('Agreement is not linked to this asset', 404);
    }

    const agreement = await Agreement.findOne({
      _id: req.params.agreementId,
      isDeleted: false,
    });
    if (!agreement) throw new AppError('Agreement not found', 404);

    const existing = await AgreementDocument.find({
      agreementId: agreement._id,
      isDeleted: false,
    });
    const maxVersion = existing.reduce((m, d) => Math.max(m, Number(d.version) || 1), 0);

    for (const d of existing) {
      if (d.isPrimary) {
        d.isPrimary = false;
        d.docKind = d.docKind === 'CONTRACT' ? 'ATTACHMENT' : d.docKind;
        await d.save();
      }
    }

    const doc = await AgreementDocument.create({
      agreementId: agreement._id,
      name: req.file.originalname,
      docKind: 'CONTRACT',
      contentType: req.file.mimetype,
      sizeBytes: req.file.size,
      storageKey: req.file.filename,
      version: maxVersion + 1,
      isPrimary: true,
      uploadedBy: req.user._id,
      replacedPrevious: true,
    });

    if (req.body.title?.trim()) {
      agreement.title = req.body.title.trim();
    }
    if (!['COMPLETED', 'ACTIVE'].includes(agreement.status)) {
      agreement.status = 'COMPLETED';
      agreement.completedAt = agreement.completedAt || new Date().toISOString();
    }
    await agreement.save();

    asset.activeAgreementId = agreement._id;
    Object.assign(
      asset,
      agreementStatusPatch(asset, normalizeAgreementStatus('Agreement Signed') || 'Agreement Signed')
    );
    await asset.save();

    await AgreementActivity.create({
      agreementId: agreement._id,
      at: new Date().toISOString(),
      actorId: req.user._id,
      actorName: req.user.fullName,
      actorEmail: req.user.email,
      action: 'DOCUMENT_REPLACED',
      message: `Replaced signed agreement with ${doc.name} (v${doc.version}); prior files kept`,
    });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET.AGREEMENT_REPLACE',
      entityType: 'Asset',
      entityId: asset._id,
      after: { agreementId: agreement._id, documentId: doc._id, version: doc.version },
      requestId: req.requestId,
    });

    res.status(201).json({ data: { agreement, document: doc } });
  })
);

router.get(
  '/:id/placeholder-snapshot',
  requirePermission(
    PERMISSIONS.ASSETS_READ,
    PERMISSIONS.AGREEMENTS_READ,
    PERMISSIONS.AGREEMENTS_WRITE
  ),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ _id: req.params.id, isDeleted: false })
      .populate('deviceMasterId', 'name productId')
      .populate('contactId', 'name email city state contact');
    if (!asset) throw new AppError('Asset not found', 404);
    const snapshot = await buildAssetPlaceholderSnapshot(asset);
    res.json({ data: snapshot });
  })
);

router.get(
  '/:id',
  requirePermission(PERMISSIONS.ASSETS_READ),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ _id: req.params.id, isDeleted: false })
      .populate('deviceMasterId')
      .populate('hcwId')
      .populate('contactId')
      .populate('activeAgreementId')
      .populate('createdBy', 'fullName email')
      .populate('updatedBy', 'fullName email');
    if (!asset) throw new AppError('Asset not found', 404);
    res.json({ data: stripValue(asset, req) });
  })
);

/** Bookings that staff need to cover with another machine while this one is away. */
router.get(
  '/:id/repair-bookings',
  requirePermission(PERMISSIONS.ASSETS_READ),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ _id: req.params.id, isDeleted: false });
    if (!asset) throw new AppError('Asset not found', 404);
    const returnDate = String(req.query.returnDate || asset.repairExpectedReturn || '').trim();
    if (returnDate && !/^\d{4}-\d{2}-\d{2}$/.test(returnDate)) {
      throw new AppError('returnDate must be YYYY-MM-DD', 400, 'VALIDATION_ERROR');
    }
    res.json({ data: await bookingsDuringRepair(asset._id, returnDate) });
  })
);

router.get(
  '/:id/timeline',
  requirePermission(PERMISSIONS.ASSETS_READ),
  asyncHandler(async (req, res) => {
    const events = await AssetEvent.find({ assetId: req.params.id })
      .sort({ at: -1 })
      .limit(200)
      .populate('actorId', 'fullName email');
    const asset = await Asset.findOne({ _id: req.params.id, isDeleted: false })
      .populate('createdBy', 'fullName email')
      .select('createdBy');
    const creator =
      asset?.createdBy && typeof asset.createdBy === 'object'
        ? asset.createdBy.fullName || asset.createdBy.email
        : '';
    const data = (events || []).map((ev) => {
      const row = typeof ev?.toObject === 'function' ? ev.toObject() : { ...ev };
      const actor = row.actorId && typeof row.actorId === 'object' ? row.actorId : null;
      if (!row.actorName && actor) {
        row.actorName = actor.fullName || actor.email || undefined;
      }
      if (!row.actorEmail && actor?.email) {
        row.actorEmail = actor.email;
      }
      const reason = String(row.reason || row.message || '').toLowerCase();
      const isCreate =
        row.eventType === 'ASSET_CREATED' ||
        reason.includes('asset created') ||
        reason.includes('asset registered');
      if (!row.actorName && isCreate && creator) {
        row.actorName = creator;
      }
      return row;
    });
    res.json({ data });
  })
);

router.post(
  '/',
  requirePermission(PERMISSIONS.ASSETS_WRITE),
  asyncHandler(async (req, res) => {
    const device = await DeviceMaster.findOne({ _id: req.body.deviceMasterId, isDeleted: false });
    if (!device) throw new AppError('Linked asset register record required', 400, 'VALIDATION_ERROR');
    const asset = await createAsset(
      {
        ...req.body,
        deviceNameSnapshot: req.body.deviceNameSnapshot || device.name,
        status: req.body.status || 'Available',
      },
      req.user
    );
    res.status(201).json({ data: stripValue(asset, req) });
  })
);

router.patch(
  '/:id',
  requirePermission(PERMISSIONS.ASSETS_WRITE),
  asyncHandler(async (req, res) => {
    const asset = await Asset.findOne({ _id: req.params.id, isDeleted: false });
    if (!asset) throw new AppError('Asset not found', 404);
    const previousAgreementStatus = asset.agreementStatus;
    const previousSerial = asset.serialNumber;
    const previousCustody = asset.custody;
    const previousContactId = asset.contactId ? String(asset.contactId) : '';
    const previousLocation = asset.location || null;

    const masterPatch = {};

    if (req.body.productId != null) {
      const productId = String(req.body.productId || '').trim();
      if (productId) {
        const product = await LogisticsProduct.findOne({ _id: productId, isDeleted: false });
        if (!product) {
          throw new AppError('Selected product was not found in Product Master', 400, 'VALIDATION_ERROR');
        }
        masterPatch.productId = productId;
        const resolvedName = productMasterAssetName(product);
        if (resolvedName) {
          asset.deviceNameSnapshot = resolvedName;
          masterPatch.name = resolvedName;
        }
        const providedCost =
          req.body.cost != null || req.body.deviceValue != null || req.body.assetValue != null
            ? Number(req.body.deviceValue ?? req.body.cost ?? req.body.assetValue)
            : null;
        if (providedCost != null && Number.isFinite(providedCost) && providedCost >= 0) {
          asset.deviceValue = providedCost;
          masterPatch.cost = providedCost;
        } else {
          const cost = productPurchaseCost(product);
          asset.deviceValue = cost;
          masterPatch.cost = cost;
        }
      } else {
        masterPatch.productId = null;
      }
    }

    if (req.body.deviceNameSnapshot != null || req.body.name != null) {
      const name = String(req.body.deviceNameSnapshot ?? req.body.name).trim();
      if (!name) throw new AppError('Asset Name is required', 400, 'VALIDATION_ERROR');
      asset.deviceNameSnapshot = name;
      masterPatch.name = name;
    }

    if (req.body.assetType != null) {
      const assetType = normalizeAssetType(req.body.assetType);
      if (!assetType) {
        throw new AppError(
          `Ownership Type must be one of: ${OWNERSHIP_TYPE_OPTIONS.join(', ')}`,
          400,
          'VALIDATION_ERROR'
        );
      }
      asset.assetType = assetType;
      masterPatch.assetType = assetType;
    }

    if (req.body.productType != null) {
      const productType = String(req.body.productType).trim();
      const allowed = ['Medical Device', 'Non-Medical Device'];
      if (!allowed.includes(productType)) {
        throw new AppError(
          `Product type for the asset register must be one of: ${allowed.join(', ')}`,
          400,
          'VALIDATION_ERROR'
        );
      }
      asset.productType = productType;
    }

    if (req.body.serialNumber != null) {
      const serialNumber = await assertSerialNumberAvailable(req.body.serialNumber, {
        excludeAssetId: asset._id,
        excludeDeviceMasterId: asset.deviceMasterId || null,
      });
      asset.serialNumber = serialNumber;
      masterPatch.serialNumber = serialNumber;
    }

    if (
      req.body.deviceValue != null ||
      req.body.cost != null ||
      req.body.assetValue != null
    ) {
      const cost = Number(req.body.deviceValue ?? req.body.cost ?? req.body.assetValue);
      if (!Number.isFinite(cost) || cost < 0) {
        throw new AppError('Asset Value must be a valid non-negative number', 400, 'VALIDATION_ERROR');
      }
      asset.deviceValue = cost;
      masterPatch.cost = cost;
    }

    if (req.body.purchaseMonth != null || req.body.addedMonth != null) {
      const purchaseMonth = normalizePurchaseMonth(req.body.purchaseMonth ?? req.body.addedMonth);
      if (!purchaseMonth) {
        throw new AppError('Purchase month must be MM/YYYY', 400, 'VALIDATION_ERROR');
      }
      asset.addedMonth = purchaseMonth;
      asset.purchaseDate = purchaseMonthToDate(purchaseMonth);
      masterPatch.purchaseMonth = purchaseMonth;
    }

    if (req.body.remarks != null || req.body.description != null) {
      const description = String(req.body.remarks ?? req.body.description).trim() || null;
      asset.remarks = description || undefined;
      masterPatch.description = description;
    }

    if (req.body.agreementStatus != null || req.body.assetStatus != null) {
      const normalized = normalizeAgreementStatus(
        req.body.agreementStatus ?? req.body.assetStatus
      );
      if (req.body.agreementStatus || req.body.assetStatus) {
        if (!normalized) {
          throw new AppError(
            `Asset Status must be one of: ${AGREEMENT_STATUS_OPTIONS.join(', ')}`,
            400,
            'VALIDATION_ERROR'
          );
        }
      }
      if (isAgreementSignedStatus(normalized)) {
        await assertCanSetAgreementSigned(asset._id);
      }
      asset.agreementStatus = normalized || 'Not Initiated';
      masterPatch.agreementStatus = asset.agreementStatus;
    }

    // Going for repair needs a return date; coming back clears the repair details.
    const wasUnderRepair = isUnderRepairsStatus(previousAgreementStatus);
    const isNowUnderRepair = isUnderRepairsStatus(asset.agreementStatus);
    const previousReturnDate = asset.repairExpectedReturn || '';
    const sentReturnDate = req.body.repairExpectedReturn;
    const repairEnded = wasUnderRepair && !isNowUnderRepair;
    if (isNowUnderRepair && !wasUnderRepair) {
      Object.assign(
        asset,
        repairStartPatch(
          { ...asset, agreementStatus: previousAgreementStatus, repairExpectedReturn: '' },
          { returnDate: readRepairReturnDate(sentReturnDate) }
        )
      );
    } else if (
      isNowUnderRepair
      && sentReturnDate !== undefined
      && String(sentReturnDate || '').trim() !== previousReturnDate
    ) {
      asset.repairExpectedReturn = readRepairReturnDate(sentReturnDate);
    } else if (repairEnded) {
      const openRequest = asset.repairRequestId
        ? await AssetRequest.findOne({
            _id: asset.repairRequestId,
            isDeleted: false,
            status: { $in: ['REQUESTED', 'APPROVED'] },
          })
        : null;
      if (openRequest) {
        throw new AppError(
          `This asset has an open repair request (${openRequest.requestNumber}). Complete or cancel it in Request One first.`,
          409,
          'REPAIR_REQUEST_OPEN'
        );
      }
      Object.assign(asset, repairClearedPatch());
    }
    const returnDateChanged =
      isNowUnderRepair && String(asset.repairExpectedReturn || '') !== previousReturnDate;

    if (
      req.body.custody != null ||
      req.body.assetCustody != null ||
      req.body.deviceCustody != null
    ) {
      const custody = normalizeDeviceCustody(
        req.body.custody || req.body.assetCustody || req.body.deviceCustody
      );
      if (!custody) {
        throw new AppError(
          `Asset Custody must be one of: ${DEVICE_CUSTODY_OPTIONS.join(', ')}`,
          400,
          'VALIDATION_ERROR'
        );
      }
      asset.custody = custody;
      masterPatch.custody = custody;
    }

    // Tylo Office and Client / Rented have no person holding the asset, so moving there (or
    // removing the contact) drops the previous custodian. Details sent in this request are set below.
    const custodianReleased =
      !custodyRequiresCustodianContact(asset.custody)
      && (
        // Old labels such as "TCPL - HO" mean Tylo Office, so compare what they stand for
        (normalizeDeviceCustody(asset.custody) || asset.custody)
          !== (normalizeDeviceCustody(previousCustody) || previousCustody)
        || (req.body.contactId !== undefined && !req.body.contactId && Boolean(previousContactId))
      );
    let releasedCustodian = '';
    if (custodianReleased) {
      const contact = (await findPerson(previousContactId))
        || (previousContactId ? await Contact.findOne({ _id: previousContactId }) : null);
      releasedCustodian = [
        asset.custodianName || contact?.name,
        previousLocation?.city || contact?.city,
      ].filter(Boolean).join(', ');
      Object.assign(asset, {
        contactId: null,
        hcwId: null,
        hcwBusinessId: null,
        custodianName: '',
        custodianContact: '',
        custodianCity: '',
        custodianState: '',
        location: {},
      });
      Object.assign(masterPatch, {
        custodianName: '',
        custodianContact: '',
        custodianCity: '',
        custodianState: '',
      });
    }

    if (req.body.custodianName != null) {
      const custodianName = String(req.body.custodianName).trim();
      if (!custodianName) throw new AppError('Custodian Name is required', 400, 'VALIDATION_ERROR');
      asset.custodianName = custodianName;
      masterPatch.custodianName = custodianName;
    }

    if (req.body.custodianContact != null) {
      const custodianContact = String(req.body.custodianContact).trim();
      if (custodyRequiresCustodianContact(asset.custody)) {
        const contact = await findContactForCustodian(custodianContact, { requireMatch: true });
        asset.contactId = contact._id;
        asset.custodianName = contact.name || asset.custodianName;
        asset.custodianContact = contact.contact || contact.mobile || contact.email || custodianContact;
        masterPatch.custodianName = asset.custodianName;
        masterPatch.custodianContact = asset.custodianContact;
      } else {
        if (!custodianContact) {
          throw new AppError('Custodian Contact is required', 400, 'VALIDATION_ERROR');
        }
        assertValidPhoneOrEmail(custodianContact, 'Custodian Contact');
        asset.custodianContact = custodianContact;
        masterPatch.custodianContact = custodianContact;
      }
    }

    let loc = { ...(asset.location || {}) };
    let locChanged = false;
    if (req.body.custodianCity != null || req.body.city != null) {
      const city = String(req.body.custodianCity ?? req.body.city).trim();
      if (!city) throw new AppError('Custodian City is required', 400, 'VALIDATION_ERROR');
      loc.city = city;
      locChanged = true;
      masterPatch.custodianCity = city;
    }
    if (req.body.custodianState != null || req.body.state != null) {
      const custodianState = normalizeCustodianState(req.body.custodianState ?? req.body.state);
      if (!custodianState) {
        throw new AppError(
          'Custodian State must be a valid Indian state or union territory',
          400,
          'VALIDATION_ERROR'
        );
      }
      loc.state = custodianState;
      locChanged = true;
      masterPatch.custodianState = custodianState;
    }
    if (req.body.location !== undefined && typeof req.body.location === 'object') {
      loc = { ...loc, ...req.body.location };
      locChanged = true;
      if (req.body.location.city != null) masterPatch.custodianCity = String(req.body.location.city).trim();
      if (req.body.location.state != null) {
        const st = normalizeCustodianState(req.body.location.state);
        if (st) masterPatch.custodianState = st;
      }
    }
    if (locChanged) asset.location = loc;

    const allowed = ['quantity', 'warehouseCode', 'purchaseDate', 'warrantyEnd'];
    for (const key of allowed) {
      if (req.body[key] !== undefined) asset[key] = req.body[key];
    }

    if (req.body.contactId !== undefined) {
      if (!req.body.contactId) {
        asset.contactId = null;
      } else {
        const contact = await findPerson(req.body.contactId);
        if (!contact) throw new AppError('Contact not found in directory', 404);
        asset.contactId = contact._id;
        asset.hcwId = null;
        asset.hcwBusinessId = null;
        if (req.body.location === undefined && !locChanged && contact.city) {
          asset.location = { ...(asset.location || {}), city: contact.city };
        }
        if (!masterPatch.custodianName && contact.name) {
          asset.custodianName = contact.name;
          masterPatch.custodianName = contact.name;
        }
        if (!masterPatch.custodianContact && (contact.contact || contact.email)) {
          const cc = contact.contact || contact.email;
          asset.custodianContact = cc;
          masterPatch.custodianContact = cc;
        }
      }
    }

    const custodyTouched = (
      req.body.custody != null
      || req.body.assetCustody != null
      || req.body.deviceCustody != null
    );
    const contactTouched =
      custodianReleased || req.body.contactId !== undefined || req.body.custodianContact != null;
    const custodyChanged =
      custodyTouched && String(asset.custody || '') !== String(previousCustody || '');
    const nextContactId = asset.contactId ? String(asset.contactId) : '';
    const contactChanged = contactTouched && nextContactId !== previousContactId;
    if (
      custodyRequiresCustodianContact(asset.custody)
      && (custodyTouched || contactTouched)
    ) {
      if (!asset.contactId) {
        throw new AppError(
          'Custodian Contact is required when Asset Custody is Individual or Service Provider, and must match an existing Contact Directory record.',
          400,
          'VALIDATION_ERROR',
        );
      }
      if (custodyChanged || contactChanged) {
        const linked = await findPerson(asset.contactId);
        if (!linked) {
          throw new AppError('Custodian contact not found in Contact Directory', 400, 'VALIDATION_ERROR');
        }
        if (!contactMatchesCustody(linked, asset.custody)) {
          throw new AppError(custodyContactTypeError(asset.custody), 400, 'VALIDATION_ERROR');
        }
      }
    }

    asset.updatedBy = req.user._id;
    // Blank values are ignored on save unless named here
    await asset.save({
      clearKeys: [
        ...(custodianReleased ? CUSTODIAN_KEYS : []),
        ...(repairEnded ? REPAIR_KEYS : []),
      ],
    });
    if (returnDateChanged && asset.repairRequestId) {
      await AssetRequest.updateOne(
        { _id: asset.repairRequestId, isDeleted: false },
        { $set: { expectedDate: asset.repairExpectedReturn } }
      );
    }

    if (asset.deviceMasterId && Object.keys(masterPatch).length) {
      await DeviceMaster.findOneAndUpdate(
        { _id: asset.deviceMasterId, isDeleted: false },
        { $set: masterPatch }
      );
    }

    const nextContactIdAfterSave = asset.contactId ? String(asset.contactId) : '';
    const statusChanged =
      String(asset.agreementStatus || '') !== String(previousAgreementStatus || '');
    const serialChanged = String(asset.serialNumber || '') !== String(previousSerial || '');
    const auditBits = [];
    if (statusChanged) {
      auditBits.push(`Status: ${previousAgreementStatus || '—'} → ${asset.agreementStatus || '—'}`);
    }
    if (returnDateChanged) {
      auditBits.push(
        `Expected return date: ${previousReturnDate ? `${formatDate(previousReturnDate)} → ` : ''}${formatDate(asset.repairExpectedReturn)}`
      );
    }
    if (custodyChanged) {
      auditBits.push(`Custody: ${previousCustody || '—'} → ${asset.custody || '—'}`);
    }
    if (releasedCustodian) {
      auditBits.push(`Custodian removed: ${releasedCustodian}`);
    }
    if (contactChanged && nextContactId) {
      auditBits.push('Custodian contact updated');
    }
    if (serialChanged) {
      auditBits.push(`Serial: ${previousSerial || '—'} → ${asset.serialNumber || '—'}`);
    }
    if (Object.keys(masterPatch).length && !auditBits.length) {
      auditBits.push(`Updated: ${Object.keys(masterPatch).join(', ')}`);
    }
    if (statusChanged || custodyChanged) {
      try {
        await notifyRmAssetChanged({
          asset,
          actor: req.user,
          statusChanged,
          custodyChanged,
          fromStatus: previousAgreementStatus,
          toStatus: asset.agreementStatus,
          fromCustody: previousCustody,
          toCustody: asset.custody,
        });
      } catch (err) {
        console.warn('[rm] asset change notify failed:', err?.message || err);
      }
    }

    if (auditBits.length) {
      const eventType = custodyChanged || contactChanged ? 'CUSTODY_CHANGE' : 'FIELD_UPDATE';
      await AssetEvent.create({
        assetId: asset._id,
        at: new Date().toISOString(),
        eventType,
        fromStatus: statusChanged ? previousAgreementStatus || undefined : undefined,
        toStatus: statusChanged ? asset.agreementStatus || undefined : undefined,
        fromCustody: custodyChanged ? previousCustody || undefined : undefined,
        toCustody: custodyChanged ? asset.custody || undefined : undefined,
        fromContactId: contactChanged ? previousContactId || undefined : undefined,
        toContactId: contactChanged ? nextContactIdAfterSave || undefined : undefined,
        fromLocation: custodianReleased ? previousLocation || undefined : undefined,
        reason: auditBits.join('; '),
        actorId: req.user._id,
        actorName: req.user.fullName || req.user.email || undefined,
        actorEmail: req.user.email || undefined,
        actorType: 'USER',
      });
    }

    const populated = await Asset.findOne({ _id: asset._id, isDeleted: false })
      .populate('deviceMasterId', 'name assetType cost purchaseMonth description productId')
      .populate('contactId', 'name email city state contact resourceType profession');

    res.json({ data: stripValue(populated || asset, req) });
  })
);

router.post(
  '/:id/transitions',
  requirePermission(PERMISSIONS.ASSETS_TRANSITION),
  asyncHandler(async (req, res) => {
    const asset = await transitionAsset({
      assetId: req.params.id,
      toStatus: req.body.toStatus,
      reason: req.body.reason,
      contactId: req.body.contactId || req.body.hcwId,
      location: req.body.location,
      actor: req.user,
      requestId: req.requestId,
    });
    res.json({ data: stripValue(asset, req) });
  })
);

export default router;
