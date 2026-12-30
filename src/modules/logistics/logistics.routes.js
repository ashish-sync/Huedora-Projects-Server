import { assignPreservingExisting } from '../../store/dataIntegrity.js';
import { isRename, renameMasterWithLinks, renameSummary } from '../masters/masterRename.js';
import { Router } from 'express';
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import { fileURLToPath } from 'url';
import {
  authenticate,
  requirePermission,
  requireAdmin,
  requireDeleteAccess,
  userCanDeleteRecords,
} from '../../middleware/auth.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { applyLinkedSearch, applyTextSearch, linkedTo, searchWords } from '../../utils/textSearch.js';
import { PERMISSIONS, RAISE_REQUEST_PERMISSIONS } from '../../config/constants.js';
import { writeAudit } from '../../utils/audit.js';
import { env } from '../../config/env.js';
import { throwIfIdentityClash, assertValidEmail, assertValidPhone } from '../../utils/identityNormalize.js';
import { escapeRegex } from '../../utils/escapeRegex.js';
import { nextSequence } from '../../utils/counters.js';
import { toSignedUploadUrl } from '../files/file.routes.js';
import { AssetRequest } from '../assetRequests/assetRequest.model.js';
import {
  entryTypeForRequest,
  lineIdOf as requestLineId,
  moveDeviceAfterRto,
  nothingPacked,
  reopenRequestLines,
  waitsForAwb,
} from '../assetRequests/goodsFulfilment.js';
import { idsEqual } from '../../utils/entityIds.js';
import {
  LOCATION_LEVELS,
  IN_OUT_ENTRY_TYPES,
  IN_OUT_ENTRY_TYPE_ALIASES,
  IN_OUT_DEFAULT_PROCESS,
  IN_OUT_PROCESSES,
  IN_OUT_STATUSES,
  IN_OUT_MODES,
  IN_OUT_TRACKING_TYPES,
  IN_OUT_PRODUCT_TYPES,
  IN_OUT_PRODUCT_TYPE_ALIASES,
  INVENTORY_TYPES_BY_PRODUCT_TYPE,
  MEDICAL_DEVICE_CATEGORY_ALIASES,
  MEDICAL_DEVICE_PRODUCT_CATEGORIES,
  resolveInventoryTypeForProductType,
  PRODUCT_TYPE_CODE_PREFIX,
  PRODUCT_CODE_FORMAT,
  PRODUCT_INVENTORY_TYPES,
  PRODUCT_INVENTORY_TYPE_ALIASES,
  GST_RATE_PRESETS,
  PRODUCT_TRACKING_TYPE,
  PRODUCT_TRACKING_KINDS,
  PRODUCT_CATEGORY_DEFAULTS,
  PRODUCT_STATUS_OPTIONS,
  PRODUCT_REQUIRED_FIELDS,
  ENTRY_REQUIRED_FIELDS,
  DEFAULT_EXPENSE_CATEGORIES,
  ADJUSTMENT_TYPES,
  ADJUSTMENT_REASONS,
  DEVICE_CONDITIONS,
  INSPECTION_STATUSES,
  DOCUMENT_TYPES,
  DELIVERY_MODES,
  DELIVERY_MODE_ALIASES,
  COURIER_DELIVERY_MODES,
  PACKAGE_STATUSES,
  resolvePackageStatus,
  DEFAULT_WAREHOUSE_NAME,
  requiresShortExpiryApproval,
  SHORT_EXPIRY_APPROVAL_MONTHS,
  OUTWARD_DISPATCH_STATUSES,
  OUTWARD_OPEN_DISPATCH_STATUS,
  OUTWARD_TERMINAL_DISPATCH_STATUSES,
  OUTWARD_DELIVERY_OUTCOMES,
  OUTWARD_IN_PROGRESS_FILTER_VALUES,
  OUTWARD_PACKED_DISPATCH_STATUS,
  OUTWARD_POD_BOOKED_STATUS,
  GOODS_ISSUE_PIPELINE_STAGES,
  UOM_LEGACY_CODE_ALIASES,
} from './logistics.constants.js';
import {
  lotBatchKey,
  lotExpiryKey,
  lotSerialKey,
  stockLotIdentityKey,
  isUnbatchedLot,
} from './lotIdentity.js';
import {
  LogisticsWarehouse,
  LogisticsLocation,
  LogisticsSupplier,
  LogisticsTransporter,
  LogisticsCategory,
  LogisticsProduct,
  LogisticsUom,
  LogisticsStockStatus,
  LogisticsMovementType,
  LogisticsReasonCode,
  LogisticsExpenseCategory,
  LogisticsExpenseSubCategory,
  LogisticsExpenseType,
  LogisticsStockItem,
  LogisticsLedgerEntry,
  LogisticsInOutEntry,
  LogisticsUsageEntry,
} from './logistics.model.js';
import { buildDashboard } from './logistics.dashboard.js';
import { loadDashboardRows } from './logistics.dashboardRows.js';
import { listUsageMerged, syncUsageFromCamps } from './logistics.usage.js';
import { applyUsageInventoryEffect } from './logistics.usageInventory.js';
import { assertActiveMasterRef } from '../../utils/masterIntegrity.js';
import { assertEntityNotStale, readIdempotencyKey, beginIdempotentCreate } from '../../utils/mutationGuards.js';
import { attachMasterExcelRoutes } from '../../utils/masterExcel.js';
import { sendExcel } from '../../utils/excelExport.js';
import {
  PARTY_HEADERS,
  PARTY_IMPORT_COLUMNS,
  PARTY_SAMPLE_HEADERS,
  PARTY_SAMPLE_ROWS,
} from './parties.excel.js';
import {
  PRODUCT_EXPORT_HEADERS,
  PRODUCT_IMPORT_COLUMNS,
  PRODUCT_SAMPLE_HEADERS,
  PRODUCT_SAMPLE_ROWS,
  buildProductSampleSheets,
  formatAssociatedProductsForExport,
} from './products.excel.js';
import {
  EXPENSE_CATEGORY_HEADERS,
  EXPENSE_CATEGORY_IMPORT_COLUMNS,
  EXPENSE_CATEGORY_SAMPLE_HEADERS,
  EXPENSE_CATEGORY_SAMPLE_ROWS,
} from './expenseCategories.excel.js';
import { productMasterAssetName } from './productMasterLabel.js';
import { uploadDir } from '../../config/paths.js';
import { requireSafeUploads, UPLOAD_RULES } from '../../utils/rejectUnsafeUpload.js';
import { createUploadStorage } from '../../storage/createUploadStorage.js';
import { ensureUploadCommit } from '../../storage/uploadLifecycle.js';
import { VENDOR_FILE_TYPES, vendorFileRef } from './vendorDocument.js';
import { normalizeSupplyCategory } from '../contacts/contact.constants.js';

const inwardUploadRoot = uploadDir('logistics');

const inwardUpload = multer({
  storage: createUploadStorage({
    destination: (_req, _file, cb) => cb(null, inwardUploadRoot),
  }),
  limits: { fileSize: env.uploadMaxBytes },
});

const productUploadRoot = uploadDir('logistics', 'products');

const productUpload = multer({
  storage: createUploadStorage({
    destination: (_req, _file, cb) => cb(null, productUploadRoot),
  }),
  limits: { fileSize: env.uploadMaxBytes },
});

const productFiles = productUpload.fields([
  { name: 'file', maxCount: 1 },
  { name: 'images', maxCount: 8 },
]);

const vendorUploadRoot = uploadDir('logistics', 'vendors');
fs.mkdirSync(vendorUploadRoot, { recursive: true });

const vendorFileUpload = multer({
  storage: createUploadStorage({
    destination: (_req, _file, cb) => cb(null, vendorUploadRoot),
  }),
  limits: { fileSize: env.uploadMaxBytes },
});

const inwardFiles = inwardUpload.fields([
  { name: 'productPhoto', maxCount: 1 },
  { name: 'invoiceDoc', maxCount: 1 },
  { name: 'docsExtra', maxCount: 5 },
]);

function fileRefFromMulter(file) {
  if (!file) return null;
  return {
    filename: file.filename,
    name: file.originalname,
    url: `/uploads/logistics/products/${file.filename}`,
    mimeType: file.mimetype,
  };
}

function signLogisticsFileRef(ref) {
  if (!ref || typeof ref !== 'object') return ref;
  const url = toSignedUploadUrl(ref.url);
  return url ? { ...ref, url } : ref;
}

/** Sign outbound logistics attachment URLs for preview (DB keeps /uploads/... paths). */
function withSignedLogisticsFiles(row) {
  if (!row) return row;
  const obj = row.toObject ? row.toObject() : { ...row };
  if (obj.productPhoto) obj.productPhoto = signLogisticsFileRef(obj.productPhoto);
  if (obj.invoiceDoc) obj.invoiceDoc = signLogisticsFileRef(obj.invoiceDoc);
  if (obj.image) obj.image = signLogisticsFileRef(obj.image);
  if (obj.document) obj.document = signLogisticsFileRef(obj.document);
  if (Array.isArray(obj.attachments)) {
    obj.attachments = obj.attachments.map(signLogisticsFileRef);
  }
  if (Array.isArray(obj.images)) {
    obj.images = obj.images.map(signLogisticsFileRef);
  }
  if (Array.isArray(obj.productImages)) {
    obj.productImages = obj.productImages.map(signLogisticsFileRef);
  }
  if (obj.documents && typeof obj.documents === 'object') {
    const docs = { ...obj.documents };
    for (const key of Object.keys(docs)) {
      const val = docs[key];
      if (Array.isArray(val)) docs[key] = val.map(signLogisticsFileRef);
      else if (val && typeof val === 'object') docs[key] = signLogisticsFileRef(val);
    }
    obj.documents = docs;
  }
  return obj;
}

function asBool(v, fallback = false) {
  if (v === true || v === 'true' || v === 'yes' || v === '1') return true;
  if (v === false || v === 'false' || v === 'no' || v === '0') return false;
  if (v == null || v === '') return fallback;
  return Boolean(v);
}

function toNum(v, fallback = 0) {
  if (v === '' || v == null) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function asIdList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x || '').trim()).filter(Boolean);
  if (typeof v === 'string' && v.trim()) {
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) return asIdList(parsed);
    } catch {
      /* ignore */
    }
    return v
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [];
}

function asFileRef(v) {
  if (!v || typeof v !== 'object') return null;
  const url = trimStr(v.url);
  if (!url) return null;
  return {
    filename: trimStr(v.filename),
    name: trimStr(v.name) || trimStr(v.filename),
    url,
    mimeType: trimStr(v.mimeType),
  };
}

function attachmentsFromUpload(req, existing = null) {
  const productPhotoFile = req.files?.productPhoto?.[0];
  const invoiceDocFile = req.files?.invoiceDoc?.[0];
  const extras = req.files?.docsExtra || [];

  const productPhoto = productPhotoFile
    ? {
        filename: productPhotoFile.filename,
        name: productPhotoFile.originalname,
        url: `/uploads/logistics/${productPhotoFile.filename}`,
        mimeType: productPhotoFile.mimetype,
      }
    : existing?.productPhoto || null;

  const invoiceDoc = invoiceDocFile
    ? {
        filename: invoiceDocFile.filename,
        name: invoiceDocFile.originalname,
        url: `/uploads/logistics/${invoiceDocFile.filename}`,
        mimeType: invoiceDocFile.mimetype,
      }
    : existing?.invoiceDoc || null;

  const prevExtra = Array.isArray(existing?.attachments) ? existing.attachments : [];
  const attachments = [
    ...prevExtra,
    ...extras.map((f) => ({
      filename: f.filename,
      name: f.originalname,
      url: `/uploads/logistics/${f.filename}`,
      mimeType: f.mimetype,
      kind: 'ADDITIONAL',
    })),
  ];

  return { productPhoto, invoiceDoc, attachments };
}

const router = Router();
router.use(authenticate);

const LOGISTICS_META_TTL_MS = 60_000;
let logisticsMetaCache = { at: 0, data: null };

const canRead = requirePermission(PERMISSIONS.LOGISTICS_READ, PERMISSIONS.LOGISTICS_WRITE);
const canWrite = requirePermission(PERMISSIONS.LOGISTICS_WRITE, PERMISSIONS.LOGISTICS_MASTER);
/** Master One: Products & Finance. Movement One still reads these lists to fill its own forms. */
const canReadMasters = requirePermission(
  PERMISSIONS.MASTERS_PRODUCTS_READ,
  PERMISSIONS.MASTERS_PRODUCTS_WRITE,
  PERMISSIONS.LOGISTICS_READ,
  PERMISSIONS.LOGISTICS_WRITE
);
const canMaster = requirePermission(PERMISSIONS.MASTERS_PRODUCTS_WRITE);
const canReadExpenseMaster = requirePermission(
  PERMISSIONS.LOGISTICS_READ,
  PERMISSIONS.LOGISTICS_WRITE,
  PERMISSIONS.ASSET_REQUESTS_READ,
  PERMISSIONS.MASTERS_PRODUCTS_READ,
  PERMISSIONS.MASTERS_PRODUCTS_WRITE,
  ...RAISE_REQUEST_PERMISSIONS,
  PERMISSIONS.ASSET_REQUESTS_APPROVE,
  PERMISSIONS.FINANCE_READ,
  PERMISSIONS.FINANCE_WRITE
);

function trimStr(v) {
  return v == null ? '' : String(v).trim();
}

function partyBillingFields(b, existing) {
  const gstin = trimStr(b.gstin ?? existing?.gstin ?? '').toUpperCase();
  const pinCode = String(b.pinCode ?? existing?.pinCode ?? '').replace(/\D+/g, '').slice(0, 6);
  let stateCode = String(b.stateCode ?? existing?.stateCode ?? '').replace(/\D+/g, '').slice(0, 2);
  if (!stateCode && /^\d{2}/.test(gstin)) stateCode = gstin.slice(0, 2);
  return {
    pinCode,
    stateCode,
    ifscCode: trimStr(b.ifscCode ?? existing?.ifscCode ?? '').toUpperCase(),
    bankName: trimStr(b.bankName ?? existing?.bankName ?? ''),
    accountNumber: String(b.accountNumber ?? existing?.accountNumber ?? '').replace(/\D+/g, ''),
    gstin,
    panCard: trimStr(b.panCard ?? existing?.panCard ?? '').toUpperCase(),
  };
}

function registerMasterCrud({
  path,
  Model,
  entityType,
  searchFields = ['name', 'code'],
  required = ['name'],
  normalize,
  systemProtected = false,
  listFilter = null,
  checkIdentity = false,
  codePrefix,
  resolveCodePrefix = null,
  codeFormat = null,
  skuPrefix,
  uniqueFields = [],
  excel = null,
  canRead: readGuard = canReadMasters,
  /** Optional mapper for API responses (e.g. sign /uploads file URLs). */
  serializeRow = null,
  /** Master-rename kind (masterRename.targets.js): a name correction also updates linked copies. */
  renameKind = null,
}) {
  const present = (row) => (serializeRow ? serializeRow(row) : row);
  async function assertUniqueFields(body, excludeId) {
    for (const field of uniqueFields) {
      const val = trimStr(body[field]);
      if (!val) continue;
      const clash = await Model.findOne({
        isDeleted: false,
        ...(listFilter || {}),
        ...(excludeId ? { _id: { $ne: excludeId } } : {}),
        [field]: new RegExp(`^${val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
      });
      if (clash) {
        throw new AppError(`${field} “${val}” already exists`, 400, 'DUPLICATE');
      }
    }
  }
  async function assertPartyIdentity(body, excludeId) {
    if (!checkIdentity) return;
    if (body.email) assertValidEmail(body.email, 'Email');
    if (body.phone) assertValidPhone(body.phone, 'Mobile number');
    if (!body.email && !body.phone) return;
    const rows = await Model.find({ isDeleted: false, ...(listFilter || {}) }).limit(20000);
    throwIfIdentityClash(rows, {
      email: body.email,
      phone: body.phone,
      excludeId,
      emailFields: ['email'],
      phoneFields: ['phone'],
      label: entityType.replace(/^Logistics/, '') || 'Record',
    });
  }

  router.get(
    `/${path}`,
    readGuard,
    asyncHandler(async (req, res) => {
      // Master screens and pickers load the whole list and search it on the page.
      const { page, limit, skip, sort } = parsePagination(req.query, { maxLimit: 2000 });
      const filter = { isDeleted: false, ...(listFilter || {}) };
      if (req.query.warehouseId) filter.warehouseId = req.query.warehouseId;
      if (req.query.parentId === 'null') filter.parentId = null;
      else if (req.query.parentId) filter.parentId = req.query.parentId;
      if (req.query.level) filter.level = req.query.level;
      if (req.query.productType) {
        const want = resolveProductType(req.query.productType) || String(req.query.productType);
        const aliases = Object.entries(IN_OUT_PRODUCT_TYPE_ALIASES)
          .filter(([, v]) => v === want)
          .map(([k]) => k);
        filter.productType = { $in: [...new Set([want, String(req.query.productType), ...aliases])] };
      }
      if (req.query.productCategory) {
        filter.productCategory = String(req.query.productCategory).trim();
      }
      if (req.query.isActive === 'false') filter.isActive = false;
      if (req.query.categoryId) filter.categoryId = req.query.categoryId;
      if (req.query.q) {
        applyTextSearch(filter, req.query.q, searchFields);
      }
      // Batch lookup by id (e.g. resolve associatedProductIds missing from catalog page).
      const idsRaw = req.query.ids;
      const ids = [
        ...new Set(
          (Array.isArray(idsRaw) ? idsRaw : String(idsRaw || '').split(','))
            .map((v) => String(v || '').trim())
            .filter((v) => v && v !== 'undefined' && v !== 'null')
        ),
      ];
      if (ids.length) {
        filter._id = { $in: ids };
      }
      const effectiveLimit = ids.length ? Math.max(limit, ids.length) : limit;
      const [data, total] = await Promise.all([
        Model.find(filter).sort(sort || 'name').skip(ids.length ? 0 : skip).limit(effectiveLimit),
        Model.countDocuments(filter),
      ]);
      res.json(paginated(data.map(present), total, page, limit));
    })
  );

  router.post(
    `/${path}`,
    canMaster,
    asyncHandler(async (req, res) => {
      const body = normalize ? normalize(req.body) : { ...req.body };
      for (const key of required) {
        if (!trimStr(body[key])) {
          throw new AppError(`${key} is required`, 400, 'VALIDATION_ERROR');
        }
      }
      const prefix =
        (typeof resolveCodePrefix === 'function' ? resolveCodePrefix(body) : null) || codePrefix;
      if (prefix) {
        let allocated = '';
        for (let attempt = 0; attempt < 8; attempt += 1) {
          allocated = await nextSequence(`logistics.${path}.${prefix}`, prefix, codeFormat || undefined);
          const clash = await Model.findOne({
            code: allocated,
            isDeleted: false,
            ...(listFilter || {}),
          });
          if (!clash) break;
          allocated = '';
        }
        if (!allocated) {
          throw new AppError('Could not allocate a unique code', 500, 'CODE_ALLOCATION');
        }
        body.code = allocated;
      } else if (body.code) {
        body.code = trimStr(body.code).toUpperCase();
        const clash = await Model.findOne({ code: body.code, isDeleted: false });
        if (clash) throw new AppError(`Code “${body.code}” already exists`, 400, 'DUPLICATE');
      }
      if (skuPrefix) {
        let allocatedSku = '';
        for (let attempt = 0; attempt < 8; attempt += 1) {
          allocatedSku = await nextSequence(`logistics.${path}.sku`, skuPrefix);
          const clash = await Model.findOne({
            sku: allocatedSku,
            isDeleted: false,
            ...(listFilter || {}),
          });
          if (!clash) break;
          allocatedSku = '';
        }
        if (!allocatedSku) {
          throw new AppError('Could not allocate a unique SKU', 500, 'SKU_ALLOCATION');
        }
        body.sku = allocatedSku;
      }
      await assertPartyIdentity(body);
      await assertUniqueFields(body);
      const row = await Model.create({ ...body, isActive: body.isActive !== false });
      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: `${entityType}.CREATE`,
        entityType,
        entityId: row._id,
        after: row.toObject ? row.toObject() : row,
        requestId: req.requestId,
        source: 'UI',
      });
      res.status(201).json({ data: present(row) });
    })
  );

  router.patch(
    `/${path}/:id`,
    canMaster,
    asyncHandler(async (req, res) => {
      const row = await Model.findOne({ _id: req.params.id, isDeleted: false });
      if (!row) throw new AppError('Record not found', 404);
      if (systemProtected && row.isSystem && req.body.code && req.body.code !== row.code) {
        throw new AppError('System codes cannot be changed', 400, 'LOCKED');
      }
      const body = normalize ? normalize(req.body, row) : { ...req.body };
      // Codes and SKUs are assigned on create and stay fixed.
      delete body.code;
      delete body.sku;
      await assertPartyIdentity(
        {
          email: body.email !== undefined ? body.email : row.email,
          phone: body.phone !== undefined ? body.phone : row.phone,
        },
        row._id
      );
      await assertUniqueFields(body, row._id);
      const previousName = trimStr(row.name);
      assignPreservingExisting(row, body);
      row.updatedBy = req.user._id;
      let renameResult = null;
      if (renameKind && isRename(previousName, row.name)) {
        renameResult = await renameMasterWithLinks({
          kind: renameKind,
          masterId: row._id,
          context: { id: String(row._id), from: previousName, to: trimStr(row.name) },
          actor: { id: req.user._id, email: req.user.email },
          req,
          saveMaster: () => row.save(),
        });
      } else {
        await row.save();
      }
      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: `${entityType}.UPDATE`,
        entityType,
        entityId: row._id,
        after: row.toObject ? row.toObject() : row,
        requestId: req.requestId,
        source: 'UI',
      });
      const linked = renameSummary(renameResult);
      res.json({ data: present(row), ...(linked?.total || linked?.failed ? { meta: { renamePropagation: linked } } : {}) });
    })
  );

  router.delete(
    `/${path}/:id`,
    requireDeleteAccess,
    asyncHandler(async (req, res) => {
      const row = await Model.findOne({ _id: req.params.id, isDeleted: false });
      if (!row) throw new AppError('Record not found', 404);
      if (systemProtected && row.isSystem) {
        throw new AppError('System records cannot be deleted', 400, 'LOCKED');
      }
      const before = row.toObject ? row.toObject() : { ...row };
      const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
      await commitUserSoftDeletion({
        req,
        collection: Model.modelName,
        doc: row,
        before,
        module: 'logistics',
        entityType,
        action: `${entityType}.DELETE`,
      });
      res.json({ data: { ok: true } });
    })
  );

  if (excel) {
    async function allocateImportCode(body) {
      const prefix =
        (typeof resolveCodePrefix === 'function' ? resolveCodePrefix(body) : null) || codePrefix;
      if (!prefix) return;
      let allocated = '';
      for (let attempt = 0; attempt < 8; attempt += 1) {
        allocated = await nextSequence(
          `logistics.${path}.${prefix}`,
          prefix,
          codeFormat || undefined
        );
        const clash = await Model.findOne({
          code: allocated,
          isDeleted: false,
          ...(listFilter || {}),
        });
        if (!clash) break;
        allocated = '';
      }
      if (!allocated) {
        throw new AppError('Could not allocate a unique code', 500, 'CODE_ALLOCATION');
      }
      body.code = allocated;
    }

    async function allocateImportSku(body) {
      if (!skuPrefix) return;
      let allocatedSku = '';
      for (let attempt = 0; attempt < 8; attempt += 1) {
        allocatedSku = await nextSequence(`logistics.${path}.sku`, skuPrefix);
        const clash = await Model.findOne({
          sku: allocatedSku,
          isDeleted: false,
          ...(listFilter || {}),
        });
        if (!clash) break;
        allocatedSku = '';
      }
      if (!allocatedSku) {
        throw new AppError('Could not allocate a unique SKU', 500, 'SKU_ALLOCATION');
      }
      body.sku = allocatedSku;
    }

    attachMasterExcelRoutes(router, {
      path,
      Model,
      listFilter,
      excel,
      canRead: readGuard,
      canImport: canMaster,
      entityType,
      writeAudit,
      createFromImport: async (body) => {
        let working = { ...body };
        if (typeof excel.importTransform === 'function') {
          working = await excel.importTransform(working);
        }
        for (const key of required) {
          if (!trimStr(working[key])) {
            throw new AppError(`${key} is required`, 400, 'VALIDATION_ERROR');
          }
        }
        const normalized = normalize ? normalize(working) : { ...working };
        const importCode = trimStr(working.code);
        if (excel.preserveImportCode && importCode) {
          normalized.code = importCode.toUpperCase();
        } else {
          delete normalized.code;
        }
        delete normalized.sku;
        if (normalized.code) {
          const clash = await Model.findOne({
            code: normalized.code,
            isDeleted: false,
            ...(listFilter || {}),
          });
          if (clash) {
            throw new AppError(`Code “${normalized.code}” already exists`, 400, 'DUPLICATE');
          }
        } else {
          await allocateImportCode(normalized);
        }
        await allocateImportSku(normalized);
        await assertPartyIdentity(normalized);
        await assertUniqueFields(normalized);
        await Model.create({ ...normalized, isActive: normalized.isActive !== false });
        return { created: true };
      },
    });
  }
}

registerMasterCrud({
  path: 'warehouses',
  Model: LogisticsWarehouse,
  entityType: 'LogisticsWarehouse',
  codePrefix: 'WH',
  normalize: (b, existing) => ({
    code: trimStr(b.code ?? existing?.code).toUpperCase(),
    name: trimStr(b.name ?? existing?.name),
    city: trimStr(b.city ?? existing?.city ?? ''),
    state: trimStr(b.state ?? existing?.state ?? ''),
    address: trimStr(b.address ?? existing?.address ?? ''),
    isActive: b.isActive !== undefined ? b.isActive !== false : existing?.isActive !== false,
  }),
});

registerMasterCrud({
  path: 'locations',
  Model: LogisticsLocation,
  entityType: 'LogisticsLocation',
  searchFields: ['name', 'code', 'level'],
  required: ['name', 'warehouseId', 'level'],
  codePrefix: 'LOC',
  normalize: (b, existing) => {
    const level = trimStr(b.level ?? existing?.level);
    if (level && !LOCATION_LEVELS.includes(level)) {
      throw new AppError(
        `level must be one of: ${LOCATION_LEVELS.join(', ')}`,
        400,
        'VALIDATION_ERROR'
      );
    }
    return {
      warehouseId:
        b.warehouseId !== undefined ? b.warehouseId || null : existing?.warehouseId || null,
      parentId: b.parentId !== undefined ? b.parentId || null : existing?.parentId || null,
      level,
      code: trimStr(b.code ?? existing?.code).toUpperCase(),
      name: trimStr(b.name ?? existing?.name),
      isActive: b.isActive !== undefined ? b.isActive !== false : existing?.isActive !== false,
    };
  },
});

registerMasterCrud({
  path: 'parties',
  renameKind: 'supplier',
  Model: LogisticsSupplier,
  entityType: 'LogisticsParty',
  searchFields: ['name', 'code', 'email', 'phone', 'contactName', 'city', 'state', 'address', 'supplyCategory', 'gstin', 'panCard', 'partyType'],
  checkIdentity: true,
  serializeRow: withSignedLogisticsFiles,
  resolveCodePrefix: (body) => (trimStr(body.partyType) === 'Vendor' ? 'VEN' : 'SUP'),
  normalize: (b, existing) => {
    const partyType = trimStr(b.partyType ?? existing?.partyType) === 'Vendor' ? 'Vendor' : 'Supplier';
    const supplyCategory = normalizeSupplyCategory(b.supplyCategory ?? existing?.supplyCategory ?? '');
    if (partyType === 'Vendor' && !supplyCategory) {
      throw new AppError('Supply Category is required for Vendor', 400, 'VALIDATION_ERROR');
    }
    return {
      code: trimStr(b.code ?? existing?.code).toUpperCase(),
      name: trimStr(b.name ?? existing?.name),
      partyType,
      contactId:
        b.contactId !== undefined ? b.contactId || null : existing?.contactId || null,
      contactName: trimStr(b.contactName ?? existing?.contactName ?? ''),
      email: trimStr(b.email ?? existing?.email ?? '').toLowerCase(),
      phone: trimStr(b.phone ?? existing?.phone ?? ''),
      city: trimStr(b.city ?? existing?.city ?? ''),
      state: trimStr(b.state ?? existing?.state ?? ''),
      address: trimStr(b.address ?? existing?.address ?? ''),
      supplyCategory,
      remarks: trimStr(b.remarks ?? existing?.remarks ?? ''),
      ...partyBillingFields(b, existing),
      isActive: b.isActive !== undefined ? b.isActive !== false : existing?.isActive !== false,
    };
  },
  excel: {
    filename: 'Suppliers_Vendors.xlsx',
    sheetName: 'Parties',
    headers: PARTY_HEADERS,
    sampleHeaders: PARTY_SAMPLE_HEADERS,
    rowFromDoc: (r) => [
      r.partyType || 'Supplier',
      r.name,
      r.contactName,
      r.email,
      r.phone,
      r.city,
      r.state,
      r.pinCode,
      r.stateCode,
      r.address,
      r.supplyCategory,
      r.gstin,
      r.panCard,
      r.ifscCode,
      r.bankName,
      r.accountNumber,
      r.isActive === false ? 'No' : 'Yes',
    ],
    sampleRows: PARTY_SAMPLE_ROWS,
    importColumns: PARTY_IMPORT_COLUMNS,
  },
});

registerMasterCrud({
  path: 'suppliers',
  renameKind: 'supplier',
  Model: LogisticsSupplier,
  entityType: 'LogisticsSupplier',
  searchFields: ['name', 'code', 'email', 'phone', 'contactName', 'city', 'state', 'address', 'supplyCategory', 'gstin', 'panCard'],
  listFilter: { partyType: 'Supplier' },
  checkIdentity: true,
  serializeRow: withSignedLogisticsFiles,
  codePrefix: 'SUP',
  normalize: (b, existing) => ({
    code: trimStr(b.code ?? existing?.code).toUpperCase(),
    name: trimStr(b.name ?? existing?.name),
    partyType: 'Supplier',
    contactId: b.contactId !== undefined ? b.contactId || null : existing?.contactId || null,
    contactName: trimStr(b.contactName ?? existing?.contactName ?? ''),
    email: trimStr(b.email ?? existing?.email ?? '').toLowerCase(),
    phone: trimStr(b.phone ?? existing?.phone ?? ''),
    city: trimStr(b.city ?? existing?.city ?? ''),
    state: trimStr(b.state ?? existing?.state ?? ''),
    address: trimStr(b.address ?? existing?.address ?? ''),
    supplyCategory: normalizeSupplyCategory(b.supplyCategory ?? existing?.supplyCategory ?? ''),
    remarks: trimStr(b.remarks ?? existing?.remarks ?? ''),
    ...partyBillingFields(b, existing),
    isActive: b.isActive !== undefined ? b.isActive !== false : existing?.isActive !== false,
  }),
});

registerMasterCrud({
  path: 'vendors',
  renameKind: 'supplier',
  Model: LogisticsSupplier,
  entityType: 'LogisticsVendor',
  searchFields: ['name', 'code', 'email', 'phone', 'contactName', 'city', 'state', 'pinCode', 'address', 'supplyCategory', 'gstin', 'panCard', 'ifscCode', 'bankName'],
  listFilter: { partyType: 'Vendor' },
  checkIdentity: true,
  serializeRow: withSignedLogisticsFiles,
  codePrefix: 'VEN',
  normalize: (b, existing) => {
    const supplyCategory = normalizeSupplyCategory(b.supplyCategory ?? existing?.supplyCategory ?? '');
    if (!supplyCategory) {
      throw new AppError('Supply Category is required', 400, 'VALIDATION_ERROR');
    }
    return {
      code: trimStr(b.code ?? existing?.code).toUpperCase(),
      name: trimStr(b.name ?? existing?.name),
      partyType: 'Vendor',
      contactId: b.contactId !== undefined ? b.contactId || null : existing?.contactId || null,
      contactName: trimStr(b.contactName ?? existing?.contactName ?? ''),
      email: trimStr(b.email ?? existing?.email ?? '').toLowerCase(),
      phone: trimStr(b.phone ?? existing?.phone ?? ''),
      city: trimStr(b.city ?? existing?.city ?? ''),
      state: trimStr(b.state ?? existing?.state ?? ''),
      address: trimStr(b.address ?? existing?.address ?? ''),
      supplyCategory,
      remarks: trimStr(b.remarks ?? existing?.remarks ?? ''),
      ...partyBillingFields(b, existing),
      isActive: b.isActive !== undefined ? b.isActive !== false : existing?.isActive !== false,
    };
  },
});

router.post(
  '/vendors/:id/document',
  canMaster,
  vendorFileUpload.single('file'),
  ensureUploadCommit(),
  requireSafeUploads({ allowedExt: VENDOR_FILE_TYPES }),
  asyncHandler(async (req, res) => {
    const row = await LogisticsSupplier.findOne({
      _id: req.params.id,
      isDeleted: false,
      partyType: 'Vendor',
    });
    if (!row) throw new AppError('Vendor not found', 404);
    const file = req.file;
    if (!file) throw new AppError('Choose a PDF or image to upload', 400, 'VALIDATION_ERROR');
    row.document = vendorFileRef(file);
    row.updatedBy = req.user._id;
    await row.save();
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'LogisticsVendor.FILE_UPLOAD',
      entityType: 'LogisticsVendor',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });
    res.json({ data: withSignedLogisticsFiles(row) });
  })
);

registerMasterCrud({
  path: 'categories',
  Model: LogisticsCategory,
  entityType: 'LogisticsCategory',
  codePrefix: 'CAT',
  normalize: (b) => ({
    code: trimStr(b.code).toUpperCase(),
    name: trimStr(b.name),
    description: trimStr(b.description),
    isActive: b.isActive !== false,
  }),
});

registerMasterCrud({
  path: 'products',
  // Asset One picks the product when a device is added.
  canRead: requirePermission(
    PERMISSIONS.MASTERS_PRODUCTS_READ,
    PERMISSIONS.MASTERS_PRODUCTS_WRITE,
    PERMISSIONS.LOGISTICS_READ,
    PERMISSIONS.LOGISTICS_WRITE,
    PERMISSIONS.ASSETS_READ
  ),
  renameKind: 'product',
  Model: LogisticsProduct,
  entityType: 'LogisticsProduct',
  searchFields: [
    'name',
    'code',
    'sku',
    'brand',
    'manufacturer',
    'productType',
    'productCategory',
    'model',
    'partNumber',
    'description',
    'programProject',
  ],
  required: ['name', 'productType', 'brand'],
  resolveCodePrefix: (body) =>
    PRODUCT_TYPE_CODE_PREFIX[body.productType] || PRODUCT_TYPE_CODE_PREFIX.Other || 'OTH',
  codeFormat: PRODUCT_CODE_FORMAT,
  skuPrefix: 'SKU',
  uniqueFields: ['name'],
  serializeRow: withSignedLogisticsFiles,
  normalize: (b, existing) => {
    const classificationRaw = trimStr(
      b.productClassification ?? existing?.productClassification ?? ''
    );
    const categoryKindRaw = trimStr(b.productCategoryKind ?? '');
    let productType = resolveProductType(b.productType ?? existing?.productType) || '';
    if (categoryKindRaw) {
      const composed = composeProductTypeFromCascade(classificationRaw || 'Medical', categoryKindRaw);
      if (composed) productType = composed;
    }
    productType = resolveProductType(productType) || 'Other';
    if (!IN_OUT_PRODUCT_TYPES.includes(productType)) {
      throw new AppError(
        `productType must be one of: ${IN_OUT_PRODUCT_TYPES.join(', ')}`,
        400,
        'VALIDATION_ERROR'
      );
    }
    const productClassification = resolveProductClassificationValue(
      classificationRaw,
      productType
    );
    const defaults = PRODUCT_CATEGORY_DEFAULTS[productType] || {
      expiryApplicable: false,
      trackingKind: 'None',
      inventoryType: 'Inventory',
      calibrationRequired: false,
    };
    let trackingKind = trimStr(b.trackingKind ?? existing?.trackingKind) || defaults.trackingKind;
    const trackingAliases = {
      Quantity: 'None',
      Qty: 'None',
      None: 'None',
      Batch: 'Batch',
      Serial: 'Serial',
      'Serial Number': 'Serial',
      SerialNumber: 'Serial',
      'Batch + Serial': 'Serial',
      'Batch and Serial': 'Serial',
    };
    if (trackingAliases[trackingKind]) trackingKind = trackingAliases[trackingKind];
    else {
      const aliasHit = Object.entries(trackingAliases).find(
        ([k]) => k.toLowerCase() === trackingKind.toLowerCase()
      );
      if (aliasHit) trackingKind = aliasHit[1];
    }
    if (!PRODUCT_TRACKING_KINDS.includes(trackingKind)) trackingKind = defaults.trackingKind;
    // Product master uses Quantity / Batch / Serial Number only.
    if (trackingKind === 'Batch + Serial') trackingKind = 'Serial';

    let inventoryType = resolveInventoryTypeForProductType(
      productType,
      b.inventoryType ?? existing?.inventoryType ?? defaults.inventoryType
    );
    const allowedInventory = INVENTORY_TYPES_BY_PRODUCT_TYPE[productType] || ['Inventory'];
    if (!allowedInventory.includes(inventoryType)) {
      throw new AppError(
        `${productType} must use Inventory Type: ${allowedInventory.join(', ')}`,
        400,
        'VALIDATION_ERROR'
      );
    }

    if (
      (productType === 'Medical Device' || productType === 'Non-Medical Device') &&
      inventoryType === 'Inventory'
    ) {
      throw new AppError(
        'Medical Device and Non-Medical Device must be Inventory Type: Asset',
        400,
        'VALIDATION_ERROR'
      );
    }

    if (productType === 'Consumable' && inventoryType === 'Asset') {
      throw new AppError('Consumable must be Inventory Type: Inventory', 400, 'VALIDATION_ERROR');
    }

    const linkedDeviceId =
      b.linkedDeviceId !== undefined
        ? b.linkedDeviceId || null
        : existing?.linkedDeviceId || null;

    const productCategoryRaw = trimStr(b.productCategory ?? existing?.productCategory ?? '');
    let productCategory = productCategoryRaw;
    if (productType === 'Medical Device') {
      productCategory =
        resolveMedicalDeviceProductCategory(productCategoryRaw) ||
        productCategoryRaw ||
        'BMD';
      if (!MEDICAL_DEVICE_PRODUCT_CATEGORIES.includes(productCategory)) {
        throw new AppError(
          `Product Category for Medical Device must be one of: ${MEDICAL_DEVICE_PRODUCT_CATEGORIES.join(', ')}`,
          400,
          'VALIDATION_ERROR'
        );
      }
    }

    const associatedProductIds =
      b.associatedProductIds !== undefined
        ? asIdList(b.associatedProductIds)
        : Array.isArray(existing?.associatedProductIds)
          ? [...existing.associatedProductIds]
          : [];

    const expiryApplicable =
      // Devices never expire; for everything else, Consumables included, the user decides
      productType === 'Medical Device' || productType === 'Non-Medical Device'
        ? false
        : b.expiryApplicable != null
          ? asBool(b.expiryApplicable, defaults.expiryApplicable)
          : existing?.expiryApplicable != null
            ? !!existing.expiryApplicable
            : defaults.expiryApplicable;

    const incomingDocs = b.documents && typeof b.documents === 'object' ? b.documents : {};
    const prevDocs = existing?.documents && typeof existing.documents === 'object' ? existing.documents : {};
    const documents = {
      datasheet:
        b.documents !== undefined ? asFileRef(incomingDocs.datasheet) : asFileRef(prevDocs.datasheet),
      userManual:
        b.documents !== undefined ? asFileRef(incomingDocs.userManual) : asFileRef(prevDocs.userManual),
      warranty:
        b.documents !== undefined ? asFileRef(incomingDocs.warranty) : asFileRef(prevDocs.warranty),
      compliance:
        b.documents !== undefined ? asFileRef(incomingDocs.compliance) : asFileRef(prevDocs.compliance),
      sop: b.documents !== undefined ? asFileRef(incomingDocs.sop) : asFileRef(prevDocs.sop),
      images:
        b.documents !== undefined
          ? (Array.isArray(incomingDocs.images) ? incomingDocs.images : [])
              .map(asFileRef)
              .filter(Boolean)
          : Array.isArray(prevDocs.images)
            ? prevDocs.images.map(asFileRef).filter(Boolean)
            : [],
    };

    const brand = trimStr(b.brand ?? existing?.brand);
    const manufacturer = trimStr(b.manufacturer ?? existing?.manufacturer) || brand;
    const modelOrPart = trimStr(
      b.model ?? b.partNumber ?? existing?.model ?? existing?.partNumber ?? ''
    );
    const displayName = trimStr(
      b.name ?? existing?.name ?? ''
    ) || (modelOrPart && brand ? `${brand} — ${modelOrPart}` : modelOrPart || brand);
    const standardCost = toNum(b.purchaseCost ?? b.standardCost ?? existing?.standardCost, 0);
    const legacyUnit = toNum(b.defaultPerUnitCost ?? existing?.defaultPerUnitCost, standardCost);
    const shelfLifeMonths = toNum(
      b.shelfLifeMonths ?? existing?.shelfLifeMonths,
      existing?.shelfLifeDays ? Math.round(Number(existing.shelfLifeDays) / 30) : 0
    );
    const shelfLifeDays =
      b.shelfLifeMonths != null
        ? Math.round(shelfLifeMonths * 30)
        : toNum(b.shelfLifeDays ?? existing?.shelfLifeDays, shelfLifeMonths * 30);

    const compatibleDeviceIds =
      b.compatibleDeviceIds !== undefined
        ? asIdList(b.compatibleDeviceIds)
        : Array.isArray(existing?.compatibleDeviceIds)
          ? [...existing.compatibleDeviceIds]
          : [];
    if (linkedDeviceId && !compatibleDeviceIds.map(String).includes(String(linkedDeviceId))) {
      compatibleDeviceIds.unshift(linkedDeviceId);
    }

    return {
      name: displayName,
      productCategory,
      categoryId: b.categoryId !== undefined ? b.categoryId || null : existing?.categoryId || null,
      brand,
      manufacturer,
      description: trimStr(b.description ?? existing?.description ?? ''),
      image: b.image !== undefined ? asFileRef(b.image) : asFileRef(existing?.image),
      isActive: b.isActive !== undefined ? asBool(b.isActive, true) : existing?.isActive !== false,
      productType,
      productClassification,
      inventoryType,
      trackingKind,
      uomId: b.uomId !== undefined ? b.uomId || null : existing?.uomId || null,
      unitsPerPack: Math.max(1, toNum(b.unitsPerPack ?? existing?.unitsPerPack, 1)),
      gstRate: toNum(b.gstRate ?? existing?.gstRate, 0),
      minStock:
        productType === 'Consumable'
          ? toNum(b.reorderLevel ?? b.minStock ?? existing?.reorderLevel ?? existing?.minStock, 0)
          : 0,
      maxStock: toNum(b.maxStock ?? existing?.maxStock, 0),
      reorderLevel:
        productType === 'Consumable'
          ? toNum(b.reorderLevel ?? b.minStock ?? existing?.reorderLevel ?? existing?.minStock, 0)
          : 0,
      shelfLifeMonths,
      shelfLifeDays,
      expiryApplicable: !!expiryApplicable,
      qcRequired: asBool(b.qcRequired ?? existing?.qcRequired, false),
      returnable: asBool(b.returnable ?? existing?.returnable, false),
      disposable: asBool(b.disposable ?? existing?.disposable, false),
      preferredSupplierId:
        b.preferredSupplierId !== undefined
          ? b.preferredSupplierId || null
          : existing?.preferredSupplierId || null,
      defaultVendorId:
        b.defaultVendorId !== undefined
          ? b.defaultVendorId || null
          : existing?.defaultVendorId || null,
      leadTimeDays: toNum(b.leadTimeDays ?? existing?.leadTimeDays, 0),
      standardCost,
      averageCost: toNum(b.averageCost ?? existing?.averageCost, 0),
      lastPurchaseCost: toNum(b.lastPurchaseCost ?? existing?.lastPurchaseCost, standardCost),
      linkedDeviceId,
      compatibleDeviceIds,
      associatedProductIds,
      compatibilityRelationship: trimStr(
        b.compatibilityRelationship ?? existing?.compatibilityRelationship ?? ''
      ),
      qtyPerDevice: toNum(b.qtyPerDevice ?? existing?.qtyPerDevice, 0),
      warrantyPeriodMonths: toNum(b.warrantyPeriodMonths ?? existing?.warrantyPeriodMonths, 0),
      amc: asBool(b.amc ?? existing?.amc, false),
      calibrationRequired: false,
      calibrationFrequency: '',
      pmFrequency: trimStr(b.pmFrequency ?? existing?.pmFrequency ?? ''),
      storageTemperature: trimStr(b.storageTemperature ?? existing?.storageTemperature ?? ''),
      storageCondition: trimStr(b.storageCondition ?? existing?.storageCondition ?? ''),
      hazardous: asBool(b.hazardous ?? existing?.hazardous, false),
      fragile: asBool(b.fragile ?? existing?.fragile, false),
      coldChainRequired: asBool(b.coldChainRequired ?? existing?.coldChainRequired, false),
      documents,
      internalRemarks: trimStr(b.internalRemarks ?? existing?.internalRemarks ?? ''),
      programProject: trimStr(b.programProject ?? existing?.programProject ?? ''),
      model: modelOrPart,
      partNumber: modelOrPart,
      defaultPerUnitCost: legacyUnit,
      defaultInvoiceAmount: toNum(
        b.defaultInvoiceAmount ?? existing?.defaultInvoiceAmount,
        0
      ),
    };
  },
  excel: {
    filename: 'Products.xlsx',
    sheetName: 'Products',
    preserveImportCode: true,
    headers: PRODUCT_EXPORT_HEADERS,
    sampleHeaders: PRODUCT_SAMPLE_HEADERS,
    sampleFilename: 'Products_Sample.xlsx',
    sampleSheets: buildProductSampleSheets(),
    prepareExportDocs: async (docs) => {
      const uoms = await LogisticsUom.find({ isDeleted: false });
      const byId = Object.fromEntries(uoms.map((u) => [String(u._id), u]));
      const assocIds = [
        ...new Set(
          (docs || []).flatMap((doc) =>
            (Array.isArray(doc.associatedProductIds) ? doc.associatedProductIds : [])
              .map((id) => String(id || '').trim())
              .filter(Boolean)
          )
        ),
      ];
      const assocRows = assocIds.length
        ? await LogisticsProduct.find({ _id: { $in: assocIds }, isDeleted: false })
        : [];
      const assocById = Object.fromEntries(assocRows.map((p) => [String(p._id), p]));
      return docs.map((doc) => ({
        ...doc,
        _uom: byId[String(doc.uomId)] || null,
        _associatedProducts: (Array.isArray(doc.associatedProductIds) ? doc.associatedProductIds : [])
          .map((id) => assocById[String(id)])
          .filter(Boolean),
      }));
    },
    rowFromDoc: (r) => {
      const uom = r._uom;
      const uomLabel = uom
        ? uom.name && uom.code
          ? `${uom.name} (${uom.code})`
          : uom.name || uom.code
        : '';
      const tracking =
        r.trackingKind === 'None' || !r.trackingKind
          ? 'Quantity'
          : r.trackingKind === 'Batch'
            ? 'Batch'
            : 'Serial Number';
      const cascade = decomposeProductTypeForExport(r.productType, r.productClassification);
      const associated = r._associatedProducts || [];
      return [
        cascade.classification,
        cascade.categoryKind,
        r.productCategory || '',
        r.brand || r.manufacturer,
        r.model || r.partNumber || '',
        r.name || '',
        r.code,
        uomLabel,
        tracking,
        r.expiryApplicable ? 'Yes' : 'No',
        r.productType === 'Consumable' ? r.reorderLevel ?? r.minStock ?? 0 : '',
        r.isActive === false ? 'Inactive' : 'Active',
        formatAssociatedProductsForExport(associated, 'code'),
        formatAssociatedProductsForExport(associated, 'name'),
      ];
    },
    sampleRows: PRODUCT_SAMPLE_ROWS,
    importColumns: PRODUCT_IMPORT_COLUMNS,
    importTransform: async (body) => {
      const modelVariantName = trimStr(body.model) || trimStr(body.name);
      body.model = modelVariantName;
      body.partNumber = modelVariantName;
      const brand = trimStr(body.brand);
      body.manufacturer = brand;
      body.name =
        trimStr(body.name) ||
        (brand && modelVariantName ? `${brand} — ${modelVariantName}` : modelVariantName);
      const uomText = parseImportedUomText(body.uom, body.uomCode, body.uomName);
      if (uomText) {
        body.uomId = await resolveUomIdByText(uomText);
      }
      delete body.uom;
      delete body.uomName;
      delete body.uomCode;

      const classificationRaw = trimStr(body.productClassification);
      const categoryKindRaw = trimStr(body.productCategoryKind);
      if (classificationRaw || categoryKindRaw) {
        const composed = composeProductTypeFromCascade(
          classificationRaw || 'Medical',
          categoryKindRaw
        );
        if (composed) {
          body.productType = composed;
        } else if (categoryKindRaw) {
          // Legacy samples put product type in the Product Category column.
          const asType = resolveProductType(categoryKindRaw);
          if (asType && IN_OUT_PRODUCT_TYPES.includes(asType)) {
            body.productType = asType;
          }
        }
      }
      body.productType = resolveProductType(body.productType) || body.productType;
      if (classificationRaw) {
        body.productClassification = resolveProductClassificationValue(
          classificationRaw,
          body.productType
        );
      }
      if (body.productType === 'Medical Device') {
        body.productCategory =
          resolveMedicalDeviceProductCategory(body.productCategory) || 'BMD';
      }
      if (body.productType !== 'Consumable') {
        body.reorderLevel = 0;
        body.minStock = 0;
      }
      const trackingRaw = trimStr(body.trackingKind);
      if (trackingRaw) {
        const trackingAliases = {
          Quantity: 'None',
          Qty: 'None',
          None: 'None',
          Batch: 'Batch',
          Serial: 'Serial',
          'Serial Number': 'Serial',
          SerialNumber: 'Serial',
          'Batch + Serial': 'Serial',
          'Batch and Serial': 'Serial',
        };
        body.trackingKind =
          trackingAliases[trackingRaw] ||
          Object.entries(trackingAliases).find(
            ([k]) => k.toLowerCase() === trackingRaw.toLowerCase()
          )?.[1] ||
          trackingRaw;
      }
      return body;
    },
  },
});

router.post(
  '/products/bulk',
  canMaster,
  asyncHandler(async (req, res) => {
    const action = trimStr(req.body.action).toLowerCase();
    const ids = Array.isArray(req.body.ids) ? req.body.ids.filter(Boolean) : [];
    if (!ids.length) throw new AppError('ids are required', 400, 'VALIDATION_ERROR');
    if (!['activate', 'deactivate', 'delete'].includes(action)) {
      throw new AppError('action must be activate, deactivate, or delete', 400, 'VALIDATION_ERROR');
    }
    const rows = await LogisticsProduct.find({ _id: { $in: ids }, isDeleted: false });
    let updated = 0;
    let bulkDeletionReason = null;
    if (action === 'delete') {
      // Same rule as deleting one product: edit rights alone are not enough.
      if (!userCanDeleteRecords(req.user, req.permissions)) {
        throw new AppError('Forbidden', 403, 'FORBIDDEN');
      }
      const { requireDeletionReason } = await import('../deletion/deletionRemark.js');
      bulkDeletionReason = requireDeletionReason(req);
    }
    for (const row of rows) {
      if (action === 'delete') {
        const before = row.toObject ? row.toObject() : { ...row };
        const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
        await commitUserSoftDeletion({
          req,
          collection: 'logistics_products',
          doc: row,
          before,
          module: 'logistics',
          entityType: 'LogisticsProduct',
          action: 'LogisticsProduct.BULK_DELETE',
          deletionReason: bulkDeletionReason,
        });
        updated += 1;
        continue;
      }
      if (action === 'activate') row.isActive = true;
      else if (action === 'deactivate') row.isActive = false;
      row.updatedBy = req.user._id;
      await row.save();
      updated += 1;
      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: `LogisticsProduct.BULK_${action.toUpperCase()}`,
        entityType: 'LogisticsProduct',
        entityId: row._id,
        requestId: req.requestId,
      });
    }
    res.json({ data: { updated, action, ids: rows.map((r) => r._id) } });
  })
);

router.post(
  '/products/:id/files',
  canMaster,
  productFiles,
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.anySafe),
  asyncHandler(async (req, res) => {
    const row = await LogisticsProduct.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Product not found', 404);
    const slot = trimStr(req.body.slot || 'image');
    const docs = row.documents && typeof row.documents === 'object' ? { ...row.documents } : {};
    if (!Array.isArray(docs.images)) docs.images = [];

    const single = fileRefFromMulter(req.files?.file?.[0]);
    const extras = (req.files?.images || []).map(fileRefFromMulter).filter(Boolean);

    if (slot === 'image') {
      if (!single) throw new AppError('file is required', 400, 'VALIDATION_ERROR');
      row.image = single;
    } else if (slot === 'images') {
      if (!extras.length && !single) {
        throw new AppError('images are required', 400, 'VALIDATION_ERROR');
      }
      docs.images = [...docs.images, ...(extras.length ? extras : [single])];
      row.documents = docs;
      if (!row.image && docs.images.length) row.image = docs.images[0];
    } else if (['datasheet', 'userManual', 'warranty', 'compliance', 'sop'].includes(slot)) {
      if (!single) throw new AppError('file is required', 400, 'VALIDATION_ERROR');
      docs[slot] = single;
      row.documents = docs;
    } else {
      throw new AppError(`Unknown file slot: ${slot}`, 400, 'VALIDATION_ERROR');
    }

    row.updatedBy = req.user._id;
    await row.save();
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'LogisticsProduct.FILE_UPLOAD',
      entityType: 'LogisticsProduct',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });
    res.json({ data: withSignedLogisticsFiles(row) });
  })
);

router.delete(
  '/products/:id/files',
  canMaster,
  asyncHandler(async (req, res) => {
    const row = await LogisticsProduct.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Product not found', 404);
    const filename = trimStr(req.body?.filename || req.query?.filename);
    if (!filename) throw new AppError('filename is required', 400, 'VALIDATION_ERROR');

    const docs = row.documents && typeof row.documents === 'object' ? { ...row.documents } : {};
    if (!Array.isArray(docs.images)) docs.images = [];

    if (row.image?.filename === filename) row.image = null;
    docs.images = docs.images.filter((img) => img?.filename !== filename);
    row.documents = docs;
    if (!row.image && docs.images.length) row.image = docs.images[0];

    row.updatedBy = req.user._id;
    await row.save();
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'LogisticsProduct.FILE_DELETE',
      entityType: 'LogisticsProduct',
      entityId: row._id,
      requestId: req.requestId,
    });
    res.json({ data: withSignedLogisticsFiles(row) });
  })
);

registerMasterCrud({
  path: 'uoms',
  Model: LogisticsUom,
  entityType: 'LogisticsUom',
  codePrefix: 'UOM',
  normalize: (b) => ({
    code: trimStr(b.code).toUpperCase(),
    name: trimStr(b.name),
    isActive: b.isActive !== false,
  }),
});

registerMasterCrud({
  path: 'stock-statuses',
  Model: LogisticsStockStatus,
  entityType: 'LogisticsStockStatus',
  systemProtected: true,
  codePrefix: 'STS',
  normalize: (b) => ({
    code: trimStr(b.code).toUpperCase().replace(/\s+/g, '_'),
    name: trimStr(b.name),
    isActive: b.isActive !== false,
  }),
});

registerMasterCrud({
  path: 'movement-types',
  Model: LogisticsMovementType,
  entityType: 'LogisticsMovementType',
  systemProtected: true,
  codePrefix: 'MVT',
  normalize: (b) => ({
    code: trimStr(b.code).toUpperCase(),
    name: trimStr(b.name),
    direction: String(b.direction || 'IN').toUpperCase() === 'OUT' ? 'OUT' : 'IN',
    isActive: b.isActive !== false,
  }),
});

registerMasterCrud({
  path: 'reason-codes',
  Model: LogisticsReasonCode,
  entityType: 'LogisticsReasonCode',
  systemProtected: true,
  codePrefix: 'RSN',
  normalize: (b) => ({
    code: trimStr(b.code).toUpperCase(),
    name: trimStr(b.name),
    isActive: b.isActive !== false,
  }),
});

registerMasterCrud({
  path: 'expense-categories',
  renameKind: 'expenseCategory',
  Model: LogisticsExpenseCategory,
  entityType: 'LogisticsExpenseCategory',
  canRead: canReadExpenseMaster,
  searchFields: ['name', 'code'],
  required: ['code', 'name'],
  normalize: (b) => ({
    code: trimStr(b.code).toUpperCase().replace(/\s+/g, ''),
    name: trimStr(b.name),
    isActive: b.isActive !== false,
  }),
  excel: {
    filename: 'Expense_Master_Categories.xlsx',
    sheetName: 'Expense Categories',
    headers: EXPENSE_CATEGORY_HEADERS,
    sampleHeaders: EXPENSE_CATEGORY_SAMPLE_HEADERS,
    rowFromDoc: (r) => [r.code, r.name, r.isActive === false ? 'No' : 'Yes'],
    sampleRows: EXPENSE_CATEGORY_SAMPLE_ROWS,
    importColumns: EXPENSE_CATEGORY_IMPORT_COLUMNS,
  },
});

registerMasterCrud({
  path: 'expense-types',
  Model: LogisticsExpenseType,
  entityType: 'LogisticsExpenseType',
  searchFields: ['name'],
  required: ['name'],
  normalize: (b) => ({
    name: trimStr(b.name),
    isActive: b.isActive !== false,
  }),
});

registerMasterCrud({
  path: 'expense-subcategories',
  renameKind: 'expenseSubCategory',
  Model: LogisticsExpenseSubCategory,
  entityType: 'LogisticsExpenseSubCategory',
  canRead: canReadExpenseMaster,
  searchFields: ['name', 'categoryName'],
  required: ['categoryId', 'name'],
  normalize: (b) => ({
    categoryId: b.categoryId,
    categoryName: trimStr(b.categoryName),
    name: trimStr(b.name),
    isActive: b.isActive !== false,
  }),
});

router.get(
  '/expense-master',
  canReadExpenseMaster,
  asyncHandler(async (_req, res) => {
    const [expenseCategories, expenseSubCategories] = await Promise.all([
      LogisticsExpenseCategory.find({ isDeleted: false, isActive: true }).sort('name'),
      LogisticsExpenseSubCategory.find({ isDeleted: false, isActive: true }).sort('name'),
    ]);
    expenseCategories.sort((a, b) =>
      String(a.name || '').localeCompare(String(b.name || ''))
    );
    res.json({ data: { expenseCategories, expenseSubCategories } });
  })
);

router.get(
  '/meta',
  canReadMasters,
  asyncHandler(async (_req, res) => {
    const now = Date.now();
    if (logisticsMetaCache.data && now - logisticsMetaCache.at < LOGISTICS_META_TTL_MS) {
      return res.json(logisticsMetaCache.data);
    }
    const [warehouses, categories, uoms, statuses, movementTypes, reasonCodes, expenseCategories, expenseTypes, expenseSubCategories, products, parties, transporters] =
      await Promise.all([
        LogisticsWarehouse.find({ isDeleted: false, isActive: true }).sort('name').limit(500),
        LogisticsCategory.find({ isDeleted: false, isActive: true }).sort('name').limit(500),
        LogisticsUom.find({ isDeleted: false, isActive: true }).sort('name').limit(200),
        LogisticsStockStatus.find({ isDeleted: false, isActive: true }).sort('name').limit(100),
        LogisticsMovementType.find({ isDeleted: false, isActive: true }).sort('name').limit(100),
        LogisticsReasonCode.find({ isDeleted: false, isActive: true }).sort('name').limit(200),
        LogisticsExpenseCategory.find({ isDeleted: false, isActive: true }).sort('name').limit(200),
        LogisticsExpenseType.find({ isDeleted: false, isActive: true }).sort('name').limit(200),
        LogisticsExpenseSubCategory.find({ isDeleted: false, isActive: true }).sort('name').limit(1000),
        LogisticsProduct.find({ isDeleted: false, isActive: true }).sort('name').limit(500),
        LogisticsSupplier.find({ isDeleted: false, isActive: true }).sort('name').limit(500),
        LogisticsTransporter.find({ isDeleted: false, isActive: true }).sort('name').limit(200),
      ]);
    const suppliers = parties.filter((p) => p.partyType !== 'Vendor');
    const vendors = parties.filter((p) => p.partyType === 'Vendor');
    const expenseOrder = new Map(
      DEFAULT_EXPENSE_CATEGORIES.map((c, i) => [c.name.toLowerCase(), i])
    );
    expenseCategories.sort((a, b) => {
      if (!expenseOrder.size) {
        return String(a.name || '').localeCompare(String(b.name || ''));
      }
      const ai = expenseOrder.has(String(a.name || '').toLowerCase())
        ? expenseOrder.get(String(a.name || '').toLowerCase())
        : 999;
      const bi = expenseOrder.has(String(b.name || '').toLowerCase())
        ? expenseOrder.get(String(b.name || '').toLowerCase())
        : 999;
      if (ai !== bi) return ai - bi;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
    const slimProducts = products.map((p) => ({
      _id: p._id,
      name: p.name,
      sku: p.sku,
      productType: p.productType,
      categoryId: p.categoryId,
      uomId: p.uomId,
      isActive: p.isActive,
    }));
    const payload = {
      data: {
        locationLevels: LOCATION_LEVELS,
        warehouses,
        categories,
        uoms,
        statuses,
        movementTypes,
        reasonCodes,
        expenseCategories,
        expenseTypes,
        expenseSubCategories,
        products: slimProducts,
        suppliers,
        vendors,
        transporters,
        inOut: {
          entryTypes: IN_OUT_ENTRY_TYPES,
          productTypes: IN_OUT_PRODUCT_TYPES,
          productClassifications: ['Medical', 'Non-Medical'],
          productCategoryKinds: [
            'Device',
            'Peripheral',
            'Document',
            'Consumable',
            'Spare Part',
            'Other',
          ],
          inventoryTypes: PRODUCT_INVENTORY_TYPES,
          gstRatePresets: GST_RATE_PRESETS,
          trackingByProduct: PRODUCT_TRACKING_TYPE,
          categoryDefaults: PRODUCT_CATEGORY_DEFAULTS,
          trackingKinds: PRODUCT_TRACKING_KINDS,
          statusByProduct: PRODUCT_STATUS_OPTIONS,
          productRequired: PRODUCT_REQUIRED_FIELDS,
          entryRequired: ENTRY_REQUIRED_FIELDS,
          defaultProcess: IN_OUT_DEFAULT_PROCESS,
          processes: IN_OUT_PROCESSES,
          statuses: IN_OUT_STATUSES,
          modes: IN_OUT_MODES,
          deliveryModes: DELIVERY_MODES,
          courierModes: COURIER_DELIVERY_MODES,
          trackingTypes: IN_OUT_TRACKING_TYPES,
          adjustmentTypes: ADJUSTMENT_TYPES,
          adjustmentReasons: ADJUSTMENT_REASONS,
          shortExpiryApprovalMonths: SHORT_EXPIRY_APPROVAL_MONTHS,
          deviceConditions: DEVICE_CONDITIONS,
          inspectionStatuses: INSPECTION_STATUSES,
          documentTypes: DOCUMENT_TYPES,
          defaultWarehouseName: DEFAULT_WAREHOUSE_NAME,
          outwardDispatchStatuses: OUTWARD_DISPATCH_STATUSES,
          outwardDeliveryOutcomes: OUTWARD_DELIVERY_OUTCOMES,
          outwardTerminalDispatchStatuses: OUTWARD_TERMINAL_DISPATCH_STATUSES,
          outwardInProgressFilterValues: OUTWARD_IN_PROGRESS_FILTER_VALUES,
          goodsIssuePipelineStages: GOODS_ISSUE_PIPELINE_STAGES,
          goodsIssueKinds: ['Fresh Dispatch', 'Inter Transfer', 'Recall / Pickup'],
        },
      },
    };
    logisticsMetaCache = { at: now, data: payload };
    res.json(payload);
  })
);

/** Canonical short TXN nomenclature: TXN-00001, TXN-00002, … */
const TXN_KEY_RE = /^TXN-\d{1,8}$/i;

function isCanonicalTxnKey(value) {
  return TXN_KEY_RE.test(trimStr(value));
}

function isOpaqueClientTxnKey(value) {
  const v = trimStr(value);
  if (!v) return false;
  if (isCanonicalTxnKey(v)) return false;
  // UUIDs, legacy out-/inout-/pkg- keys, long random stamps — idempotency only
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return true;
  if (/^(out|inout|pkg|in)-/i.test(v)) return true;
  return v.length > 16;
}

async function allocateInOutTxnKey() {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const allocated = await nextSequence('logisticsInOutTxn', 'TXN', { digits: 5 });
    const clash = await LogisticsInOutEntry.findOne({
      uniqueKey: allocated,
      isDeleted: false,
    });
    if (!clash) return allocated;
  }
  throw new AppError('Could not allocate a unique TXN', 500, 'CODE_ALLOCATION');
}

function resolveEntryType(raw) {
  const v = trimStr(raw);
  return IN_OUT_ENTRY_TYPE_ALIASES[v] || v;
}

function resolveMedicalDeviceProductCategory(raw) {
  const v = trimStr(raw);
  if (!v) return '';
  if (MEDICAL_DEVICE_PRODUCT_CATEGORIES.includes(v)) return v;
  if (MEDICAL_DEVICE_CATEGORY_ALIASES[v]) return MEDICAL_DEVICE_CATEGORY_ALIASES[v];
  const hit = Object.entries(MEDICAL_DEVICE_CATEGORY_ALIASES).find(
    ([k]) => k.toLowerCase() === v.toLowerCase()
  );
  return hit?.[1] || '';
}

function resolveProductType(raw) {
  const v = trimStr(raw);
  if (!v) return '';
  if (IN_OUT_PRODUCT_TYPE_ALIASES[v]) return IN_OUT_PRODUCT_TYPE_ALIASES[v];
  const hit = Object.entries(IN_OUT_PRODUCT_TYPE_ALIASES).find(
    ([k]) => k.toLowerCase() === v.toLowerCase()
  );
  if (hit) return hit[1];
  if (IN_OUT_PRODUCT_TYPES.includes(v)) return v;
  return v;
}

function resolveProductClassificationValue(raw, productType) {
  const v = trimStr(raw);
  if (v === 'Medical' || v === 'Non-Medical') return v;
  const type = resolveProductType(productType);
  if (type === 'Non-Medical Device') return 'Non-Medical';
  if (type === 'Medical Device') return 'Medical';
  if (/^non[-\s]?medical/i.test(v)) return 'Non-Medical';
  if (/^medical/i.test(v)) return 'Medical';
  return 'Medical';
}

function composeProductTypeFromCascade(classification, categoryKind) {
  const cls = resolveProductClassificationValue(classification, '');
  const kind = trimStr(categoryKind);
  const kindNorm =
    {
      Device: 'Device',
      Devices: 'Device',
      Peripheral: 'Peripheral',
      Prepheral: 'Peripheral',
      Document: 'Document',
      Documents: 'Document',
      Consumable: 'Consumable',
      Consumables: 'Consumable',
      'Spare Part': 'Spare Part',
      'Spare Parts': 'Spare Part',
      'Spart Part': 'Spare Part',
      Other: 'Other',
      Others: 'Other',
    }[kind] || kind;
  if (kindNorm === 'Device') {
    return cls === 'Non-Medical' ? 'Non-Medical Device' : 'Medical Device';
  }
  if (kindNorm === 'Peripheral') return 'Peripheral';
  if (kindNorm === 'Document') return 'Document';
  if (kindNorm === 'Consumable') return 'Consumable';
  if (kindNorm === 'Spare Part') return 'Spare Part';
  if (kindNorm === 'Other') return 'Other';
  return '';
}

/** Split stored productType (+ classification) for export columns. */
function decomposeProductTypeForExport(productType, productClassification = '') {
  const type = resolveProductType(productType);
  const storedCls = resolveProductClassificationValue(productClassification, type);
  if (type === 'Medical Device') {
    return { classification: 'Medical', categoryKind: 'Device' };
  }
  if (type === 'Non-Medical Device') {
    return { classification: 'Non-Medical', categoryKind: 'Device' };
  }
  let categoryKind = 'Other';
  if (type === 'Peripheral') categoryKind = 'Peripheral';
  else if (type === 'Document') categoryKind = 'Document';
  else if (type === 'Consumable') categoryKind = 'Consumable';
  else if (type === 'Spare Part') categoryKind = 'Spare Part';
  else if (type === 'Other') categoryKind = 'Other';
  return {
    classification: storedCls || 'Medical',
    categoryKind,
  };
}

function resolveInventoryType(raw) {
  const v = trimStr(raw);
  if (!v) return '';
  if (PRODUCT_INVENTORY_TYPES.includes(v)) return v;
  if (PRODUCT_INVENTORY_TYPE_ALIASES[v]) return PRODUCT_INVENTORY_TYPE_ALIASES[v];
  const hit = Object.entries(PRODUCT_INVENTORY_TYPE_ALIASES).find(
    ([k]) => k.toLowerCase() === v.toLowerCase()
  );
  return hit?.[1] || v;
}

function parseImportedUomText(...candidates) {
  for (const raw of candidates) {
    const value = trimStr(raw);
    if (!value) continue;
    const paren = value.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
    if (paren) {
      return trimStr(paren[2]) || trimStr(paren[1]);
    }
    return value;
  }
  return '';
}

async function resolveUomIdByText(raw) {
  let value = trimStr(raw);
  if (!value) return null;
  const alias = UOM_LEGACY_CODE_ALIASES[value.toUpperCase()];
  if (alias) value = alias;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const uom = await LogisticsUom.findOne({
    isDeleted: false,
    $or: [
      { code: new RegExp(`^${escaped}$`, 'i') },
      { name: new RegExp(`^${escaped}$`, 'i') },
    ],
  });
  if (!uom) {
    throw new AppError(`UOM not found: ${value}`, 400, 'VALIDATION_ERROR');
  }
  return uom._id;
}

function resolveDeliveryMode(raw) {
  const value = trimStr(raw);
  const canonical = DELIVERY_MODES.find(
    (mode) => mode.toLowerCase() === value.toLowerCase()
  );
  if (canonical) return canonical;
  const alias = Object.entries(DELIVERY_MODE_ALIASES).find(
    ([key]) => key.toLowerCase() === value.toLowerCase()
  );
  return alias?.[1] || value;
}

function entryTypeFilterValues(entryType) {
  const canonical = resolveEntryType(entryType);
  const legacy = Object.entries(IN_OUT_ENTRY_TYPE_ALIASES)
    .filter(([, v]) => v === canonical)
    .map(([k]) => k);
  return [...new Set([canonical, ...legacy])];
}

function entryTypeLedgerDefaults(entryType, qty, adjustmentType) {
  const canonical = resolveEntryType(entryType);
  const raw = Number(qty) || 0;
  const abs = Math.abs(raw);
  switch (canonical) {
    case 'Outward':
      return { direction: 'OUT', movementTypeCode: 'DISPATCH', quantityDelta: -abs };
    case 'Transfer':
      return { direction: 'OUT', movementTypeCode: 'TRF_OUT', quantityDelta: -abs };
    case 'Return':
      return { direction: 'IN', movementTypeCode: 'RETURN', quantityDelta: abs };
    case 'Stock Adjustment': {
      const decrease = adjustmentType === 'Decrease' || raw < 0;
      return {
        direction: decrease ? 'OUT' : 'IN',
        movementTypeCode: decrease ? 'ADJUST_OUT' : 'ADJUST_IN',
        quantityDelta: decrease ? -abs : abs,
      };
    }
    case 'Inward':
    default:
      return { direction: 'IN', movementTypeCode: 'GRN', quantityDelta: abs };
  }
}

function numOr(v, fallback = 0) {
  if (v === '' || v == null) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function boolish(v, fallback = false) {
  if (v === true || v === 'true' || v === '1' || v === 'yes') return true;
  if (v === false || v === 'false' || v === '0' || v === 'no') return false;
  return fallback;
}

function displayItemName(body) {
  return (
    trimStr(body.productName) ||
    trimStr(body.deviceName) ||
    trimStr(body.itemName) ||
    trimStr(body.partName) ||
    trimStr(body.accessoryName) ||
    trimStr(body.documentNumber) ||
    'Inventory item'
  );
}

function normalizeInOutBody(body, existing = null, actor = null) {
  const entryType = resolveEntryType(body.entryType || existing?.entryType || 'Inward');
  if (!IN_OUT_ENTRY_TYPES.includes(entryType)) {
    throw new AppError(
      `Entry Type must be one of: ${IN_OUT_ENTRY_TYPES.join(', ')}`,
      400,
      'VALIDATION_ERROR'
    );
  }

  const productType = resolveProductType(
    body.productType ?? body.inventoryType ?? existing?.productType ?? existing?.inventoryType ?? ''
  );
  if (!productType || !IN_OUT_PRODUCT_TYPES.includes(productType)) {
    throw new AppError(
      `Product Category must be one of: ${IN_OUT_PRODUCT_TYPES.join(', ')}`,
      400,
      'VALIDATION_ERROR'
    );
  }

  const catDefaults = PRODUCT_CATEGORY_DEFAULTS[productType] || {
    expiryApplicable: false,
    trackingKind: 'None',
  };

  const expiryApplicable = boolish(
    body.expiryApplicable ?? existing?.expiryApplicable,
    catDefaults.expiryApplicable
  );
  let trackingKind =
    trimStr(body.trackingKind ?? existing?.trackingKind ?? '') || catDefaults.trackingKind;
  if (!PRODUCT_TRACKING_KINDS.includes(trackingKind)) trackingKind = catDefaults.trackingKind;

  const statusOptions = PRODUCT_STATUS_OPTIONS[productType] || ['Available'];
  const status = trimStr(body.status ?? existing?.status ?? '') || statusOptions[0];

  const qty = numOr(body.qty ?? existing?.qty, 0);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new AppError('Quantity is required and must be greater than zero', 400, 'VALIDATION_ERROR');
  }

  const transactionDateTime =
    trimStr(body.transactionDateTime ?? existing?.transactionDateTime ?? '') ||
    new Date().toISOString().slice(0, 16);
  const transactionDate =
    trimStr(body.transactionDate ?? existing?.transactionDate ?? '') ||
    transactionDateTime.slice(0, 10);

  const recipientName = trimStr(
    body.recipientName ??
      body.employeeName ??
      body.name ??
      body.issuedTo ??
      existing?.recipientName ??
      existing?.employeeName ??
      existing?.name ??
      ''
  );
  const productName = trimStr(body.productName ?? existing?.productName ?? '');
  if (!productName && !body.productId && !existing?.productId) {
    throw new AppError('Product Name is required. Select a product from Masters.', 400, 'VALIDATION_ERROR');
  }

  const deliveryMode =
    resolveDeliveryMode(
      body.deliveryMode ?? body.mode ?? existing?.deliveryMode ?? existing?.mode ?? ''
    ) || 'Hand Delivery';
  if (deliveryMode && /^other$/i.test(deliveryMode)) {
    throw new AppError('Enter a specific Delivery Mode instead of Other', 400, 'VALIDATION_ERROR');
  }

  const awbNumber = trimStr(body.awbNumber ?? existing?.awbNumber ?? '');
  const packageStatusEarly = resolvePackageStatus(body.packageStatus ?? existing?.packageStatus ?? '');
  const dispatchEarly = trimStr(body.dispatchStatus ?? existing?.dispatchStatus ?? '');
  // AWB is captured at Book POD — not required while preparing the package
  const awbDeferred =
    Boolean(packageStatusEarly) ||
    dispatchEarly === OUTWARD_OPEN_DISPATCH_STATUS ||
    dispatchEarly === OUTWARD_PACKED_DISPATCH_STATUS ||
    !dispatchEarly;
  if (COURIER_DELIVERY_MODES.includes(deliveryMode) && !awbNumber && !awbDeferred) {
    throw new AppError('AWB Number is required for courier deliveries', 400, 'VALIDATION_ERROR');
  }

  const batchOrSerial = trimStr(
    body.batchOrSerial ?? body.serialNumber ?? body.batchNumber ?? existing?.batchOrSerial ?? ''
  );
  const tracked = trackingKind !== 'None';
  if (tracked && !batchOrSerial) {
    throw new AppError(
      `Batch / Serial Number is required for ${trackingKind} items`,
      400,
      'VALIDATION_ERROR'
    );
  }

  const expiryDate = trimStr(body.expiryDate ?? body.expDate ?? existing?.expiryDate ?? '');
  if (expiryApplicable && !expiryDate) {
    throw new AppError('Expiry Date is required when Expiry Applicable is Yes', 400, 'VALIDATION_ERROR');
  }

  const isInbound =
    entryType === 'Inward' ||
    entryType === 'Return' ||
    /^inward/i.test(entryType);
  const needsShortExpiryApproval =
    isInbound && expiryDate && requiresShortExpiryApproval(expiryDate, transactionDate);
  const approvedBy = trimStr(body.approvedBy ?? existing?.approvedBy ?? '');
  if (needsShortExpiryApproval && !approvedBy) {
    throw new AppError(
      `Expiry is under ${SHORT_EXPIRY_APPROVAL_MONTHS} months. Inward requires approval (Approved By).`,
      400,
      'SHORT_EXPIRY_APPROVAL_REQUIRED'
    );
  }

  const serialNumber =
    trackingKind === 'Serial' || trackingKind === 'Batch + Serial' ? batchOrSerial : '';
  const batchNumber =
    trackingKind === 'Batch' || trackingKind === 'Batch + Serial' ? batchOrSerial : '';

  const clientTxn = trimStr(body.uniqueKey ?? '');
  const existingTxn = trimStr(existing?.uniqueKey ?? '');
  let uniqueKey = existingTxn;
  if (!uniqueKey) {
    if (isCanonicalTxnKey(clientTxn)) uniqueKey = clientTxn.toUpperCase();
    // else leave blank — create route allocates TXN-#####
  }
  const idempotencyKey = trimStr(
    body.idempotencyKey ??
      existing?.idempotencyKey ??
      (isOpaqueClientTxnKey(clientTxn) ? clientTxn : '')
  );

  const row = {
    uniqueKey,
    idempotencyKey,
    entryType,
    productType,
    inventoryType: productType,
    trackingType: trackingKind,
    trackingKind,
    expiryApplicable,
    transactionDate,
    transactionDateTime,
    warehouseId: body.warehouseId || existing?.warehouseId || null,
    sourceWarehouseId: body.sourceWarehouseId || body.warehouseId || existing?.sourceWarehouseId || null,
    fromLocationId: body.fromLocationId || existing?.fromLocationId || null,
    toLocationId: body.toLocationId || existing?.toLocationId || null,
    empId: trimStr(body.empId ?? existing?.empId ?? ''),
    employeeName: recipientName,
    recipientName,
    name: recipientName,
    contactId: body.contactId || existing?.contactId || null,
    number: trimStr(body.number ?? existing?.number ?? ''),
    state: trimStr(body.state ?? existing?.state ?? ''),
    city: trimStr(body.city ?? existing?.city ?? ''),
    remark: trimStr(body.remark ?? existing?.remark ?? ''),
    status,
    createdBy: existing?.createdBy || actor?.email || actor?.fullName || '',
    createdById: existing?.createdById || actor?._id || null,

    productId: body.productId || existing?.productId || null,
    productName: productName || existing?.productName || '',
    programProject: trimStr(body.programProject ?? existing?.programProject ?? ''),
    processId: body.processId || existing?.processId || null,
    processName: trimStr(body.processName ?? body.process ?? existing?.processName ?? ''),
    supplierId: body.supplierId || existing?.supplierId || null,
    transporterId: body.transporterId || existing?.transporterId || null,
    assetRequestId: body.assetRequestId || existing?.assetRequestId || null,
    assetRequestLineId:
      body.assetRequestLineId || existing?.assetRequestLineId || null,

    qty,
    uomId: body.uomId || existing?.uomId || null,
    perUnitCost: numOr(body.perUnitCost ?? existing?.perUnitCost, 0),
    invoiceAmount: numOr(body.invoiceAmount ?? existing?.invoiceAmount, 0),

    deviceName: productType.includes('Device') ? productName : trimStr(body.deviceName ?? ''),
    brand: trimStr(body.brand ?? existing?.brand ?? ''),
    model: trimStr(body.model ?? existing?.model ?? ''),
    serialNumber: serialNumber || trimStr(body.serialNumber ?? existing?.serialNumber ?? ''),
    assetId: trimStr(body.assetId ?? existing?.assetId ?? ''),
    imei: trimStr(body.imei ?? existing?.imei ?? ''),
    condition: trimStr(body.condition ?? existing?.condition ?? ''),
    warranty: trimStr(body.warranty ?? existing?.warranty ?? ''),

    itemName: productName,
    sku: trimStr(body.sku ?? existing?.sku ?? ''),
    batchNumber: batchNumber || trimStr(body.batchNumber ?? existing?.batchNumber ?? ''),
    batchOrSerial: tracked ? batchOrSerial : 'N/A',
    expiryDate: expiryApplicable ? expiryDate : '',
    description: trimStr(body.description ?? existing?.description ?? ''),

    partName: productName,
    partNumber: trimStr(body.partNumber ?? existing?.partNumber ?? ''),
    compatibleDevice: trimStr(body.compatibleDevice ?? existing?.compatibleDevice ?? ''),
    accessoryName: productName,

    documentType: trimStr(body.documentType ?? existing?.documentType ?? ''),
    documentNumber: trimStr(body.documentNumber ?? existing?.documentNumber ?? ''),
    agreementId: trimStr(body.agreementId ?? existing?.agreementId ?? ''),
    version: trimStr(body.version ?? existing?.version ?? ''),
    linkedAssetId: trimStr(body.linkedAssetId ?? existing?.linkedAssetId ?? ''),

    vendor: trimStr(body.vendor ?? existing?.vendor ?? ''),
    purchaseOrder: trimStr(body.purchaseOrder ?? existing?.purchaseOrder ?? ''),
    grnNumber: trimStr(body.grnNumber ?? existing?.grnNumber ?? ''),
    invoiceNumber: trimStr(body.invoiceNumber ?? existing?.invoiceNumber ?? ''),
    invoiceDate: trimStr(body.invoiceDate ?? existing?.invoiceDate ?? ''),
    awbNumber,
    courier: deliveryMode,
    deliveryMode,
    receivedBy: trimStr(body.receivedBy ?? existing?.receivedBy ?? ''),

    issuedTo: recipientName,
    department: trimStr(body.department ?? existing?.department ?? ''),
    expectedReturn: trimStr(body.expectedReturn ?? existing?.expectedReturn ?? ''),
    acknowledgementRequired: boolish(
      body.acknowledgementRequired ?? existing?.acknowledgementRequired,
      false
    ),
    dispatchStatus: (() => {
      const incoming = trimStr(body.dispatchStatus ?? '');
      if (incoming && OUTWARD_DISPATCH_STATUSES.includes(incoming)) return incoming;
      if (existing?.dispatchStatus) return existing.dispatchStatus;
      if (entryType === 'Outward' || entryType === 'Return') return OUTWARD_OPEN_DISPATCH_STATUS;
      return '';
    })(),
    deliveryOutcome: trimStr(body.deliveryOutcome ?? existing?.deliveryOutcome ?? ''),
    deliveredAt: trimStr(body.deliveredAt ?? existing?.deliveredAt ?? ''),
    closedAt: trimStr(body.closedAt ?? existing?.closedAt ?? ''),
    deliveryMarkedBy: trimStr(body.deliveryMarkedBy ?? existing?.deliveryMarkedBy ?? ''),
    logisticsKind: trimStr(body.logisticsKind ?? existing?.logisticsKind ?? ''),
    priority: trimStr(body.priority ?? existing?.priority ?? ''),
    preferredDate: trimStr(body.preferredDate ?? existing?.preferredDate ?? ''),
    packageStatus: resolvePackageStatus(body.packageStatus ?? existing?.packageStatus ?? ''),
    packageNote: trimStr(body.packageNote ?? existing?.packageNote ?? ''),
    packageWeight: trimStr(body.packageWeight ?? existing?.packageWeight ?? ''),
    packageLength: trimStr(body.packageLength ?? existing?.packageLength ?? ''),
    packageHeight: trimStr(body.packageHeight ?? existing?.packageHeight ?? ''),
    packageWidth: trimStr(body.packageWidth ?? existing?.packageWidth ?? ''),
    volumetricWeight: trimStr(body.volumetricWeight ?? existing?.volumetricWeight ?? ''),
    applicableWeight: trimStr(body.applicableWeight ?? existing?.applicableWeight ?? ''),
    declaredPrice: trimStr(body.declaredPrice ?? existing?.declaredPrice ?? ''),
    numberOfPieces: trimStr(body.numberOfPieces ?? existing?.numberOfPieces ?? '') || '1',
    toAddressLine2: trimStr(body.toAddressLine2 ?? existing?.toAddressLine2 ?? ''),
    riskSurcharge: (() => {
      const raw = trimStr(body.riskSurcharge ?? existing?.riskSurcharge ?? 'NO').toUpperCase();
      return raw === 'YES' ? 'YES' : 'NO';
    })(),
    contentType: trimStr(body.contentType ?? existing?.contentType ?? ''),
    serviceType: trimStr(body.serviceType ?? existing?.serviceType ?? ''),
    courierType: trimStr(body.courierType ?? existing?.courierType ?? ''),
    fromContactId: body.fromContactId || existing?.fromContactId || null,
    fromName: trimStr(body.fromName ?? existing?.fromName ?? ''),
    fromNumber: trimStr(body.fromNumber ?? existing?.fromNumber ?? ''),
    fromAddress: trimStr(body.fromAddress ?? existing?.fromAddress ?? ''),
    fromPinCode: trimStr(body.fromPinCode ?? existing?.fromPinCode ?? ''),
    fromCity: trimStr(body.fromCity ?? existing?.fromCity ?? ''),
    fromState: trimStr(body.fromState ?? existing?.fromState ?? ''),
    address: trimStr(body.address ?? body.toAddress ?? existing?.address ?? ''),
    pinCode: trimStr(body.pinCode ?? body.toPinCode ?? existing?.pinCode ?? ''),
    toAddress: trimStr(body.toAddress ?? existing?.toAddress ?? ''),

    destinationWarehouseId: body.destinationWarehouseId || existing?.destinationWarehouseId || null,
    transferReason: trimStr(body.transferReason ?? existing?.transferReason ?? ''),
    transferId: trimStr(body.transferId ?? existing?.transferId ?? ''),

    returnedFrom: recipientName,
    returnReason: trimStr(body.returnReason ?? existing?.returnReason ?? ''),
    inspectionStatus: trimStr(body.inspectionStatus ?? existing?.inspectionStatus ?? ''),
    restock: boolish(body.restock ?? existing?.restock, false),

    adjustmentType: trimStr(body.adjustmentType ?? existing?.adjustmentType ?? ''),
    adjustmentReason: trimStr(body.adjustmentReason ?? existing?.adjustmentReason ?? ''),
    approvedBy: needsShortExpiryApproval || approvedBy ? approvedBy : '',

    process: trimStr(
      body.processName ?? body.process ?? existing?.process ?? IN_OUT_DEFAULT_PROCESS[entryType] ?? ''
    ),
    mode: deliveryMode,
    expDate: expiryApplicable ? expiryDate : '',
    productPhoto: body.productPhoto ?? existing?.productPhoto ?? null,
    invoiceDoc: body.invoiceDoc ?? existing?.invoiceDoc ?? null,
    // Omit empty attachment arrays so PATCH cannot wipe existing files by accident.
    attachments:
      Array.isArray(body.attachments) && body.attachments.length > 0
        ? body.attachments
        : existing?.attachments || [],
    isActive: body.isActive !== false,
  };

  if (!row.processName) row.processName = row.process;

  return row;
}

async function enrichBodyFromProduct(body) {
  if (!body?.productId) return body;
  const product = await assertActiveMasterRef({
    Model: LogisticsProduct,
    id: body.productId,
    label: 'Logistics product',
  });
  return {
    ...body,
    productName: trimStr(body.productName) || productMasterAssetName(product) || product.name,
    productType: trimStr(body.productType) || product.productType,
    inventoryType: trimStr(body.inventoryType) || product.productType,
    sku: trimStr(body.sku) || product.sku || '',
    partNumber: trimStr(body.partNumber) || product.partNumber || '',
    brand: trimStr(body.brand) || product.brand || '',
    model: trimStr(body.model) || product.model || '',
    programProject: trimStr(body.programProject) || product.programProject || '',
    perUnitCost:
      body.perUnitCost !== undefined && body.perUnitCost !== ''
        ? body.perUnitCost
        : product.defaultPerUnitCost || 0,
    trackingKind: trimStr(body.trackingKind) || product.trackingKind || body.trackingKind,
    expiryApplicable:
      body.expiryApplicable !== undefined && body.expiryApplicable !== ''
        ? body.expiryApplicable
        : product.expiryApplicable,
  };
}

/**
 * Find the exact stock lot for a movement.
 * Never fall across a different batch/serial — that merges distinct inward lots.
 */
async function findStockForTxn(txn, warehouseId, { availableOnly = false } = {}) {
  const statusFilter = availableOnly ? { status: 'Available' } : {};
  const serial = lotSerialKey(txn.serialNumber);
  if (serial) {
    const bySerial = await LogisticsStockItem.findOne({
      serialNumber: serial,
      isDeleted: false,
      ...statusFilter,
    });
    if (bySerial) return bySerial;
    if (availableOnly) return null;
    return LogisticsStockItem.findOne({
      serialNumber: serial,
      isDeleted: false,
    });
  }

  const wh = warehouseId || null;
  const batch = lotBatchKey(txn.batchNumber);
  const expiry = lotExpiryKey(txn.expiryDate);
  const base = { isDeleted: false, ...statusFilter };
  if (wh) base.warehouseId = wh;

  const matchLotFields = (filter) => {
    const next = { ...filter };
    if (batch) next.batchNumber = batch;
    if (expiry) next.expiryDate = expiry;
    return next;
  };

  const findExact = async (filter) => {
    const exact = await LogisticsStockItem.findOne(matchLotFields(filter));
    if (exact) return exact;
    // Same batch without expiry stamped yet (legacy rows)
    if (batch && expiry) {
      const byBatch = await LogisticsStockItem.findOne({ ...filter, batchNumber: batch });
      if (byBatch && !lotExpiryKey(byBatch.expiryDate)) return byBatch;
    }
    return null;
  };

  if (txn.productId) {
    const hit = await findExact({ ...base, productId: txn.productId });
    if (hit) return hit;
    if (batch || expiry) return null;
    // Unbatched qty: only reuse an unbatched lot — never a batched one
    const rows = await LogisticsStockItem.find({ ...base, productId: txn.productId });
    const unbatched = rows.find((row) => isUnbatchedLot(row));
    if (unbatched) return unbatched;
    return null;
  }

  if (txn.sku) {
    const hit = await findExact({ ...base, sku: txn.sku });
    if (hit) return hit;
    if (batch || expiry) return null;
    const rows = await LogisticsStockItem.find({ ...base, sku: txn.sku });
    return rows.find((row) => isUnbatchedLot(row)) || null;
  }

  const name = displayItemName(txn);
  if (!name || name === 'Inventory item') return null;
  const hit = await findExact({ ...base, name });
  if (hit) return hit;
  if (batch || expiry) return null;
  const rows = await LogisticsStockItem.find({ ...base, name });
  return rows.find((row) => isUnbatchedLot(row)) || null;
}

/** Net available lots from applied In/Out movements (source of truth when stock rows were merged). */
async function computeNetLotsFromInOut({ productId = null, productName = '', warehouseId = null } = {}) {
  const nameWant = trimStr(productName);
  const filter = { isDeleted: false };
  if (productId) filter.productId = productId;
  else if (nameWant) filter.productName = nameWant;
  else return [];

  let rows = await LogisticsInOutEntry.find(filter);
  if ((!rows || !rows.length) && productId && nameWant) {
    rows = await LogisticsInOutEntry.find({ isDeleted: false, productName: nameWant });
  }

  const nets = new Map();
  for (const row of rows || []) {
    if (!row?.inventoryAppliedAt) continue;
    if (productId && row.productId && !idsEqual(row.productId, productId)) continue;
    if (!productId && nameWant && displayItemName(row) !== nameWant) continue;

    const entryType = resolveEntryType(row.entryType);
    if (entryType === 'Transfer') continue;

    const wh =
      entryType === 'Outward'
        ? row.sourceWarehouseId || row.warehouseId
        : row.warehouseId;
    if (warehouseId && wh && !idsEqual(wh, warehouseId)) continue;

    const ledger = entryTypeLedgerDefaults(entryType, row.qty, row.adjustmentType);
    const batchNumber = lotBatchKey(row.batchNumber) || null;
    const expiryDate = lotExpiryKey(row.expiryDate);
    const serialNumber = lotSerialKey(row.serialNumber) || null;
    const key = stockLotIdentityKey({ batchNumber, expiryDate, serialNumber });
    const prev = nets.get(key) || {
      productId: row.productId || productId || null,
      name: displayItemName(row),
      productType: row.productType || '',
      batchNumber,
      expiryDate,
      serialNumber,
      qty: 0,
      unitValue: Number(row.perUnitCost) || 0,
      warehouseId: wh || warehouseId || null,
    };
    prev.qty += Number(ledger.quantityDelta) || 0;
    if (row.perUnitCost) prev.unitValue = Number(row.perUnitCost) || prev.unitValue;
    nets.set(key, prev);
  }

  return [...nets.values()]
    .filter((lot) => Number(lot.qty) > 0)
    .sort((a, b) => {
      if (a.expiryDate && b.expiryDate) return a.expiryDate.localeCompare(b.expiryDate);
      if (a.expiryDate) return -1;
      if (b.expiryDate) return 1;
      return String(a.batchNumber || '').localeCompare(String(b.batchNumber || ''));
    });
}

/**
 * Rebuild Available stock rows for a product so each inward batch/expiry is its own lot.
 * Fixes historical merges where findStockForTxn reused another batch.
 */
async function syncStockLotsFromInOut({ productId = null, productName = '', warehouseId = null } = {}) {
  const expected = await computeNetLotsFromInOut({ productId, productName, warehouseId });
  const base = { isDeleted: false };
  if (warehouseId) base.warehouseId = warehouseId;
  if (productId) base.productId = productId;
  else if (productName) base.name = trimStr(productName);
  else return expected;

  const existing = await LogisticsStockItem.find(base);
  const matched = new Set();

  for (const lot of expected) {
    const hit = existing.find(
      (row) => stockLotIdentityKey(row) === stockLotIdentityKey(lot)
    );
    if (hit) {
      hit.quantity = Number(lot.qty) || 0;
      hit.status = 'Available';
      hit.batchNumber = lot.batchNumber;
      hit.expiryDate = lot.expiryDate || '';
      hit.serialNumber = lot.serialNumber;
      hit.productId = lot.productId || hit.productId || productId || null;
      hit.name = lot.name || hit.name;
      hit.productType = lot.productType || hit.productType;
      hit.warehouseId = warehouseId || hit.warehouseId || lot.warehouseId || null;
      if (lot.unitValue) hit.unitValue = lot.unitValue;
      await hit.save();
      matched.add(String(hit._id));
    } else {
      const created = await LogisticsStockItem.create({
        sku: '',
        productId: lot.productId || productId || null,
        name: lot.name || productName || 'Inventory item',
        serialNumber: lot.serialNumber,
        batchNumber: lot.batchNumber,
        warehouseId: warehouseId || lot.warehouseId || null,
        productType: lot.productType || '',
        status: 'Available',
        quantity: Number(lot.qty) || 0,
        unitValue: Number(lot.unitValue) || 0,
        expiryDate: lot.expiryDate || '',
        remarks: 'Reconciled from inward/outward',
        isActive: true,
      });
      matched.add(String(created._id));
    }
  }

  if (expected.length) {
    for (const row of existing) {
      if (matched.has(String(row._id))) continue;
      if ((Number(row.quantity) || 0) === 0) continue;
      // Clear orphan/merged leftovers so availability matches inward lots
      row.quantity = 0;
      await row.save();
    }
  }

  return expected;
}

async function listAvailableLots({
  productId = null,
  productName = '',
  warehouseId = null,
  repair = true,
} = {}) {
  const computed = await computeNetLotsFromInOut({ productId, productName, warehouseId });
  if (repair && computed.length) {
    await syncStockLotsFromInOut({ productId, productName, warehouseId });
    return computed;
  }
  if (computed.length) return computed;

  // Fall back to raw stock rows when there is no applied in/out history
  const base = { isDeleted: false, status: 'Available' };
  if (warehouseId) base.warehouseId = warehouseId;
  if (productId) base.productId = productId;
  else if (productName) base.name = trimStr(productName);
  else return [];

  let rows = await LogisticsStockItem.find(base);
  if ((!rows || !rows.length) && productId && productName) {
    rows = await LogisticsStockItem.find({
      isDeleted: false,
      status: 'Available',
      name: trimStr(productName),
      ...(warehouseId ? { warehouseId } : {}),
    });
  }
  if ((!rows || !rows.length) && warehouseId) {
    // Warehouse mismatch: still surface lots so UI is not empty after inward
    const loose = { isDeleted: false, status: 'Available' };
    if (productId) loose.productId = productId;
    else loose.name = trimStr(productName);
    rows = await LogisticsStockItem.find(loose);
  }

  const byKey = new Map();
  for (const row of rows || []) {
    const qty = Number(row.quantity) || 0;
    if (qty <= 0) continue;
    const key = stockLotIdentityKey(row);
    const prev = byKey.get(key);
    if (prev) prev.qty += qty;
    else {
      byKey.set(key, {
        productId: row.productId || productId || null,
        name: row.name || productName || '',
        productType: row.productType || '',
        batchNumber: lotBatchKey(row.batchNumber) || null,
        expiryDate: lotExpiryKey(row.expiryDate),
        serialNumber: lotSerialKey(row.serialNumber) || null,
        qty,
        unitValue: Number(row.unitValue) || 0,
        warehouseId: row.warehouseId || warehouseId || null,
      });
    }
  }
  return [...byKey.values()];
}

/** Sum Available qty for matching product/serial/batch in warehouse (goods issue guard). */
async function sumAvailableQty(txn, warehouseId) {
  const statusFilter = { status: 'Available' };
  const serial = lotSerialKey(txn.serialNumber);
  if (serial) {
    const rows = await LogisticsStockItem.find({
      serialNumber: serial,
      isDeleted: false,
      ...statusFilter,
    });
    return rows.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
  }

  const productId = txn.productId || null;
  const productName = displayItemName(txn);
  const batch = lotBatchKey(txn.batchNumber);
  const expiry = lotExpiryKey(txn.expiryDate);
  const nameForLookup = productName !== 'Inventory item' ? productName : '';

  // Read-only lot math from applied inward/outward (repairs merged stock on /inventory/lots)
  const computed = await computeNetLotsFromInOut({
    productId,
    productName: nameForLookup,
    warehouseId: warehouseId || null,
  });
  if (computed.length) {
    const matched = computed.filter((lot) => {
      if (batch && lotBatchKey(lot.batchNumber) !== batch) return false;
      if (expiry && lotExpiryKey(lot.expiryDate) && lotExpiryKey(lot.expiryDate) !== expiry) {
        return false;
      }
      return true;
    });
    // If a batch was requested but missing from computed lots, do not fall back to other batches
    if (batch || expiry) {
      return matched.reduce((sum, lot) => sum + (Number(lot.qty) || 0), 0);
    }
    return computed.reduce((sum, lot) => sum + (Number(lot.qty) || 0), 0);
  }

  const wh = warehouseId || null;
  const base = { isDeleted: false, ...statusFilter };
  if (wh) base.warehouseId = wh;

  let filter = null;
  if (productId) {
    filter = { ...base, productId };
    if (batch) filter.batchNumber = batch;
    if (expiry) filter.expiryDate = expiry;
  } else if (txn.sku) {
    filter = { ...base, sku: txn.sku };
    if (batch) filter.batchNumber = batch;
    if (expiry) filter.expiryDate = expiry;
  } else {
    if (!nameForLookup) return 0;
    filter = { ...base, name: nameForLookup };
    if (batch) filter.batchNumber = batch;
    if (expiry) filter.expiryDate = expiry;
  }

  let rows = await LogisticsStockItem.find(filter);
  let total = rows.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
  if (total === 0 && productId && nameForLookup) {
    const byName = { ...base, name: nameForLookup };
    if (batch) byName.batchNumber = batch;
    if (expiry) byName.expiryDate = expiry;
    rows = await LogisticsStockItem.find(byName);
    total = rows.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
  }
  if (total === 0 && wh) {
    const noWh = { ...filter };
    delete noWh.warehouseId;
    rows = await LogisticsStockItem.find(noWh);
    total = rows.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
  }
  return total;
}

async function applyQtyDeltaToStock(txn, warehouseId, quantityDelta, actor) {
  const itemName = displayItemName(txn);
  const need = Math.abs(Number(quantityDelta) || 0);

  if (quantityDelta < 0) {
    // Ensure stock rows match applied inward lots before debit (repairs merged batches)
    try {
      await syncStockLotsFromInOut({
        productId: txn.productId || null,
        productName: itemName !== 'Inventory item' ? itemName : '',
        warehouseId: warehouseId || null,
      });
    } catch (err) {
      console.error('[inventory] lot sync before outward failed', err?.message || err);
    }

    const available = await sumAvailableQty(txn, warehouseId);
    if (available < need) {
      throw new AppError(
        `Insufficient available stock for “${itemName}” (available ${available}, requested ${need})`,
        400,
        'INSUFFICIENT_STOCK'
      );
    }

    let remaining = need;
    const lots = [];
    if (txn.serialNumber) {
      const row = await findStockForTxn(txn, warehouseId, { availableOnly: true });
      if (row) lots.push(row);
    } else {
      const wh = warehouseId || null;
      const base = { isDeleted: false, status: 'Available' };
      if (wh) base.warehouseId = wh;
      let filter = { ...base };
      if (txn.productId) {
        filter.productId = txn.productId;
        if (txn.batchNumber) filter.batchNumber = txn.batchNumber;
      } else if (txn.sku) {
        filter.sku = txn.sku;
        if (txn.batchNumber) filter.batchNumber = txn.batchNumber;
      } else {
        filter.name = displayItemName(txn);
        if (txn.batchNumber) filter.batchNumber = txn.batchNumber;
      }
      const found = await LogisticsStockItem.find(filter).sort('createdAt');
      lots.push(...found);
    }

    let last = null;
    for (const stockItem of lots) {
      if (remaining <= 0) break;
      const onHand = Number(stockItem.quantity) || 0;
      if (onHand <= 0) continue;
      const take = Math.min(onHand, remaining);
      stockItem.quantity = onHand - take;
      stockItem.status = txn.status || stockItem.status;
      stockItem.locationId = txn.toLocationId || stockItem.locationId;
      stockItem.unitValue = txn.perUnitCost || stockItem.unitValue;
      stockItem.productType = txn.productType || stockItem.productType;
      if (txn.productId) stockItem.productId = txn.productId;
      if (txn.expiryDate) stockItem.expiryDate = txn.expiryDate;
      await stockItem.save();
      remaining -= take;
      last = stockItem;
    }

    if (remaining > 0) {
      throw new AppError(
        `Insufficient available stock for “${itemName}” (could not allocate remaining ${remaining})`,
        400,
        'INSUFFICIENT_STOCK'
      );
    }
    return last;
  }

  let stockItem = await findStockForTxn(txn, warehouseId);

  if (stockItem) {
    stockItem.quantity = (Number(stockItem.quantity) || 0) + quantityDelta;
    stockItem.status = txn.status || stockItem.status;
    stockItem.warehouseId = warehouseId || stockItem.warehouseId;
    stockItem.locationId = txn.toLocationId || stockItem.locationId;
    stockItem.unitValue = txn.perUnitCost || stockItem.unitValue;
    stockItem.productType = txn.productType || stockItem.productType;
    if (txn.productId) stockItem.productId = txn.productId;
    if (txn.sku) stockItem.sku = txn.sku;
    if (txn.expiryDate) stockItem.expiryDate = txn.expiryDate;
    await stockItem.save();
    return stockItem;
  }

  return LogisticsStockItem.create({
    sku: txn.sku || txn.partNumber || '',
    productId: txn.productId || null,
    name: itemName,
    serialNumber: txn.serialNumber || null,
    imei: txn.imei || null,
    batchNumber: txn.batchNumber || null,
    warehouseId: warehouseId || null,
    locationId: txn.toLocationId || txn.fromLocationId || null,
    productType: txn.productType,
    status: txn.status || 'Available',
    quantity: Math.abs(quantityDelta) || txn.qty || 1,
    unitValue: txn.perUnitCost || 0,
    expiryDate: txn.expiryDate || '',
    tyloAssetId: txn.assetId || null,
    remarks: txn.remark || '',
    isActive: true,
  });
}

async function applyInventoryUpdate(txn, actor, { force = false } = {}) {
  if (txn.inventoryAppliedAt && !force) return null;

  // `force` is only used by edit: the old movement was just reversed, so the
  // original IN_OUT ledger row must not block re-applying the edited movement.
  const priorLedger = force
    ? null
    : await LogisticsLedgerEntry.findOne({
      referenceType: 'IN_OUT',
      referenceId: String(txn._id),
    });
  if (priorLedger) {
    txn.inventoryAppliedAt = priorLedger.at || new Date().toISOString();
    if (typeof txn.save === 'function') await txn.save();
    return null;
  }

  const ledger = entryTypeLedgerDefaults(txn.entryType, txn.qty, txn.adjustmentType);
  const itemName = displayItemName(txn);

  let stockItem = null;
  let warehouseId = txn.warehouseId;

  if (txn.entryType === 'Transfer') {
    const sourceId = txn.sourceWarehouseId || txn.warehouseId;
    const destId = txn.destinationWarehouseId;
    if (!sourceId || !destId) {
      throw new AppError('Transfer requires source and destination warehouses', 400, 'VALIDATION_ERROR');
    }
    const abs = Math.abs(Number(txn.qty) || 0);
    let sourceDebited = false;
    try {
      await applyQtyDeltaToStock(txn, sourceId, -abs, actor);
      sourceDebited = true;
      stockItem = await applyQtyDeltaToStock(txn, destId, abs, actor);
    } catch (err) {
      // Compensate partial transfer so source stock is not left reduced alone.
      if (sourceDebited) {
        try {
          await applyQtyDeltaToStock(txn, sourceId, abs, actor);
        } catch (compensateErr) {
          console.error('[inventory] transfer compensate failed', compensateErr?.message || compensateErr);
        }
      }
      throw err;
    }
    warehouseId = destId;

    await LogisticsLedgerEntry.create({
      stockItemId: stockItem?._id || null,
      movementTypeCode: 'TRF_OUT',
      direction: 'OUT',
      quantityDelta: -abs,
      warehouseId: sourceId,
      locationId: txn.fromLocationId || null,
      fromWarehouseId: sourceId,
      toWarehouseId: destId,
      referenceType: 'IN_OUT',
      referenceId: txn._id,
      remarks: txn.remark || `Transfer · ${itemName}`,
      actorId: actor?._id || null,
      actorEmail: actor?.email || null,
      at: txn.transactionDateTime || txn.transactionDate || new Date().toISOString(),
    });
    await LogisticsLedgerEntry.create({
      stockItemId: stockItem?._id || null,
      movementTypeCode: 'TRF_IN',
      direction: 'IN',
      quantityDelta: abs,
      warehouseId: destId,
      locationId: txn.toLocationId || null,
      fromWarehouseId: sourceId,
      toWarehouseId: destId,
      referenceType: 'IN_OUT',
      referenceId: txn._id,
      remarks: txn.remark || `Transfer · ${itemName}`,
      actorId: actor?._id || null,
      actorEmail: actor?.email || null,
      at: txn.transactionDateTime || txn.transactionDate || new Date().toISOString(),
    });
    txn.inventoryAppliedAt = new Date().toISOString();
    if (typeof txn.save === 'function') await txn.save();
    return stockItem;
  }

  stockItem = await applyQtyDeltaToStock(txn, warehouseId, ledger.quantityDelta, actor);

  await LogisticsLedgerEntry.create({
    stockItemId: stockItem?._id || null,
    movementTypeCode: ledger.movementTypeCode,
    direction: ledger.direction,
    quantityDelta: ledger.quantityDelta,
    warehouseId: warehouseId || null,
    locationId: txn.toLocationId || txn.fromLocationId || null,
    fromWarehouseId: txn.sourceWarehouseId || null,
    toWarehouseId: txn.destinationWarehouseId || null,
    referenceType: 'IN_OUT',
    referenceId: txn._id,
    remarks: txn.remark || `${txn.entryType} · ${txn.productType} · ${itemName}`,
    actorId: actor?._id || null,
    actorEmail: actor?.email || null,
    at: txn.transactionDateTime || txn.transactionDate || new Date().toISOString(),
  });

  txn.inventoryAppliedAt = new Date().toISOString();
  if (typeof txn.save === 'function') await txn.save();
  return stockItem;
}

/** Reverse a previously applied in-out stock movement (admin soft-delete). */
async function reverseInventoryUpdate(txn, actor) {
  const hasLedger = await LogisticsLedgerEntry.findOne({
    referenceType: 'IN_OUT',
    referenceId: String(txn._id),
  });
  if (!txn.inventoryAppliedAt && !hasLedger) return;
  if (txn.inventoryReversedAt) return;

  const ledger = entryTypeLedgerDefaults(txn.entryType, txn.qty, txn.adjustmentType);
  const itemName = displayItemName(txn);
  const at = new Date().toISOString();

  if (txn.entryType === 'Transfer') {
    const sourceId = txn.sourceWarehouseId || txn.warehouseId;
    const destId = txn.destinationWarehouseId;
    const abs = Math.abs(Number(txn.qty) || 0);
    if (sourceId && destId) {
      await applyQtyDeltaToStock(txn, destId, -abs, actor);
      await applyQtyDeltaToStock(txn, sourceId, abs, actor);
      await LogisticsLedgerEntry.create({
        stockItemId: null,
        movementTypeCode: 'TRF_REV',
        direction: 'IN',
        quantityDelta: abs,
        warehouseId: sourceId,
        fromWarehouseId: destId,
        toWarehouseId: sourceId,
        referenceType: 'IN_OUT_REVERSAL',
        referenceId: txn._id,
        remarks: `REVERSAL · Transfer · ${itemName}`,
        actorId: actor?._id || null,
        actorEmail: actor?.email || null,
        at,
      });
    }
  } else {
    await applyQtyDeltaToStock(txn, txn.warehouseId, -ledger.quantityDelta, actor);
    await LogisticsLedgerEntry.create({
      stockItemId: null,
      movementTypeCode: `${ledger.movementTypeCode}_REV`,
      direction: ledger.direction === 'IN' ? 'OUT' : 'IN',
      quantityDelta: -ledger.quantityDelta,
      warehouseId: txn.warehouseId || null,
      referenceType: 'IN_OUT_REVERSAL',
      referenceId: txn._id,
      remarks: `REVERSAL · ${txn.entryType} · ${itemName}`,
      actorId: actor?._id || null,
      actorEmail: actor?.email || null,
      at,
    });
  }

  txn.inventoryAppliedAt = '';
  txn.inventoryReversedAt = at;
}

/** Fields that decide which stock row moves and by how much. */
const IN_OUT_STOCK_FIELDS = [
  'entryType', 'adjustmentType', 'qty', 'productId', 'productType', 'sku', 'batchNumber',
  'serialNumber', 'warehouseId', 'sourceWarehouseId', 'destinationWarehouseId',
  'toLocationId', 'fromLocationId', 'perUnitCost', 'status',
];

function inOutStockChanged(before, after) {
  return IN_OUT_STOCK_FIELDS.some(
    (key) => String(before?.[key] ?? '') !== String(after?.[key] ?? ''),
  );
}

/** Fields that decide which lot a movement belongs to (quantity, cost and bin are not among them). */
const IN_OUT_LOT_FIELDS = ['productId', 'sku', 'warehouseId'];

/** An edited receipt / return / increase that still adds stock to the very same lot. */
function isSameLotStockIncrease(before, after) {
  const type = resolveEntryType(after.entryType);
  if (type === 'Transfer' || type !== resolveEntryType(before.entryType)) return false;
  if (IN_OUT_LOT_FIELDS.some((key) => String(before?.[key] ?? '') !== String(after?.[key] ?? ''))) return false;
  if (displayItemName(before) !== displayItemName(after)) return false;
  if (stockLotIdentityKey(before) !== stockLotIdentityKey(after)) return false;
  return (
    entryTypeLedgerDefaults(type, before.qty, before.adjustmentType).quantityDelta > 0 &&
    entryTypeLedgerDefaults(type, after.qty, after.adjustmentType).quantityDelta > 0
  );
}

/**
 * Receipt edited within the same lot: move only the difference. Taking the whole old quantity out
 * first would refuse valid corrections (1000 → 950) as soon as any of the receipt had been issued.
 */
async function adjustReceiptInPlace(row, before, actor) {
  const oldLedger = entryTypeLedgerDefaults(before.entryType, before.qty, before.adjustmentType);
  const newLedger = entryTypeLedgerDefaults(row.entryType, row.qty, row.adjustmentType);
  const difference = newLedger.quantityDelta - oldLedger.quantityDelta;
  const itemName = displayItemName(row);

  if (difference < 0) {
    const available = await sumAvailableQty(before, row.warehouseId);
    if (available < -difference) {
      const lowest = oldLedger.quantityDelta - available;
      throw new AppError(
        `Cannot reduce “${itemName}” to ${newLedger.quantityDelta}. ${lowest} of the ${oldLedger.quantityDelta} received have already left stock, so the quantity must be at least ${lowest}.`,
        400,
        'INSUFFICIENT_STOCK'
      );
    }
  }
  // No quantity change (cost, status or bin only): update the stock row if there is one, never create it.
  const stockItem =
    difference !== 0 || (await findStockForTxn(row, row.warehouseId))
      ? await applyQtyDeltaToStock(row, row.warehouseId, difference, actor)
      : null;
  if (difference === 0) return;

  // Same ledger trail as any other edit: old movement reversed, edited movement posted.
  const at = new Date().toISOString();
  const shared = {
    stockItemId: stockItem?._id || null,
    warehouseId: row.warehouseId || null,
    referenceId: row._id,
    actorId: actor?._id || null,
    actorEmail: actor?.email || null,
  };
  await LogisticsLedgerEntry.create({
    ...shared,
    movementTypeCode: `${oldLedger.movementTypeCode}_REV`,
    direction: 'OUT',
    quantityDelta: -oldLedger.quantityDelta,
    referenceType: 'IN_OUT_REVERSAL',
    remarks: `REVERSAL · ${before.entryType} · ${itemName}`,
    at,
  });
  await LogisticsLedgerEntry.create({
    ...shared,
    movementTypeCode: newLedger.movementTypeCode,
    direction: newLedger.direction,
    quantityDelta: newLedger.quantityDelta,
    locationId: row.toLocationId || row.fromLocationId || null,
    fromWarehouseId: row.sourceWarehouseId || null,
    toWarehouseId: row.destinationWarehouseId || null,
    referenceType: 'IN_OUT',
    remarks: row.remark || `${row.entryType} · ${row.productType} · ${itemName}`,
    at: row.transactionDateTime || row.transactionDate || at,
  });
}

/**
 * Edit of a Goods Receipt / Goods Issue: reverse the old stock movement and apply
 * the edited one. If applying fails (e.g. not enough stock), the original movement
 * is restored and the error is re-thrown.
 */
const INVENTORY_MARKER_KEYS = ['inventoryAppliedAt', 'inventoryReversedAt'];

async function reapplyInventoryAfterEdit(row, before, actor) {
  if (isSameLotStockIncrease(before, row)) {
    await adjustReceiptInPlace(row, before, actor);
    return;
  }
  await reverseInventoryUpdate({ ...before, _id: row._id, inventoryReversedAt: '' }, actor);
  // Save the edited row as "not applied" first: the lot re-sync that runs before a
  // stock debit rebuilds lots from applied rows and must not count the old quantity.
  row.inventoryAppliedAt = '';
  row.inventoryReversedAt = '';
  await row.save({ clearKeys: INVENTORY_MARKER_KEYS });
  try {
    await applyInventoryUpdate(row, actor, { force: true });
  } catch (err) {
    // Put the original record and its stock movement back.
    const clearKeys = [...INVENTORY_MARKER_KEYS];
    for (const key of Object.keys(row)) {
      if (key === '_id' || typeof row[key] === 'function') continue;
      if (!(key in before)) clearKeys.push(key);
    }
    for (const [key, value] of Object.entries(before)) {
      if (key === '_id') continue;
      row[key] = value;
      if (value === '' || value == null) clearKeys.push(key);
    }
    row.inventoryAppliedAt = '';
    row.inventoryReversedAt = '';
    await row.save({ clearKeys });
    try {
      await applyInventoryUpdate(row, actor, { force: true });
    } catch (restoreErr) {
      console.error('[inventory] restore after failed edit', restoreErr?.message || restoreErr);
    }
    throw err;
  }
}

async function prepareRequestFulfillment(inputBody) {
  const assetRequestId = inputBody.assetRequestId || null;
  if (!assetRequestId) return { body: inputBody, context: null };
  const packageStatus = resolvePackageStatus(inputBody.packageStatus);

  const request = await AssetRequest.findOne({
    _id: assetRequestId,
    isDeleted: false,
  });
  if (!request || !['LOGISTICS', 'MOVEMENT'].includes(request.requestType)) {
    throw new AppError('Linked Logistics request not found', 404);
  }
  if (request.status !== 'APPROVED') {
    throw new AppError(
      'Only APPROVED Logistics requests can be fulfilled',
      409,
      'INVALID_STATUS'
    );
  }
  const entryType = entryTypeForRequest(request);
  if (packageStatus !== 'No stock' && resolveEntryType(inputBody.entryType) !== entryType) {
    throw new AppError(
      `This request is for ${request.logisticsKind || 'Fresh Dispatch'}. Prepare it from the request.`,
      400,
      'VALIDATION_ERROR'
    );
  }

  const lines = Array.isArray(request.logisticsProducts)
    ? request.logisticsProducts
    : [];
  let lineId = trimStr(inputBody.assetRequestLineId);
  let line = null;
  if (lines.length) {
    if (!lineId && lines.length > 1) {
      throw new AppError(
        'assetRequestLineId is required for multi-product requests',
        400,
        'ASSET_REQUEST_LINE_REQUIRED'
      );
    }
    if (!lineId) lineId = requestLineId(lines[0], 0);
    const index = lines.findIndex(
      (item, itemIndex) => requestLineId(item, itemIndex) === lineId
    );
    if (index < 0) {
      throw new AppError(
        'assetRequestLineId does not belong to this request',
        400,
        'INVALID_ASSET_REQUEST_LINE'
      );
    }
    line = lines[index];
  } else {
    lineId = lineId || 'legacy-line-1';
  }

  // "No stock" moved nothing, so the product can be packed when stock arrives.
  const reopen =
    (request.fulfilledLineIds || []).includes(lineId) && trimStr(line?.packageStatus) === 'No stock';
  if ((request.fulfilledLineIds || []).includes(lineId) && !reopen) {
    throw new AppError(
      'This request product line has already been prepared / dispatched',
      409,
      'DUPLICATE_FULFILLMENT'
    );
  }
  const duplicateFilter = {
    assetRequestId: request._id,
    isDeleted: false,
  };
  if (lines.length) duplicateFilter.assetRequestLineId = lineId;
  const duplicate = await LogisticsInOutEntry.findOne(duplicateFilter);
  if (duplicate) {
    throw new AppError(
      'This request product line has already been prepared / dispatched',
      409,
      'DUPLICATE_FULFILLMENT'
    );
  }

  if (!PACKAGE_STATUSES.includes(packageStatus)) {
    throw new AppError(
      `Package status must be one of: ${PACKAGE_STATUSES.join(', ')}`,
      400,
      'VALIDATION_ERROR'
    );
  }

  const requestedQty = Number(line?.qty) || 0;
  const packedQtyRaw = Number(inputBody.qty);
  let qty = line?.qty;
  if (packageStatus === 'Partially ready') {
    if (!Number.isFinite(packedQtyRaw) || packedQtyRaw <= 0) {
      throw new AppError('Enter the packed quantity for Partially ready', 400, 'VALIDATION_ERROR');
    }
    if (requestedQty > 0 && packedQtyRaw > requestedQty) {
      throw new AppError(
        `Packed quantity cannot exceed requested quantity (${requestedQty})`,
        400,
        'VALIDATION_ERROR'
      );
    }
    qty = packedQtyRaw;
  } else if (packageStatus === 'Package ready') {
    qty = line?.qty;
  }

  return {
    body: {
      ...inputBody,
      assetRequestId: request._id,
      assetRequestLineId: lineId,
      // The approved request is the approval for goods coming back close to expiry.
      ...(entryType === 'Return'
        ? { approvedBy: trimStr(inputBody.approvedBy) || `Request ${request.requestNumber || request._id}` }
        : {}),
      packageStatus,
      packageNote: trimStr(inputBody.packageNote),
      dispatchStatus:
        packageStatus === 'Package ready' || packageStatus === 'Partially ready'
          ? OUTWARD_PACKED_DISPATCH_STATUS
          : trimStr(inputBody.dispatchStatus) || OUTWARD_OPEN_DISPATCH_STATUS,
      ...(line
        ? {
            productId: line.productId || null,
            productName: line.productName,
            productType: line.productType,
            inventoryType: line.productType,
            qty,
          }
        : {}),
    },
    context: {
      requestId: request._id,
      lineId,
      reopen,
      packageStatus,
      packageNote: trimStr(inputBody.packageNote),
      packedQty: qty,
      totalLines: lines.length || 1,
      allLineIds: lines.length
        ? lines.map(requestLineId)
        : [lineId],
    },
  };
}

/** `contexts`: one per product line of the same request. They are fulfilled together or not at all. */
async function finalizeRequestFulfillment(contexts) {
  if (!contexts.length) return null;
  const request = await AssetRequest.findOne({
    _id: contexts[0].requestId,
    isDeleted: false,
  });
  if (!request || request.status !== 'APPROVED') {
    throw new AppError('Request is no longer approved', 409, 'INVALID_STATUS');
  }
  const byLine = new Map(contexts.map((context) => [String(context.lineId), context]));
  const lineIds = [...byLine.keys()];
  const pending = (request.fulfillmentPendingLineIds || []).map(String);
  if (!lineIds.every((lineId) => pending.includes(lineId))) {
    throw new AppError('Request status changed', 409, 'INVALID_STATUS');
  }
  const fulfilledLineIds = [
    ...new Set([...(request.fulfilledLineIds || []), ...contexts.map((context) => context.lineId)]),
  ];
  const lines = Array.isArray(request.logisticsProducts)
    ? request.logisticsProducts.map((item, index) => {
      const context = byLine.get(String(requestLineId(item, index)));
      if (!context) return item;
      return {
        ...item,
        packageStatus: context.packageStatus || item.packageStatus || '',
        packageNote: context.packageNote || item.packageNote || '',
        packedQty: context.packedQty != null ? context.packedQty : item.packedQty,
        packagePreparedAt: new Date().toISOString(),
        fulfillmentStatus: 'FULFILLED',
      };
    })
    : request.logisticsProducts;
  const updated = await AssetRequest.findOneAndUpdate(
    {
      _id: request._id,
      isDeleted: false,
      status: 'APPROVED',
      fulfillmentPendingLineIds: { $in: lineIds },
    },
    {
      $set: {
        fulfilledLineIds,
        logisticsProducts: lines,
        fulfillmentPendingLineIds: pending.filter((lineId) => !byLine.has(lineId)),
      },
    }
  );
  if (!updated) throw new AppError('Request status changed', 409, 'INVALID_STATUS');
  const allProductLinesFulfilled = contexts[0].allLineIds.every((lineId) =>
    fulfilledLineIds.includes(lineId)
  );
  return {
    assetRequestId: request._id,
    assetRequestLineId: contexts[0].lineId,
    packageStatus: contexts[0].packageStatus || '',
    fulfilledLineIds,
    fulfilledCount: fulfilledLineIds.length,
    totalLines: contexts[0].totalLines,
    allProductLinesFulfilled,
    nothingPacked: nothingPacked(lines),
    canCompleteRequest: allProductLinesFulfilled && !nothingPacked(lines),
    requestStatus: updated.status,
    completionRequired: allProductLinesFulfilled,
  };
}

async function reserveRequestFulfillment(contexts) {
  if (!contexts.length) return false;
  const lineIds = contexts.map((context) => context.lineId);
  const request = await AssetRequest.findOne({
    _id: contexts[0].requestId,
    isDeleted: false,
    status: 'APPROVED',
  });
  if (!request) throw new AppError('Request is no longer approved', 409, 'INVALID_STATUS');
  const reopen = contexts.filter((context) => context.reopen).map((context) => context.lineId);
  if (reopen.length) await reopenRequestLines(request._id, reopen);
  const pending = request.fulfillmentPendingLineIds || [];
  const reserved = await AssetRequest.findOneAndUpdate(
    {
      _id: request._id,
      isDeleted: false,
      status: 'APPROVED',
      fulfilledLineIds: { $nin: lineIds },
      fulfillmentPendingLineIds: { $nin: lineIds },
    },
    {
      $set: {
        fulfillmentPendingLineIds: [...pending, ...lineIds],
      },
    }
  );
  if (!reserved) {
    throw new AppError(
      'This request product line is already dispatched or being dispatched',
      409,
      'DUPLICATE_FULFILLMENT'
    );
  }
  return true;
}

async function releaseRequestFulfillmentReservation(contexts) {
  if (!contexts.length) return;
  const request = await AssetRequest.findOne({
    _id: contexts[0].requestId,
    isDeleted: false,
  });
  if (!request) return;
  const lineIds = new Set(contexts.map((context) => String(context.lineId)));
  await AssetRequest.findOneAndUpdate(
    { _id: request._id },
    {
      $set: {
        fulfillmentPendingLineIds: (request.fulfillmentPendingLineIds || []).filter(
          (lineId) => !lineIds.has(String(lineId))
        ),
      },
    }
  );
}

/** Puts the stock back and drops a transaction that could not be finished. */
async function rollBackInOutEntry(row, actor) {
  try {
    await reverseInventoryUpdate(row, actor);
  } catch {
    /* best-effort stock reverse before dropping the txn */
  }
  try {
    await LogisticsInOutEntry.deleteOne({ _id: row._id });
  } catch {
    /* best-effort rollback */
  }
}

/** Dynamic Inventory Transaction CRUD */
router.get(
  '/in-out',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = { isDeleted: false };
    if (req.query.entryTypes) {
      const parts = String(req.query.entryTypes)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const types = [...new Set(parts.flatMap((t) => entryTypeFilterValues(t)))];
      if (types.length === 1) filter.entryType = types[0];
      else if (types.length > 1) filter.entryType = { $in: types };
    } else if (req.query.entryType) {
      const types = entryTypeFilterValues(req.query.entryType);
      filter.entryType = types.length > 1 ? { $in: types } : types[0];
    }
    if (req.query.productType) {
      filter.productType = resolveProductType(req.query.productType);
    }
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.dispatchStatus) {
      const ds = String(req.query.dispatchStatus).trim();
      if (OUTWARD_IN_PROGRESS_FILTER_VALUES.includes(ds)) {
        // In-progress on Manual tab: Open / Packed only — POD Booked lives under PODs tab
        filter.dispatchStatus = {
          $nin: [...OUTWARD_TERMINAL_DISPATCH_STATUSES, OUTWARD_POD_BOOKED_STATUS],
        };
      } else {
        filter.dispatchStatus = ds;
      }
    }
    if (req.query.excludePodBooked === '1' || req.query.excludePodBooked === 'true') {
      if (filter.dispatchStatus && typeof filter.dispatchStatus === 'object' && filter.dispatchStatus.$nin) {
        /* already excluding */
      } else if (filter.dispatchStatus) {
        /* specific status — leave as-is */
      } else {
        filter.dispatchStatus = { $ne: OUTWARD_POD_BOOKED_STATUS };
      }
    }
    if (req.query.q) {
      applyTextSearch(filter, req.query.q, ['uniqueKey', 'productName', 'recipientName', 'vendor', 'city', 'toCity', 'dispatchStatus', 'employeeName', 'name', 'empId', 'deviceName', 'itemName', 'partName', 'accessoryName', 'serialNumber', 'sku', 'awbNumber', 'remark', 'productType', 'inventoryType']);
    }
    const [data, total] = await Promise.all([
      LogisticsInOutEntry.find(filter)
        .sort(sort || '-transactionDateTime')
        .skip(skip)
        .limit(limit),
      LogisticsInOutEntry.countDocuments(filter),
    ]);
    res.json(paginated(data.map(withSignedLogisticsFiles), total, page, limit));
  })
);

router.post(
  '/in-out',
  canWrite,
  (req, res, next) => {
    inwardFiles(req, res, (err) => {
      if (err) return next(err);
      next();
    });
  },
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.anySafe),
  asyncHandler(async (req, res) => {
    const filesMeta = attachmentsFromUpload(req, null);
    const packageStatus = resolvePackageStatus(req.body?.packageStatus);

    // No stock: packer confirms package cannot be prepared — close the line without stock move.
    if (
      packageStatus === 'No stock'
      && (req.body?.assetRequestId || req.body?.assetRequestLineId)
    ) {
      const prepared = await prepareRequestFulfillment({
        ...req.body,
        ...filesMeta,
        entryType: 'Outward',
        packageStatus,
      });
      let reserved = false;
      try {
        reserved = await reserveRequestFulfillment([prepared.context]);
        const fulfillment = await finalizeRequestFulfillment([prepared.context]);
        await writeAudit({
          actorId: req.user._id,
          actorEmail: req.user.email,
          action: 'LogisticsPackage.NO_STOCK',
          entityType: 'AssetRequest',
          entityId: prepared.context.requestId,
          after: {
            assetRequestLineId: prepared.context.lineId,
            packageStatus,
            packageNote: prepared.context.packageNote,
          },
          requestId: req.requestId,
        });
        return res.status(201).json({
          data: null,
          fulfillment,
          meta: { packageStatus, inventorySkipped: true },
        });
      } catch (error) {
        if (reserved) await releaseRequestFulfillmentReservation([prepared.context]);
        throw error;
      }
    }

    const prepared = await prepareRequestFulfillment({
      ...req.body,
      ...filesMeta,
    });
    const enriched = await enrichBodyFromProduct(prepared.body);
    const idem = readIdempotencyKey(req);
    if (idem) {
      let clash =
        (await LogisticsInOutEntry.findOne({
          idempotencyKey: idem,
          isDeleted: false,
        })) ||
        (await LogisticsInOutEntry.findOne({
          uniqueKey: idem,
          isDeleted: false,
        }));
      if (clash) {
        // Idempotent retry — do not create a second stock movement.
        return res.status(200).json({
          data: withSignedLogisticsFiles(clash),
          meta: { idempotentReplay: true },
        });
      }
    }

    const body = normalizeInOutBody(enriched, null, req.user);
    if (idem && !body.idempotencyKey) body.idempotencyKey = idem;
    if (!body.uniqueKey || isOpaqueClientTxnKey(body.uniqueKey)) {
      body.uniqueKey = await allocateInOutTxnKey();
    }

    const contexts = prepared.context ? [prepared.context] : [];
    let reserved = false;
    let row = null;
    try {
      reserved = await reserveRequestFulfillment(contexts);
      row = await LogisticsInOutEntry.create(body);
      await applyInventoryUpdate(row, req.user);
      const fulfillment = await finalizeRequestFulfillment(contexts);

      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: 'LogisticsInOutEntry.CREATE',
        entityType: 'LogisticsInOutEntry',
        entityId: row._id,
        after: row.toObject ? row.toObject() : row,
        requestId: req.requestId,
        source: 'UI',
      });

      res.status(201).json({ data: withSignedLogisticsFiles(row), fulfillment });
    } catch (error) {
      if (reserved) await releaseRequestFulfillmentReservation(contexts);
      if (row?._id) await rollBackInOutEntry(row, req.user);
      throw error;
    }
  })
);

/**
 * One package for several products of a request. Each product keeps its own transaction (batch, expiry
 * and stock differ), but they share the parcel, courier and AWB, so they are one POD.
 * Body: the shared shipment fields and `items` (one per request line). The courier gives the AWB later:
 * it is entered when the request is issued in Request One, and reaches the POD from there.
 */
router.post(
  '/in-out/package',
  canWrite,
  asyncHandler(async (req, res) => {
    const { items, podRemark, ...shared } = req.body || {};
    if (!shared.assetRequestId || !Array.isArray(items) || !items.length) {
      throw new AppError('Choose a request and at least one product', 400, 'VALIDATION_ERROR');
    }
    const lineIds = items.map((item) => trimStr(item?.assetRequestLineId));
    if (new Set(lineIds).size !== lineIds.length) {
      throw new AppError('The same product line cannot be packed twice', 400, 'VALIDATION_ERROR');
    }
    const isNoStock = (item) => resolvePackageStatus(item.packageStatus) === 'No stock';
    const bookPod =
      resolveDeliveryMode(shared.deliveryMode) === 'Courier' && !items.every(isNoStock);

    // Check every product before anything is saved.
    const contexts = [];
    const bodies = [];
    for (const item of items) {
      const noStock = isNoStock(item);
      const prepared = await prepareRequestFulfillment({
        ...shared,
        ...item,
        ...(noStock ? { entryType: 'Outward' } : {}),
      });
      if (prepared.context) contexts.push(prepared.context);
      if (noStock) continue;
      const body = normalizeInOutBody(await enrichBodyFromProduct(prepared.body), null, req.user);
      body.uniqueKey = '';
      bodies.push(body);
    }

    const created = [];
    let reserved = false;
    let fulfillment = null;
    try {
      reserved = await reserveRequestFulfillment(contexts);
      for (const body of bodies) {
        body.uniqueKey = await allocateInOutTxnKey();
        const row = await LogisticsInOutEntry.create(body);
        created.push(row);
        await applyInventoryUpdate(row, req.user);
        if (bookPod) {
          bookPodOnRow(row, { ...shared, courierType: body.courierType, remark: podRemark }, req.user);
          await row.save();
        }
      }
      fulfillment = await finalizeRequestFulfillment(contexts);
    } catch (error) {
      for (const row of created.reverse()) await rollBackInOutEntry(row, req.user);
      if (reserved) await releaseRequestFulfillmentReservation(contexts);
      throw error;
    }

    for (const row of created) {
      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: 'LogisticsInOutEntry.CREATE',
        entityType: 'LogisticsInOutEntry',
        entityId: row._id,
        after: row.toObject ? row.toObject() : row,
        requestId: req.requestId,
        source: 'UI',
      });
    }
    for (const context of contexts.filter((c) => c.packageStatus === 'No stock')) {
      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: 'LogisticsPackage.NO_STOCK',
        entityType: 'AssetRequest',
        entityId: context.requestId,
        after: { assetRequestLineId: context.lineId, packageStatus: context.packageStatus },
        requestId: req.requestId,
      });
    }
    res.status(201).json({ data: created.map(withSignedLogisticsFiles), fulfillment });
  })
);

/** Courier details and "POD Booked" on one transaction; the caller saves it. */
function bookPodOnRow(row, details, actor) {
  row.dispatchStatus = OUTWARD_POD_BOOKED_STATUS;
  row.deliveryMode = 'Courier';
  row.awbNumber = trimStr(details.awbNumber ?? row.awbNumber);
  row.deliveryMarkedBy = actor?.email || actor?.fullName || '';
  if (!trimStr(row.podBookedAt)) row.podBookedAt = new Date().toISOString();
  for (const key of ['serviceType', 'courierType', 'applicableWeight', 'packageWeight']) {
    if (trimStr(details[key])) row[key] = trimStr(details[key]);
  }
  if (details.transporterId) row.transporterId = details.transporterId;
  const note = trimStr(details.remark || details.deliveryRemark);
  if (note) row.remark = row.remark ? `${row.remark} | POD Booked: ${note}` : `POD Booked: ${note}`;
}

/** Products of one request sent under one AWB, or still waiting for it, are one package, so one POD. */
function podPackageKey(row) {
  const awb = trimStr(row.awbNumber).toLowerCase();
  return row.assetRequestId && (awb || trimStr(row.podBookedAt)) ? `${row.assetRequestId}|${awb}` : String(row._id);
}

/** One row for the package: known by its first transaction, with the parcel details of its latest one. */
function mergePodPackage(rows) {
  if (rows.length === 1) return rows[0];
  const inOrder = [...rows].sort((a, b) => String(a.uniqueKey || '').localeCompare(String(b.uniqueKey || ''), 'en', { numeric: true }));
  const latest = [...inOrder].sort((a, b) => String(b.podBookedAt || '').localeCompare(String(a.podBookedAt || '')))[0];
  const open = inOrder.find((row) => !OUTWARD_TERMINAL_DISPATCH_STATUSES.includes(trimStr(row.dispatchStatus)));
  const state = open || latest;
  const names = inOrder.map((row) => row.contentType || [row.productType, row.productName || row.itemName].filter(Boolean).join(' — '));
  return {
    ...latest,
    _id: inOrder[0]._id,
    uniqueKey: inOrder[0].uniqueKey,
    dispatchStatus: state.dispatchStatus,
    deliveryOutcome: state.deliveryOutcome,
    closedAt: state.closedAt,
    rtoReceivedAt: rows.every((row) => trimStr(row.rtoReceivedAt)) ? latest.rtoReceivedAt : '',
    contentType: [...new Set(names.filter(Boolean))].join(', '),
    packageItems: inOrder.map((row) => ({
      _id: row._id,
      uniqueKey: row.uniqueKey,
      productName: row.productName || row.itemName || '',
      productType: row.productType || '',
      qty: row.qty,
    })),
  };
}

function podBookingStamp(row) {
  return (
    trimStr(row?.podBookedAt) ||
    (trimStr(row?.awbNumber) && trimStr(row?.dispatchStatus) === OUTWARD_POD_BOOKED_STATUS
      ? trimStr(row?.updatedAt) || trimStr(row?.transactionDateTime) || trimStr(row?.transactionDate)
      : '') ||
    (trimStr(row?.awbNumber) && /POD Booked/i.test(String(row?.remark || ''))
      ? trimStr(row?.updatedAt) || trimStr(row?.transactionDateTime) || trimStr(row?.transactionDate)
      : '')
  );
}

function inPodDateRange(stamp, dateFrom, dateTo) {
  if (!stamp) return false;
  const t = new Date(stamp).getTime();
  if (!Number.isFinite(t)) {
    const day = String(stamp).slice(0, 10);
    if (dateFrom && day < dateFrom) return false;
    if (dateTo && day > dateTo) return false;
    return Boolean(day);
  }
  if (dateFrom) {
    const from = new Date(`${dateFrom}T00:00:00`).getTime();
    if (Number.isFinite(from) && t < from) return false;
  }
  if (dateTo) {
    const to = new Date(`${dateTo}T23:59:59.999`).getTime();
    if (Number.isFinite(to) && t > to) return false;
  }
  return true;
}

async function listPodBookings({ dateFrom, dateTo, q }) {
  const rows = await LogisticsInOutEntry.find({
    isDeleted: false,
    entryType: { $in: ['Outward', 'Return'] },
  });
  const words = searchWords(q).map((word) => word.toLowerCase());
  const packages = new Map();
  for (const row of rows) {
    const obj = row.toObject ? row.toObject() : { ...row };
    const key = podPackageKey(obj);
    if (!packages.has(key)) packages.set(key, []);
    packages.get(key).push({ ...obj, podBookedAt: obj.podBookedAt || podBookingStamp(obj) });
  }
  return [...packages.values()]
    .map(mergePodPackage)
    .filter((row) => {
      if (!trimStr(row.awbNumber) && !trimStr(row.podBookedAt) && trimStr(row.dispatchStatus) !== OUTWARD_POD_BOOKED_STATUS) {
        return false;
      }
      const stamp = podBookingStamp(row);
      if (!stamp && trimStr(row.dispatchStatus) !== OUTWARD_POD_BOOKED_STATUS) return false;
      if ((dateFrom || dateTo) && !inPodDateRange(stamp || row.transactionDate, dateFrom, dateTo)) {
        return false;
      }
      if (!words.length) return true;
      const hay = [
        row.uniqueKey,
        row.awbNumber,
        row.productName,
        row.itemName,
        ...(row.packageItems || []).flatMap((item) => [item.uniqueKey, item.productName]),
        row.recipientName,
        row.employeeName,
        row.name,
        row.city,
        row.toCity,
        row.state,
        row.remark,
        row.dispatchStatus,
      ]
        .map((v) => String(v || '').toLowerCase())
        .join(' ');
      return words.every((word) => hay.includes(word));
    })
    .sort((a, b) => String(b.podBookedAt || '').localeCompare(String(a.podBookedAt || '')));
}

function podExcelRows(rows) {
  const ORIGIN = {
    pin: '400063',
    name: 'Tylo Care',
    phone: '022-65911206',
    address: '507-508 De Elmas, Opp. Ginger Hotel, Jay Prakash Nagar, Goregaon East',
  };
  const headers = [
    'Customer Reference Number',
    'Service Type',
    'Courier Type',
    'Declared Price (non-document)',
    'Number of Pieces (non-document)',
    'Weight(KG) (non-document)',
    'Length(cm) (non-document)',
    'Width(cm) (non-document)',
    'Height(cm) (non-document)',
    'Origin Pincode',
    'Origin Name',
    'Origin Phone',
    'Origin Address Line 1',
    'Destination Pincode',
    'Destination Name',
    'Destination Phone',
    'Destination Address Line 1',
    'Destination Address Line 2',
    'Risk Surcharge (YES/NO) (non-document)',
    'Content Type',
  ];
  const excelRows = rows.map((r) => [
    r.uniqueKey || '',
    mapPodServiceTypeForExcel(r.serviceType),
    mapPodCourierTypeForExcel(r),
    r.declaredPrice ?? '',
    r.numberOfPieces || '1',
    r.applicableWeight || r.packageWeight || '',
    r.packageLength || '',
    r.packageWidth || '',
    r.packageHeight || '',
    r.fromPinCode || ORIGIN.pin,
    r.fromName || ORIGIN.name,
    r.fromNumber || ORIGIN.phone,
    r.fromAddress || ORIGIN.address,
    r.toPinCode || r.pinCode || '',
    r.recipientName || r.toName || r.employeeName || r.name || '',
    r.toNumber || r.number || '',
    r.toAddress || r.address || '',
    r.toAddressLine2 || '',
    r.riskSurcharge === 'YES' ? 'YES' : 'NO',
    r.contentType ||
      [r.productType, r.productName || r.itemName].filter(Boolean).join(' — ') ||
      '',
  ]);
  return { headers, excelRows };
}

/** DTDC booking sheet: Premium / Priority / Ground Express codes. */
function mapPodServiceTypeForExcel(raw) {
  const s = trimStr(raw);
  if (!s) return '';
  const upper = s.toUpperCase().replace(/\s+/g, ' ');
  if (upper === 'PREMIUM' || upper === 'PRIORITY' || upper === 'GROUND EXPRESS') return upper;
  if (/\bPREMIUM\b/i.test(s)) return 'PREMIUM';
  if (/\bPRIORITY\b/i.test(s)) return 'PRIORITY';
  if (/GROUND\s*EXPRESS/i.test(s)) return 'GROUND EXPRESS';
  return s;
}

/** DTDC booking sheet: DOCUMENT only when Product Category is Document; else NON DOCUMENT. */
function mapPodCourierTypeForExcel(row) {
  const types = (row?.packageItems || [row]).map((item) => resolveProductType(item?.productType) || trimStr(item?.productType));
  return types.every((type) => type === 'Document') ? 'DOCUMENT' : 'NON DOCUMENT';
}

router.get(
  '/in-out/pods',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const dateFrom = trimStr(req.query.dateFrom || req.query.from || '');
    const dateTo = trimStr(req.query.dateTo || req.query.to || '');
    const all = await listPodBookings({
      dateFrom,
      dateTo,
      q: req.query.q,
    });
    const total = all.length;
    const slice = all.slice(skip, skip + limit).map(withSignedLogisticsFiles);
    res.json(paginated(slice, total, page, limit));
  })
);

router.get(
  '/in-out/pods/export',
  canRead,
  asyncHandler(async (req, res) => {
    const dateFrom = trimStr(req.query.dateFrom || req.query.from || '');
    const dateTo = trimStr(req.query.dateTo || req.query.to || '');
    const parseList = (raw) =>
      [
        ...new Set(
          String(raw || '')
            .split(',')
            .map((v) => String(v || '').trim())
            .filter((v) => v && v !== 'undefined' && v !== 'null')
        ),
      ];
    // Accept ids as string or repeated query (?ids=a&ids=b)
    const idsRaw = req.query.ids;
    const keysRaw = req.query.uniqueKeys || req.query.keys;
    const ids = parseList(Array.isArray(idsRaw) ? idsRaw.join(',') : idsRaw);
    const uniqueKeys = parseList(Array.isArray(keysRaw) ? keysRaw.join(',') : keysRaw);
    const hasSelection = ids.length > 0 || uniqueKeys.length > 0;

    let all;
    if (hasSelection) {
      // Selection export: never use the day/range pool. Filter POD rows in memory
      // with idsEqual so filedb/mongo id casing cannot leak extra TXNs.
      const pool = await listPodBookings({ dateFrom: '', dateTo: '', q: '' });
      const keySet = new Set(uniqueKeys.map((k) => k.toLowerCase()));
      const matched = pool.filter(
        (row) =>
          ids.some((id) => idsEqual(row._id, id)) ||
          keySet.has(String(row.uniqueKey || '').trim().toLowerCase())
      );
      const seen = new Set();
      all = [];
      for (const id of ids) {
        const hit = matched.find((row) => idsEqual(row._id, id));
        if (!hit) continue;
        const sid = String(hit._id);
        if (seen.has(sid)) continue;
        seen.add(sid);
        all.push(hit);
      }
      for (const row of matched) {
        const sid = String(row._id);
        if (seen.has(sid)) continue;
        seen.add(sid);
        all.push(row);
      }
    } else {
      all = await listPodBookings({
        dateFrom,
        dateTo,
        q: req.query.q,
      });
    }

    const { headers, excelRows } = podExcelRows(all);
    const label = hasSelection
      ? `selected_${all.length || ids.length || uniqueKeys.length}`
      : dateFrom && dateTo && dateFrom === dateTo
        ? dateFrom
        : [dateFrom || 'start', dateTo || 'end'].join('_to_');
    sendExcel(res, `PODs_${label}.xlsx`, headers, excelRows, { sheetName: 'PODs' });
  })
);

router.patch(
  '/in-out/:id',
  canWrite,
  (req, res, next) => {
    inwardFiles(req, res, (err) => {
      if (err) return next(err);
      next();
    });
  },
  ensureUploadCommit(),
  requireSafeUploads(UPLOAD_RULES.anySafe),
  asyncHandler(async (req, res) => {
    const row = await LogisticsInOutEntry.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Transaction not found', 404);
    if (
      (req.body.assetRequestId &&
        String(req.body.assetRequestId) !== String(row.assetRequestId || '')) ||
      (req.body.assetRequestLineId &&
        String(req.body.assetRequestLineId) !== String(row.assetRequestLineId || ''))
    ) {
      throw new AppError(
        'Request fulfillment links are immutable; create a new outward transaction',
        409,
        'FULFILLMENT_LINK_IMMUTABLE'
      );
    }

    const filesMeta = attachmentsFromUpload(req, row);
    // Delivered and RTO have their own action; an edit neither closes nor reopens a parcel.
    const edits = { ...req.body };
    for (const key of ['dispatchStatus', 'deliveryOutcome', 'deliveredAt', 'closedAt', 'deliveryMarkedBy', 'rtoReceivedAt']) delete edits[key];
    const body = normalizeInOutBody({ ...edits, ...filesMeta }, row, req.user);
    const before = row.toObject ? row.toObject() : { ...row };
    const probe = { ...before };
    assignPreservingExisting(probe, body, { clearKeys: [] });
    const stockChanged = inOutStockChanged(before, probe);
    const stockApplied = Boolean(before.inventoryAppliedAt) && !before.inventoryReversedAt;
    if (stockChanged && before.assetRequestId) {
      throw new AppError(
        'Quantity, product and warehouse cannot be changed on a request fulfilment. Delete it and create a new Goods Issue instead.',
        409,
        'FULFILLMENT_STOCK_IMMUTABLE'
      );
    }
    if (body.uniqueKey && body.uniqueKey !== row.uniqueKey) {
      const clash = await LogisticsInOutEntry.findOne({
        uniqueKey: body.uniqueKey,
        isDeleted: false,
      });
      if (clash && String(clash._id) !== String(row._id)) {
        throw new AppError(`Transaction ID “${body.uniqueKey}” already exists`, 400, 'DUPLICATE');
      }
    }
    // Preserve attachments — empty arrays must not wipe existing stock txn docs.
    assignPreservingExisting(row, body, { clearKeys: [] });
    if (stockChanged && stockApplied) {
      await reapplyInventoryAfterEdit(row, before, req.user);
    }
    await row.save();

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'LogisticsInOutEntry.UPDATE',
      before,
      entityType: 'LogisticsInOutEntry',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
      source: 'UI',
    });

    res.json({ data: withSignedLogisticsFiles(row) });
  })
);

/** Undoes the stock movement of these transactions, all of them or none. */
async function undoStockMovements(entries, actor) {
  const undone = [];
  try {
    for (const entry of entries) {
      await reverseInventoryUpdate(entry, actor);
      await entry.save({ clearKeys: ['inventoryAppliedAt'] });
      undone.push(entry);
    }
  } catch (err) {
    for (const entry of undone) {
      if (!entry.inventoryReversedAt) continue;
      entry.inventoryAppliedAt = '';
      entry.inventoryReversedAt = '';
      await entry.save({ clearKeys: INVENTORY_MARKER_KEYS });
      await applyInventoryUpdate(entry, actor, { force: true });
    }
    throw err;
  }
}

const parcelsInHand = new Set();

/** Delivered, RTO and Received change stock, so a second click waits its turn: it is refused, not repeated. */
const oneAtATime = asyncHandler(async (req, res, next) => {
  const entry = await LogisticsInOutEntry.findOne({ _id: req.params.id, isDeleted: false });
  if (!entry) throw new AppError('Transaction not found', 404);
  const key = String(entry.assetRequestId || entry._id);
  if (parcelsInHand.has(key)) {
    throw new AppError('This parcel is being updated. Refresh and try again.', 409, 'PARCEL_BUSY');
  }
  parcelsInHand.add(key);
  res.once('close', () => parcelsInHand.delete(key));
  next();
});

/** The other products in the same parcel. */
async function restOfParcel(found) {
  if (!found.assetRequestId) return [];
  const rows = await LogisticsInOutEntry.find({ assetRequestId: found.assetRequestId, isDeleted: false });
  return rows.filter((other) => String(other._id) !== String(found._id) && podPackageKey(other) === podPackageKey(found));
}

/** An RTO parcel has reached Tylo: its products are in stock again. */
router.patch(
  '/in-out/:id/rto-received',
  canWrite,
  oneAtATime,
  asyncHandler(async (req, res) => {
    const found = await LogisticsInOutEntry.findOne({ _id: req.params.id, isDeleted: false });
    if (trimStr(found.dispatchStatus) !== 'RTO') {
      throw new AppError('Only a parcel marked RTO can be received back', 409, 'NOT_RTO');
    }
    if (resolveEntryType(found.entryType) !== 'Outward') {
      throw new AppError('A recall goes back to the person it came from, not to Tylo', 409, 'RECALL_RTO');
    }
    const parcel = [found, ...(await restOfParcel(found))].filter(
      (entry) => trimStr(entry.dispatchStatus) === 'RTO' && !trimStr(entry.rtoReceivedAt)
    );
    if (!parcel.length) throw new AppError('This parcel was already received', 409, 'ALREADY_RECEIVED');

    await undoStockMovements(parcel, req.user);
    const at = new Date().toISOString();
    for (const entry of parcel) {
      entry.rtoReceivedAt = at;
      entry.rtoReceivedBy = req.user?.email || req.user?.fullName || '';
      await entry.save();
      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: 'LogisticsInOutEntry.RTO_RECEIVED',
        entityType: 'LogisticsInOutEntry',
        entityId: entry._id,
        after: entry.toObject ? entry.toObject() : entry,
        requestId: req.requestId,
        source: 'UI',
      });
    }
    const deviceMoved = await moveDeviceAfterRto(parcel, req.user);
    res.json({ data: parcel.map(withSignedLogisticsFiles), meta: { deviceMoved } });
  })
);

router.patch(
  '/in-out/:id/delivery',
  canWrite,
  oneAtATime,
  asyncHandler(async (req, res) => {
    const found = await LogisticsInOutEntry.findOne({ _id: req.params.id, isDeleted: false });
    if (!found) throw new AppError('Transaction not found', 404);
    if (String(found.entryType || '') !== 'Outward' && String(found.entryType || '') !== 'Return') {
      throw new AppError('Delivery status applies only to goods issue / recall transactions', 400, 'VALIDATION_ERROR');
    }

    // The rest of the parcel arrives or comes back with it.
    const parcel = await restOfParcel(found);
    const isClosed = (entry) => OUTWARD_TERMINAL_DISPATCH_STATUSES.includes(trimStr(entry.dispatchStatus));
    const [row, ...others] = [found, ...parcel].filter((entry) => !isClosed(entry));
    if (!row) {
      throw new AppError(
        `Dispatch is already ${trimStr(found.dispatchStatus)}. Status cannot be changed again.`,
        409,
        'DISPATCH_ALREADY_CLOSED'
      );
    }
    const current = trimStr(row.dispatchStatus) || OUTWARD_OPEN_DISPATCH_STATUS;

    const outcome = trimStr(req.body.outcome ?? req.body.deliveryOutcome ?? req.body.dispatchStatus);
    const now = new Date().toISOString();
    const markedBy = req.user?.email || req.user?.fullName || '';

    // Intermediate advance: Open/Packed → POD Booked (courier quote + AWB)
    if (outcome === OUTWARD_POD_BOOKED_STATUS) {
      if (
        current !== OUTWARD_OPEN_DISPATCH_STATUS &&
        current !== OUTWARD_PACKED_DISPATCH_STATUS &&
        current !== OUTWARD_POD_BOOKED_STATUS
      ) {
        throw new AppError(
          `Cannot book POD from status ${current}`,
          400,
          'INVALID_STATUS'
        );
      }
      const awb = trimStr(req.body.awbNumber ?? row.awbNumber);
      if (!awb) {
        throw new AppError('AWB number is required to book POD', 400, 'VALIDATION_ERROR');
      }
      bookPodOnRow(row, { ...req.body, awbNumber: awb }, req.user);
      await row.save();
      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: 'LogisticsInOutEntry.POD_BOOKED',
        entityType: 'LogisticsInOutEntry',
        entityId: row._id,
        after: row.toObject ? row.toObject() : row,
        requestId: req.requestId,
      });
      return res.json({ data: row });
    }

    if (!OUTWARD_DELIVERY_OUTCOMES.includes(outcome)) {
      throw new AppError(
        `outcome must be one of: ${[...OUTWARD_DELIVERY_OUTCOMES, OUTWARD_POD_BOOKED_STATUS].join(', ')}`,
        400,
        'VALIDATION_ERROR'
      );
    }

    if (waitsForAwb(row) && row.assetRequestId && !trimStr(req.body.awbNumber)) {
      const request = await AssetRequest.findOne({ _id: row.assetRequestId, isDeleted: false });
      if (request?.status === 'APPROVED') {
        throw new AppError(
          `This parcel has no AWB yet. Click Issue on ${request.requestNumber || 'the request'} in Request One first.`,
          409,
          'AWB_REQUIRED'
        );
      }
    }
    const deliveredAt = trimStr(req.body.deliveredAt);
    if (deliveredAt) {
      const at = new Date(deliveredAt).getTime();
      // A date alone is read as UTC, which can be a few hours ahead of now in India.
      if (!Number.isFinite(at) || at > Date.now() + 6 * 60 * 60 * 1000) {
        throw new AppError('Delivery date must be a valid date, not in the future', 400, 'VALIDATION_ERROR');
      }
    }

    // A recall that never reached Tylo was counted into stock when it was packed: take it out again.
    const recallTurnedBack = outcome === 'RTO' && resolveEntryType(row.entryType) === 'Return';
    if (recallTurnedBack) {
      try {
        await undoStockMovements([row, ...others], req.user);
      } catch (err) {
        if (err?.code !== 'INSUFFICIENT_STOCK') throw err;
        throw new AppError(
          'These recalled goods were counted into stock and some have already been issued. Correct the stock first, then mark RTO.',
          409,
          'INSUFFICIENT_STOCK'
        );
      }
    }

    for (const entry of [row, ...others]) {
      entry.dispatchStatus = outcome;
      entry.deliveryOutcome = outcome;
      entry.closedAt = now;
      entry.deliveryMarkedBy = markedBy;
      if (outcome === 'Delivered') {
        entry.deliveredAt = trimStr(req.body.deliveredAt) || now;
      } else if (req.body.deliveredAt) {
        entry.deliveredAt = trimStr(req.body.deliveredAt);
      }
      if (req.body.remark || req.body.deliveryRemark) {
        const note = trimStr(req.body.remark || req.body.deliveryRemark);
        entry.remark = entry.remark ? `${entry.remark} | ${outcome}: ${note}` : `${outcome}: ${note}`;
      }
      if (req.body.awbNumber != null && trimStr(req.body.awbNumber)) {
        entry.awbNumber = trimStr(req.body.awbNumber);
      }
      await entry.save();

      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: 'LogisticsInOutEntry.DELIVERY',
        entityType: 'LogisticsInOutEntry',
        entityId: entry._id,
        after: entry.toObject ? entry.toObject() : entry,
        requestId: req.requestId,
        source: 'UI',
      });
    }
    if (recallTurnedBack) await moveDeviceAfterRto([row, ...others], req.user);

    res.json({ data: row });
  })
);

const deleteInOutEntry = asyncHandler(async (req, res) => {
  const row = await LogisticsInOutEntry.findOne({ _id: req.params.id, isDeleted: false });
  if (!row) throw new AppError('Transaction not found', 404);
  const { requireDeletionReason, commitUserSoftDeletion } = await import(
    '../deletion/deletionRemark.js'
  );
  const deletionReason = requireDeletionReason(req);
  await reverseInventoryUpdate(row, req.user);
  const before = row.toObject ? row.toObject() : { ...row };
  await commitUserSoftDeletion({
    req,
    collection: 'logistics_in_out_entries',
    doc: row,
    before,
    module: 'logistics',
    entityType: 'LogisticsInOutEntry',
    action: 'LogisticsInOutEntry.DELETE',
    deletionReason,
  });
  if (row.assetRequestId && row.assetRequestLineId) {
    await reopenRequestLines(row.assetRequestId, [row.assetRequestLineId]);
  }
  res.json({ data: { ok: true } });
});

router.delete('/in-out/:id', requireDeleteAccess, deleteInOutEntry);
// POST alias — some hosts block HTTP DELETE (same as other modules' /delete routes).
router.post('/in-out/:id/delete', requireDeleteAccess, deleteInOutEntry);

function computeKpis(items) {
  let totalQty = 0;
  let totalValue = 0;
  let availableQty = 0;
  let reservedQty = 0;
  let damagedQty = 0;
  let repairQty = 0;
  let lowStock = 0;
  let pendingDispatch = 0;

  for (const item of items) {
    const qty = Number(item.quantity) || 0;
    const value = (Number(item.unitValue) || 0) * qty;
    totalQty += qty;
    totalValue += value;
    const status = String(item.status || '');
    if (status === 'Available') availableQty += qty;
    if (status === 'Reserved') reservedQty += qty;
    if (status === 'Damaged') damagedQty += qty;
    if (status === 'Issued') pendingDispatch += qty;
    const threshold = Number(item.lowStockThreshold) || 0;
    if (threshold > 0 && status === 'Available' && qty <= threshold) lowStock += 1;
  }

  return {
    totalQty,
    totalValue,
    availableQty,
    reservedQty,
    damagedQty,
    repairQty,
    lowStock,
    pendingDispatch,
  };
}

/** Inventory KPIs via Mongo $group — never hydrate 50k stock rows. */
function inventoryKpiPipeline(match = { isDeleted: false }) {
  return [
    { $match: match },
    {
      $group: {
        _id: null,
        totalQty: { $sum: { $ifNull: ['$quantity', 0] } },
        totalValue: {
          $sum: {
            $multiply: [{ $ifNull: ['$unitValue', 0] }, { $ifNull: ['$quantity', 0] }],
          },
        },
        availableQty: {
          $sum: {
            $cond: [{ $eq: ['$status', 'Available'] }, { $ifNull: ['$quantity', 0] }, 0],
          },
        },
        reservedQty: {
          $sum: {
            $cond: [
              { $eq: ['$status', 'Reserved'] },
              { $ifNull: ['$quantity', 0] },
              0,
            ],
          },
        },
        damagedQty: {
          $sum: {
            $cond: [{ $eq: ['$status', 'Damaged'] }, { $ifNull: ['$quantity', 0] }, 0],
          },
        },
        repairQty: {
          $sum: {
            $cond: [{ $eq: ['$status', 'Disposed'] }, { $ifNull: ['$quantity', 0] }, 0],
          },
        },
        pendingDispatch: {
          $sum: {
            $cond: [
              { $eq: ['$status', 'Issued'] },
              { $ifNull: ['$quantity', 0] },
              0,
            ],
          },
        },
        lowStock: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ['$status', 'Available'] },
                  { $gt: [{ $ifNull: ['$lowStockThreshold', 0] }, 0] },
                  {
                    $lte: [
                      { $ifNull: ['$quantity', 0] },
                      { $ifNull: ['$lowStockThreshold', 0] },
                    ],
                  },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ];
}

function inventoryKpisFromAggRow(row) {
  if (!row) {
    return {
      totalQty: 0,
      totalValue: 0,
      availableQty: 0,
      reservedQty: 0,
      damagedQty: 0,
      repairQty: 0,
      lowStock: 0,
      pendingDispatch: 0,
    };
  }
  return {
    totalQty: Number(row.totalQty) || 0,
    totalValue: Number(row.totalValue) || 0,
    availableQty: Number(row.availableQty) || 0,
    reservedQty: Number(row.reservedQty) || 0,
    damagedQty: Number(row.damagedQty) || 0,
    repairQty: Number(row.repairQty) || 0,
    lowStock: Number(row.lowStock) || 0,
    pendingDispatch: Number(row.pendingDispatch) || 0,
  };
}

router.get(
  '/dashboard',
  canRead,
  asyncHandler(async (req, res) => {
    const [rows, usageRows, warehouses] = await Promise.all([
      loadDashboardRows(),
      listUsageMerged(),
      LogisticsWarehouse.find({ isDeleted: false }).select('_id name city state').lean(),
    ]);
    const warehouseById = new Map(
      (warehouses || []).map((wh) => [String(wh._id), wh]),
    );
    const enrichedRows = rows.map((row) => {
      if (String(row.fromCity || '').trim()) return row;
      const whId = String(row.sourceWarehouseId || row.warehouseId || '').trim();
      const wh = whId ? warehouseById.get(whId) : null;
      if (!wh || !String(wh.city || '').trim()) return row;
      return {
        ...row,
        fromCity: String(wh.city || '').trim(),
        fromState: String(wh.state || row.fromState || '').trim(),
      };
    });
    const data = buildDashboard(enrichedRows, usageRows, {
      month: req.query.month,
      dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo,
      inventoryType: req.query.inventoryType,
      hcwId: req.query.hcwId,
      state: req.query.state,
    });
    res.json({ data });
  })
);

router.get(
  '/usage',
  canRead,
  asyncHandler(async (req, res) => {
    await syncUsageFromCamps();
    const { page, limit, skip, sort } = parsePagination(req.query, { maxLimit: 500 });
    const filter = { isDeleted: false };
    const andParts = [];
    if (req.query.hcw) {
      const re = new RegExp(escapeRegex(String(req.query.hcw)), 'i');
      andParts.push({ $or: [{ hcwName: re }, { hcwId: re }] });
    }
    if (req.query.location || req.query.city) {
      filter.machineCity = new RegExp(escapeRegex(String(req.query.location || req.query.city)), 'i');
    }
    if (req.query.q) {
      const re = new RegExp(escapeRegex(String(req.query.q)), 'i');
      andParts.push({
        $or: [
          { inventoryType: re },
          { processName: re },
          { doctorName: re },
          { clientName: re },
          { hcwName: re },
          { productName: re },
        ],
      });
    }
    if (andParts.length === 1) Object.assign(filter, andParts[0]);
    else if (andParts.length > 1) filter.$and = andParts;
    const [data, total] = await Promise.all([
      LogisticsUsageEntry.find(filter)
        .sort(sort || '-campDate')
        .skip(skip)
        .limit(limit),
      LogisticsUsageEntry.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  })
);

router.post(
  '/usage',
  canWrite,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const screenCount = Number(body.screenCount ?? body.usedQty ?? 0) || 0;
    const wastage = Number(body.wastage ?? body.wastageQty ?? 0) || 0;
    const row = await LogisticsUsageEntry.create({
      hcwId: trimStr(body.hcwId),
      hcwName: trimStr(body.hcwName),
      clientName: trimStr(body.clientName),
      processName: trimStr(body.processName),
      inventoryType: trimStr(body.inventoryType || body.productName),
      productName: trimStr(body.productName || body.inventoryType),
      doctorName: trimStr(body.doctorName),
      machineCity: trimStr(body.machineCity || body.city),
      campDate: trimStr(body.campDate),
      screenCount,
      usedQty: screenCount,
      wastage,
      perUnitCost: Number(body.perUnitCost) || 0,
      campRequestId: body.campRequestId || null,
      source: body.campRequestId ? 'camp' : 'manual',
      remark: trimStr(body.remark),
      productId: body.productId || null,
      warehouseId: body.warehouseId || null,
      batchNumber: trimStr(body.batchNumber),
      expiryDate: trimStr(body.expiryDate),
      consumeFromWarehouse: Boolean(body.consumeFromWarehouse),
      appliedUsedQty: 0,
      appliedWastageQty: 0,
      isActive: true,
    });
    await applyUsageInventoryEffect(row, req.user);
    res.status(201).json({ data: row });
  })
);

router.patch(
  '/usage/:id',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await LogisticsUsageEntry.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Usage row not found', 404);
    const body = req.body || {};
    const fields = [
      'hcwId',
      'hcwName',
      'clientName',
      'processName',
      'inventoryType',
      'productName',
      'doctorName',
      'machineCity',
      'campDate',
      'remark',
    ];
    for (const f of fields) {
      if (body[f] != null) row[f] = trimStr(body[f]);
    }
    if (body.screenCount != null || body.usedQty != null) {
      const n = Number(body.screenCount ?? body.usedQty) || 0;
      row.screenCount = n;
      row.usedQty = n;
    }
    if (body.wastage != null || body.wastageQty != null) {
      row.wastage = Number(body.wastage ?? body.wastageQty) || 0;
    }
    if (body.perUnitCost != null) row.perUnitCost = Number(body.perUnitCost) || 0;
    if (body.productId !== undefined) row.productId = body.productId || null;
    if (body.warehouseId !== undefined) row.warehouseId = body.warehouseId || null;
    if (body.batchNumber != null) row.batchNumber = trimStr(body.batchNumber);
    if (body.expiryDate != null) row.expiryDate = trimStr(body.expiryDate);
    if (body.consumeFromWarehouse != null) {
      row.consumeFromWarehouse = Boolean(body.consumeFromWarehouse);
    }
    await row.save();
    await applyUsageInventoryEffect(row, req.user);
    res.json({ data: row });
  })
);

router.get(
  '/inventory/availability',
  canRead,
  asyncHandler(async (req, res) => {
    const txn = {
      productId: req.query.productId || null,
      sku: trimStr(req.query.sku),
      serialNumber: trimStr(req.query.serialNumber),
      batchNumber: trimStr(req.query.batchNumber),
      expiryDate: trimStr(req.query.expiryDate),
      productName: trimStr(req.query.productName || req.query.name),
      itemName: trimStr(req.query.productName || req.query.name),
      deviceName: trimStr(req.query.productName || req.query.name),
    };
    const warehouseId = req.query.warehouseId || null;
    const available = await sumAvailableQty(txn, warehouseId);
    res.json({ data: { availableQty: available, warehouseId, productId: txn.productId } });
  })
);

router.get(
  '/inventory/lots',
  canRead,
  asyncHandler(async (req, res) => {
    const productId = req.query.productId || null;
    const productName = trimStr(req.query.productName || req.query.name);
    const warehouseId = req.query.warehouseId || null;
    if (!productId && !productName) {
      throw new AppError('productId or productName is required', 400, 'VALIDATION_ERROR');
    }
    const lots = await listAvailableLots({
      productId,
      productName,
      warehouseId,
      repair: true,
    });
    res.json({
      data: lots,
      meta: {
        productId,
        productName,
        warehouseId,
        totalQty: lots.reduce((sum, lot) => sum + (Number(lot.qty) || 0), 0),
      },
    });
  })
);

router.get(
  '/inventory/summary',
  canRead,
  asyncHandler(async (_req, res) => {
    const rows = await LogisticsStockItem.aggregate(inventoryKpiPipeline());
    res.json({ data: inventoryKpisFromAggRow(rows?.[0]) });
  })
);

/** All inventory ledger lines (Inward & Outward) */
router.get(
  '/ledger',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = {};
    if (req.query.direction) {
      const d = String(req.query.direction).toUpperCase();
      if (d === 'IN' || d === 'OUT') filter.direction = d;
    }
    if (req.query.movementTypeCode) filter.movementTypeCode = String(req.query.movementTypeCode);
    if (req.query.warehouseId) filter.warehouseId = req.query.warehouseId;
    if (req.query.q) {
      applyTextSearch(filter, req.query.q, ['remarks', 'movementTypeCode', 'actorEmail', 'referenceType']);
    }
    const [data, total] = await Promise.all([
      LogisticsLedgerEntry.find(filter)
        .sort(sort || '-at')
        .skip(skip)
        .limit(limit),
      LogisticsLedgerEntry.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  })
);

router.get(
  '/inventory',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = { isDeleted: false };
    if (req.query.warehouseId) filter.warehouseId = req.query.warehouseId;
    if (req.query.status) filter.status = req.query.status;
    if (req.query.categoryId) filter.categoryId = req.query.categoryId;
    if (req.query.productId) filter.productId = req.query.productId;
    if (req.query.productType) {
      const want = resolveProductType(req.query.productType) || String(req.query.productType);
      const aliases = Object.entries(IN_OUT_PRODUCT_TYPE_ALIASES)
        .filter(([, canonical]) => canonical === want)
        .map(([alias]) => alias);
      filter.productType = { $in: [...new Set([want, String(req.query.productType), ...aliases])] };
    }
    if (req.query.q) {
      await applyLinkedSearch(
        filter,
        req.query.q,
        ['name', 'sku', 'serialNumber', 'imei', 'batchNumber', 'status'],
        async (re) => linkedTo('warehouseId', await LogisticsWarehouse.find({ isDeleted: false, name: re })),
      );
    }
    const [data, total, kpiRows] = await Promise.all([
      LogisticsStockItem.find(filter).sort(sort || '-updatedAt').skip(skip).limit(limit),
      LogisticsStockItem.countDocuments(filter),
      LogisticsStockItem.aggregate(inventoryKpiPipeline(filter)),
    ]);
    res.json({
      ...paginated(data, total, page, limit),
      summary: inventoryKpisFromAggRow(kpiRows?.[0]),
    });
  })
);

router.post(
  '/inventory',
  canWrite,
  asyncHandler(async (req, res) => {
    const name = trimStr(req.body.name);
    if (!name) throw new AppError('Asset / item name is required', 400, 'VALIDATION_ERROR');
    const serialNumber = trimStr(req.body.serialNumber) || null;
    const imei = trimStr(req.body.imei) || null;
    if (serialNumber) {
      const clash = await LogisticsStockItem.findOne({ serialNumber, isDeleted: false });
      if (clash) {
        throw new AppError(`Serial “${serialNumber}” already exists`, 400, 'DUPLICATE_SERIAL');
      }
    }
    if (imei) {
      const clash = await LogisticsStockItem.findOne({ imei, isDeleted: false });
      if (clash) throw new AppError(`IMEI “${imei}” already exists`, 400, 'DUPLICATE_IMEI');
    }
    const quantity = Number(req.body.quantity);
    const productType =
      resolveProductType(req.body.productType) || trimStr(req.body.productType) || '';
    const row = await LogisticsStockItem.create({
      sku: trimStr(req.body.sku).toUpperCase(),
      name,
      serialNumber,
      imei,
      batchNumber: trimStr(req.body.batchNumber) || null,
      categoryId: req.body.categoryId || null,
      uomId: req.body.uomId || null,
      warehouseId: req.body.warehouseId || null,
      locationId: req.body.locationId || null,
      productType,
      status: trimStr(req.body.status) || 'Available',
      quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
      unitValue: Number(req.body.unitValue) || 0,
      lowStockThreshold: Number(req.body.lowStockThreshold) || 0,
      tyloAssetId: null,
      remarks: trimStr(req.body.remarks),
      isActive: true,
    });

    await LogisticsLedgerEntry.create({
      stockItemId: row._id,
      movementTypeCode: 'ADJUST_IN',
      direction: 'IN',
      quantityDelta: row.quantity,
      warehouseId: row.warehouseId,
      locationId: row.locationId,
      referenceType: 'MANUAL_OPENING',
      remarks: 'Opening balance (Phase 1)',
      actorId: req.user._id,
      actorEmail: req.user.email,
      at: new Date().toISOString(),
    });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'LogisticsStockItem.CREATE',
      entityType: 'LogisticsStockItem',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });

    res.status(201).json({ data: row });
  })
);

router.patch(
  '/inventory/:id',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await LogisticsStockItem.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Stock item not found', 404);

    if (req.body.serialNumber != null) {
      const serialNumber = trimStr(req.body.serialNumber) || null;
      if (serialNumber && serialNumber !== row.serialNumber) {
        const clash = await LogisticsStockItem.findOne({ serialNumber, isDeleted: false });
        if (clash && String(clash._id) !== String(row._id)) {
          throw new AppError(`Serial “${serialNumber}” already exists`, 400, 'DUPLICATE_SERIAL');
        }
      }
      row.serialNumber = serialNumber;
    }
    if (req.body.imei != null) {
      const imei = trimStr(req.body.imei) || null;
      if (imei && imei !== row.imei) {
        const clash = await LogisticsStockItem.findOne({ imei, isDeleted: false });
        if (clash && String(clash._id) !== String(row._id)) {
          throw new AppError(`IMEI “${imei}” already exists`, 400, 'DUPLICATE_IMEI');
        }
      }
      row.imei = imei;
    }

    const fields = [
      'sku',
      'name',
      'batchNumber',
      'categoryId',
      'uomId',
      'warehouseId',
      'locationId',
      'status',
      'remarks',
    ];
    for (const f of fields) {
      if (req.body[f] !== undefined) {
        row[f] = typeof req.body[f] === 'string' ? trimStr(req.body[f]) : req.body[f];
      }
    }
    if (req.body.quantity != null) {
      const q = Number(req.body.quantity);
      if (!Number.isFinite(q) || q < 0) throw new AppError('Invalid quantity', 400, 'VALIDATION_ERROR');
      row.quantity = q;
    }
    if (req.body.unitValue != null) row.unitValue = Number(req.body.unitValue) || 0;
    if (req.body.lowStockThreshold != null) {
      row.lowStockThreshold = Number(req.body.lowStockThreshold) || 0;
    }
    if (req.body.sku != null) row.sku = trimStr(req.body.sku).toUpperCase();

    await row.save();
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'LogisticsStockItem.UPDATE',
      entityType: 'LogisticsStockItem',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });
    res.json({ data: row });
  })
);

router.get(
  '/inventory/:id/ledger',
  canRead,
  asyncHandler(async (req, res) => {
    const rows = await LogisticsLedgerEntry.find({ stockItemId: req.params.id })
      .sort('-at')
      .limit(200);
    res.json({ data: rows });
  })
);

/** Test seam: stock movement helpers for Goods Receipt / Goods Issue edits and deletes. */
export const inOutInventoryForTests = { applyInventoryUpdate, reverseInventoryUpdate, reapplyInventoryAfterEdit };

export default router;
