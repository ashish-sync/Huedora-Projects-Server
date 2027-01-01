import { Router } from 'express';
import path from 'path';
import { pipeUploadToResponse } from '../../storage/serveUpload.js';
import { createHash, randomBytes } from 'crypto';
import { authenticate, requirePermission, requireDeleteAccess } from '../../middleware/auth.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { PERMISSIONS, RAISE_REQUEST_PERMISSIONS } from '../../config/constants.js';
import { writeAudit } from '../../utils/audit.js';
import { applyArchiveListFilter } from '../retention/archivePolicy.js';
import { applyLinkedSearch, linkedTo } from '../../utils/textSearch.js';
import {
  AssetRequest,
  AssetRequestUploadInvite,
  ALL_REQUEST_TYPES,
  ASSET_REQUIRED_TYPES,
  LOGISTICS_KINDS,
  LOGISTICS_MODES,
  LOGISTICS_PRIORITIES,
  OTHER_REQUEST_OPTIONS,
  HIRING_TYPES,
  HIRING_HCW_TYPES,
  HIRING_CAMP_TYPES,
  HIRING_METHODS,
  normalizeRequestType,
  normalizeLogisticsKind,
  normalizeLogisticsMode,
  normalizeLogisticsPriority,
  typeLabel,
} from './assetRequest.model.js';
import { Asset } from '../assets/asset.model.js';
import { AssetEvent } from '../assets/assetEvent.model.js';
import {
  isUnderRepairsStatus,
  readRepairReturnDate,
  repairEndPatch,
  repairStartPatch,
} from '../assets/assetRepair.js';
import { DeviceMaster } from '../devices/device.model.js';
import { Contact } from '../contacts/contact.model.js';
import { findPerson } from '../contacts/contactWorkers.js';
import {
  LogisticsCategory,
  LogisticsExpenseCategory,
  LogisticsExpenseSubCategory,
  LogisticsProduct,
  LogisticsUom,
  LogisticsWarehouse,
} from '../logistics/logistics.model.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from '../campOps/campOps.model.js';
import {
  assertNothingOut,
  assertReadyToIssue,
  moveDeviceOnIssue,
  packedEntries,
  waitsForAwb,
  withPackedRecalls,
} from './goodsFulfilment.js';
import {
  IN_OUT_PRODUCT_TYPES,
  IN_OUT_PRODUCT_TYPE_ALIASES,
  DOCUMENT_PRODUCT_NAMES,
} from '../logistics/logistics.constants.js';
import { nextRequestNumber } from './requestNumbering.js';
import { notifyEvent, notifyUser } from '../notifications/notifyEvent.js';
import { notifyRmInvolvement } from '../users/rmInvolve.js';
import { hasDirectReports } from '../users/user.hierarchy.js';
import { User } from '../users/user.model.js';
import { Role } from '../users/role.model.js';
import { sendExcel } from '../../utils/excelExport.js';
import { formatDate, normalizeTimeOfDay } from '../../utils/dateFormat.js';
import {
  productPhotoUpload,
  reimbursementBillUpload,
  requestAttachmentUpload,
  imageMetadata,
  existingImageFilePath,
  existingAttachmentFilePath,
  removeImageFile,
  removeAttachmentFile,
} from './productImage.js';
import { createMasterFromPayload, assertMasterWritePermission } from '../masters/createMaster.js';
import {
  moduleForEntity,
  validateMasterAddPayload,
  MASTER_ENTITY_IDS,
} from '../masters/masterCatalog.js';
import {
  ALL_TYPE_MANAGE_PERMISSIONS,
  applyActorListScope,
  canCancelRequest,
  canMutateRequestAttachments,
  canProcessRequest,
  canProcessRequestType,
  canViewRequest,
  canViewRequestAsync,
  isRequestAdmin,
  isRequestOwner,
  resolveTeamIds,
} from './requestAccess.js';
import {
  buildHiringUpdateEntry,
  canCreatorEditHiringDetails,
  hasOpenClarification,
  hiringUpdatesOf,
  normalizeHiringProgress,
  normalizeHiringUpdateKind,
  pickHiringDetailPatch,
  resolveOpenClarifications,
} from './hiringUpdates.js';
import { buildProcessOutcome, PROCESSABLE_TYPES } from './requestProcess.js';
import { recordSourcePayment } from '../finance/paymentLedger.service.js';
import { createTrainingTodoForScheduler } from './scheduleTrainingTodo.js';
import { createEvent } from '../calendar/calendar.service.js';
import { assertApprovalAuthority } from '../users/approvalAuthority.js';
import { collectUserPermissions } from '../users/userAccess.js';
import fs from 'fs';

const router = Router();
router.use(authenticate);

const hasReadPermission = requirePermission(
  PERMISSIONS.ASSET_REQUESTS_READ,
  ...RAISE_REQUEST_PERMISSIONS,
  PERMISSIONS.ASSET_REQUESTS_APPROVE,
  PERMISSIONS.REPAIRS_READ,
  // Deprecated aliases (kept for existing roles until catalog cleanup settles)
  PERMISSIONS.MOVEMENTS_READ,
  ...ALL_TYPE_MANAGE_PERMISSIONS
);

/** Managers get in without a Request One permission; every route here still limits them to their own team. */
const canRead = (req, res, next) =>
  hasReadPermission(req, res, (denied) => {
    if (!denied || !req.user) return next(denied);
    return hasDirectReports(req.user._id).then((manages) => next(manages ? undefined : denied), next);
  });

router.get(
  '/meta',
  canRead,
  asyncHandler(async (_req, res) => {
    const { buildAssetRequestsMeta } = await import('./assetRequests.meta.js');
    res.json({ data: buildAssetRequestsMeta() });
  })
);
const canRequest = requirePermission(
  ...RAISE_REQUEST_PERMISSIONS,
  PERMISSIONS.REPAIRS_WRITE,
  PERMISSIONS.MAINTENANCE_WRITE,
  PERMISSIONS.MOVEMENTS_REQUEST
);

const FORM_ASSET_FIELDS = [
  '_id', 'assetTag', 'serialNumber', 'deviceNameSnapshot', 'name', 'status', 'custody', 'location', 'hcwId',
  'custodianName', 'custodianContact', 'custodianCity', 'custodianState',
];
const pick = (row, fields) => Object.fromEntries(fields.map((field) => [field, row[field]]));

/**
 * Lists the New Request form needs. Anyone who may raise a request gets them, without
 * needing Movement One or Asset One; prices and other module data are left out.
 */
router.get(
  '/form-options',
  canRequest,
  asyncHandler(async (req, res) => {
    const may = (...permissions) =>
      hasAnyPermission(req, [PERMISSIONS.ASSET_REQUESTS_REQUEST, PERMISSIONS.MOVEMENTS_REQUEST, ...permissions]);
    const forGoods = may(PERMISSIONS.LOGISTICS_REQUEST);
    const forProducts = forGoods || may(PERMISSIONS.MASTERS_PRODUCTS_REQUEST);
    const forAssets =
      forGoods || may(PERMISSIONS.ASSETS_REQUEST, PERMISSIONS.REPAIRS_WRITE, PERMISSIONS.MAINTENANCE_WRITE);
    const active = { isDeleted: false, isActive: true };
    const [products, uoms, categories, warehouses, assets] = await Promise.all([
      forProducts ? LogisticsProduct.find(active).sort('name').limit(2000) : [],
      forProducts ? LogisticsUom.find(active).sort('name').limit(200) : [],
      forProducts ? LogisticsCategory.find(active).sort('name').limit(500) : [],
      forProducts ? LogisticsWarehouse.find(active).sort('name').limit(500) : [],
      forAssets
        ? Asset.find({ isDeleted: false }).populate('contactId', 'name').sort('-createdAt').limit(2000)
        : [],
    ]);
    res.json({
      data: {
        products: products.map((row) => pick(row, ['_id', 'name', 'sku', 'productType', 'categoryId', 'uomId'])),
        uoms: uoms.map((row) => pick(row, ['_id', 'name', 'code'])),
        categories: categories.map((row) => pick(row, ['_id', 'name', 'code'])),
        warehouses: warehouses.map((row) => pick(row, ['_id', 'name', 'code'])),
        assets: assets.map((row) => ({
          ...pick(row, FORM_ASSET_FIELDS),
          contactId: row.contactId?._id ? pick(row.contactId, ['_id', 'name']) : row.contactId || null,
        })),
      },
    });
  })
);

function hasAnyPermission(req, permissions) {
  return (
    req.permissions?.has(PERMISSIONS.ALL) ||
    permissions.some((permission) => req.permissions?.has(permission))
  );
}

const REQUEST_SEARCH_FIELDS = [
  'requestNumber', 'reason', 'assetName', 'hireeName', 'hiringName', 'trainingTopic', 'trainingName',
  'traineeName', 'awbNumber', 'processReference', 'payeeName', 'clientName', 'clientCode', 'toName', 'toCity',
  'logisticsProducts.productName',
];

/** Shared list/export filters: type, status, text search, created date range. */
async function applyRequestListQueryFilters(filter, query = {}) {
  const requestId = String(query.requestId || '').trim();
  if (requestId) filter._id = requestId;
  if (query.status) {
    filter.status = String(query.status).trim().toUpperCase();
  }
  if (query.requestType) {
    const raw = String(query.requestType).trim().toUpperCase();
    if (raw === 'SERVICE') {
      filter.requestType = { $in: ['REPAIR', 'MAINTENANCE'] };
    } else {
      const t = normalizeRequestType(query.requestType);
      if (t === 'LOGISTICS') {
        filter.requestType = { $in: ['LOGISTICS', 'MOVEMENT'] };
      } else if (t) {
        filter.requestType = t;
      }
    }
  }
  await applyLinkedSearch(filter, query.q, REQUEST_SEARCH_FIELDS, async (regex) => {
    const [people, contacts] = await Promise.all([
      User.find({ isDeleted: false, $or: [{ fullName: regex }, { email: regex }] }),
      Contact.find({ isDeleted: false, $or: [{ name: regex }, { city: regex }] }),
    ]);
    const types = ALL_REQUEST_TYPES.filter((type) => regex.test(typeLabel(type).replace(/ Requests?$/, '')));
    return [
      ...linkedTo('requestorId', people),
      ...['contactId', 'fromContactId', 'toContactId'].flatMap((field) => linkedTo(field, contacts)),
      ...(types.length ? [{ requestType: { $in: types } }] : []),
    ];
  });
  const dateFrom = String(query.dateFrom || query.from || '').trim();
  const dateTo = String(query.dateTo || query.to || '').trim();
  if (dateFrom || dateTo) {
    filter.createdAt = {};
    if (dateFrom) {
      const from = new Date(`${dateFrom}T00:00:00.000+05:30`);
      if (Number.isFinite(from.getTime())) filter.createdAt.$gte = from.toISOString();
    }
    if (dateTo) {
      const to = new Date(`${dateTo}T23:59:59.999+05:30`);
      if (Number.isFinite(to.getTime())) filter.createdAt.$lte = to.toISOString();
    }
    if (!filter.createdAt.$gte && !filter.createdAt.$lte) delete filter.createdAt;
  }
  return filter;
}

/** The module Request level that covers this request. Hiring, Training and other topics need Request One's own. */
function moduleRequestPermission(requestType, details) {
  switch (requestType) {
    case 'REPAIR':
    case 'MAINTENANCE':
      return PERMISSIONS.ASSETS_REQUEST;
    case 'LOGISTICS':
    case 'MOVEMENT':
      return PERMISSIONS.LOGISTICS_REQUEST;
    case 'REIMBURSEMENT':
      return PERMISSIONS.FINANCE_REQUEST;
    case 'MASTER_ADD':
      return ['inventory', 'movement'].includes(moduleForEntity(details.masterEntity))
        ? PERMISSIONS.MASTERS_PRODUCTS_REQUEST
        : PERMISSIONS.MASTERS_PEOPLE_REQUEST;
    case 'OTHER':
      if (details.otherCategory === 'Asset Request') return PERMISSIONS.ASSETS_REQUEST;
      return details.otherCategory === 'Document Request' ? PERMISSIONS.AGREEMENTS_REQUEST : null;
    default:
      return null;
  }
}

function assertCreatePermission(req, requestType, details) {
  const permissions = [PERMISSIONS.ASSET_REQUESTS_REQUEST];
  if (requestType === 'REPAIR') permissions.push(PERMISSIONS.REPAIRS_WRITE);
  else if (requestType === 'MAINTENANCE') permissions.push(PERMISSIONS.MAINTENANCE_WRITE);
  const own = moduleRequestPermission(requestType, details);
  if (own) permissions.push(own);
  if (!hasAnyPermission(req, permissions)) {
    throw new AppError('Forbidden for this request type', 403, 'FORBIDDEN');
  }
}

function assertProductImageAccess(req, row) {
  if (!['REPAIR', 'MAINTENANCE'].includes(row.requestType)) {
    throw new AppError(
      'Product images are only available for Repair & Service Request entries',
      400,
      'INVALID_REQUEST_TYPE'
    );
  }
  if (!['REQUESTED', 'APPROVED'].includes(row.status)) {
    throw new AppError('Request is no longer active', 409, 'INVALID_STATUS');
  }
  if (!canMutateRequestAttachments(req.user, req.permissions, row)) {
    throw new AppError('Forbidden', 403, 'FORBIDDEN');
  }
}

function assertBillAccess(req, row) {
  if (row.requestType !== 'REIMBURSEMENT') {
    throw new AppError(
      'Bills are only available for Finance One Request entries',
      400,
      'INVALID_REQUEST_TYPE'
    );
  }
  if (!['REQUESTED', 'APPROVED'].includes(row.status)) {
    throw new AppError('Request is no longer active', 409, 'INVALID_STATUS');
  }
  if (!canMutateRequestAttachments(req.user, req.permissions, row)) {
    throw new AppError('Forbidden', 403, 'FORBIDDEN');
  }
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function assertOtherAttachmentAccess(req, row) {
  if (!['OTHER', 'MASTER_ADD'].includes(row.requestType)) {
    throw new AppError(
      'Attachments are only available here for Other Requests and Master One Request',
      400,
      'INVALID_REQUEST_TYPE'
    );
  }
  if (!['REQUESTED', 'APPROVED'].includes(row.status)) {
    throw new AppError('Request is no longer active', 409, 'INVALID_STATUS');
  }
  if (!canMutateRequestAttachments(req.user, req.permissions, row)) {
    throw new AppError('Forbidden', 403, 'FORBIDDEN');
  }
}

function assertJdAccess(req, row) {
  if (row.requestType !== 'HIRING') {
    throw new AppError(
      'Job descriptions are only available for Hiring Request entries',
      400,
      'INVALID_REQUEST_TYPE'
    );
  }
  if (!['REQUESTED', 'APPROVED'].includes(row.status)) {
    throw new AppError('Request is no longer active', 409, 'INVALID_STATUS');
  }
  if (!canMutateRequestAttachments(req.user, req.permissions, row)) {
    throw new AppError('Forbidden', 403, 'FORBIDDEN');
  }
}

function assertCanProcessRequest(req, row, action = 'process') {
  if (canProcessRequest(req.user, req.permissions, row)) return;
  throw new AppError(`Forbidden to ${action} this request`, 403, 'FORBIDDEN');
}

function contactIdOf(asset) {
  if (!asset) return null;
  const raw = asset.contactId || asset.hcwId;
  if (!raw) return null;
  if (typeof raw === 'object') return raw._id || raw.id || null;
  return raw;
}

async function buildLinkedSnapshot(assetId) {
  const asset = await Asset.findOne({ _id: assetId, isDeleted: false });
  if (!asset) throw new AppError('Asset not found', 404);

  const cid = contactIdOf(asset);
  let contact = null;
  if (cid) {
    contact = await findPerson(cid);
  }

  return {
    assetId: asset._id,
    assetTag: asset.assetTag || null,
    serialNumber: asset.serialNumber || null,
    assetName: asset.deviceNameSnapshot || asset.name || '',
    assetCustody: asset.custody || '',
    custodianState: asset.custodianState || asset.location?.state || contact?.state || '',
    custodianName: asset.custodianName || contact?.name || '',
    custodianContact: asset.custodianContact || contact?.contact || contact?.mobile || '',
    custodianCity: asset.custodianCity || asset.location?.city || contact?.city || '',
    contactId: contact?._id || cid || null,
    fromStatus: asset.status,
  };
}

function emptyLinkedSnapshot() {
  return {
    assetId: null,
    assetTag: null,
    serialNumber: null,
    assetName: '',
    assetCustody: '',
    custodianState: '',
    custodianName: '',
    custodianContact: '',
    custodianCity: '',
    contactId: null,
    fromStatus: null,
  };
}

function trim(value) {
  return value == null ? '' : String(value).trim();
}

async function resolveContact(contactId, label) {
  if (!contactId) return null;
  const contact = await findPerson(contactId);
  if (!contact) {
    throw new AppError(`${label} contact not found`, 400, 'VALIDATION_ERROR');
  }
  return contact;
}

function endpointSnapshot(prefix, body, contact, fallback = {}) {
  return {
    [`${prefix}ContactId`]: contact?._id || body[`${prefix}ContactId`] || fallback.contactId || null,
    [`${prefix}State`]: trim(body[`${prefix}State`]) || contact?.state || fallback.state || '',
    [`${prefix}City`]: trim(body[`${prefix}City`]) || contact?.city || fallback.city || '',
    [`${prefix}Name`]: trim(body[`${prefix}Name`]) || contact?.name || fallback.name || '',
    [`${prefix}Number`]:
      trim(body[`${prefix}Number`]) ||
      contact?.contact ||
      contact?.mobile ||
      fallback.number ||
      '',
    [`${prefix}PinCode`]:
      trim(body[`${prefix}PinCode`]) || contact?.pinCode || fallback.pinCode || '',
    [`${prefix}Address`]:
      trim(body[`${prefix}Address`]) || contact?.address || fallback.address || '',
  };
}

function hasEndpoint(snapshot, prefix) {
  return Boolean(snapshot[`${prefix}ContactId`] || snapshot[`${prefix}Name`]);
}

/** The AWB entered on Issue goes to the request's PODs that are waiting for one. */
async function sendAwbToPods(request) {
  for (const entry of await packedEntries(request._id)) {
    if (!waitsForAwb(entry)) continue;
    entry.awbNumber = request.awbNumber;
    await entry.save();
  }
}

function logisticsFlow(kind) {
  const normalized = trim(normalizeLogisticsKind(kind)).toLowerCase().replace(/[^a-z]/g, '');
  if (['intertransfer', 'transfer', 'interlocationtransfer'].includes(normalized)) {
    return 'INTER_TRANSFER';
  }
  if (
    ['freshdispatch', 'goodsissue', 'dispatch', 'delivery'].includes(normalized)
  ) {
    return 'FRESH_DISPATCH';
  }
  if (['recallpickup', 'recall', 'pickup', 'return'].includes(normalized)) {
    return 'RECALL_PICKUP';
  }
  return null;
}

const ASSET_LINKED_PRODUCT_TYPES = new Set([
  'Medical Device',
  'Non-Medical Device',
]);

function normalizeLogisticsProductType(raw) {
  const value = trim(raw);
  const canonical = IN_OUT_PRODUCT_TYPES.find(
    (item) => item.toLowerCase() === value.toLowerCase()
  );
  if (canonical) return canonical;
  const alias = Object.entries(IN_OUT_PRODUCT_TYPE_ALIASES).find(
    ([key]) => key.toLowerCase() === value.toLowerCase()
  );
  return alias?.[1] || null;
}

async function normalizeLogisticsProducts(rawProducts) {
  if (!Array.isArray(rawProducts) || !rawProducts.length) {
    throw new AppError(
      'At least one logistics product is required',
      400,
      'VALIDATION_ERROR'
    );
  }

  const products = [];
  const lineIds = new Set();
  const productKeys = new Set();
  for (let index = 0; index < rawProducts.length; index += 1) {
    const input = rawProducts[index];
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new AppError(
        `Goods issue product ${index + 1} is invalid`,
        400,
        'VALIDATION_ERROR'
      );
    }

    const productId = trim(input.productId) || null;
    const qty = Number(input.qty);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new AppError(
        `Goods issue product ${index + 1} quantity must be greater than zero`,
        400,
        'VALIDATION_ERROR'
      );
    }

    let productType;
    let productName;
    let canonicalProductId = null;
    let productUomId = null;
    if (productId) {
      const product = await LogisticsProduct.findOne({
        _id: productId,
        isDeleted: false,
        isActive: true,
      });
      if (!product) {
        throw new AppError(
          `Goods issue product ${index + 1} references an invalid product`,
          400,
          'VALIDATION_ERROR'
        );
      }
      canonicalProductId = product._id;
      productType = normalizeLogisticsProductType(product.productType);
      productName = trim(product.name);
      productUomId = product.uomId || null;
    } else {
      productType = normalizeLogisticsProductType(input.productType);
      productName = trim(input.productName);
    }

    if (!productType || !IN_OUT_PRODUCT_TYPES.includes(productType)) {
      throw new AppError(
        `Goods issue product ${index + 1} type must be one of: ${IN_OUT_PRODUCT_TYPES.join(', ')}`,
        400,
        'VALIDATION_ERROR'
      );
    }
    if (!productName) {
      throw new AppError(
        `Goods issue product ${index + 1} requires a product name or valid productId`,
        400,
        'VALIDATION_ERROR'
      );
    }
    if (productType === 'Document' && !DOCUMENT_PRODUCT_NAMES.includes(productName)) {
      throw new AppError(
        `Document model/name must be one of: ${DOCUMENT_PRODUCT_NAMES.join(', ')}`,
        400,
        'VALIDATION_ERROR'
      );
    }

    const productKey = canonicalProductId
      ? `id:${String(canonicalProductId)}`
      : `name:${productType.toLowerCase()}:${productName.toLowerCase()}`;
    if (productKeys.has(productKey)) {
      throw new AppError(
        `The same logistics product cannot be added more than once`,
        400,
        'DUPLICATE_PRODUCT'
      );
    }
    productKeys.add(productKey);

    const lineId = trim(input.lineId) || randomBytes(12).toString('hex');
    if (lineIds.has(lineId)) {
      throw new AppError(
        `Goods issue product ${index + 1} has a duplicate lineId`,
        400,
        'VALIDATION_ERROR'
      );
    }
    lineIds.add(lineId);

    let uomId = trim(input.uomId) || (productUomId ? String(productUomId) : null);
    if (uomId) {
      const uom = await LogisticsUom.findOne({ _id: uomId, isDeleted: false });
      if (!uom) {
        throw new AppError(
          `Goods issue product ${index + 1} has an invalid UOM`,
          400,
          'VALIDATION_ERROR'
        );
      }
      uomId = uom._id;
    } else {
      throw new AppError(
        `Goods issue product ${index + 1} requires a UOM`,
        400,
        'VALIDATION_ERROR'
      );
    }

    products.push({
      lineId,
      productType,
      productId: canonicalProductId,
      productName,
      qty,
      uomId,
    });
  }
  return products;
}

function logisticsProductsNeedAsset(products) {
  return (products || []).some((item) =>
    ASSET_LINKED_PRODUCT_TYPES.has(item.productType)
  );
}

function productSummary(products) {
  return (products || [])
    .map((item) => `${item.productName} (${item.productType}) × ${item.qty}`)
    .join('; ');
}

function requestProductLineIds(row) {
  return (row.logisticsProducts || []).map(
    (item, index) => item.lineId || `legacy-line-${index + 1}`
  );
}

async function preferredVendorSnapshot(body) {
  const id = body.preferredVendorContactId || null;
  if (!id) {
    return {
      preferredVendorContactId: null,
      preferredVendor: '',
    };
  }
  const contact = await resolveContact(id, 'Preferred vendor');
  return {
    preferredVendorContactId: contact._id,
    preferredVendor: trim(contact.organization) || trim(contact.name),
  };
}

function pickDetails(body = {}) {
  const num = (v) => {
    if (v === '' || v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    priority: body.priority?.trim() || '',
    issueCategory: body.issueCategory?.trim() || '',
    maintenanceKind: body.maintenanceKind?.trim() || '',
    logisticsKind: normalizeLogisticsKind(body.logisticsKind) || body.logisticsKind?.trim() || '',
    preferredVendor: body.preferredVendor?.trim() || '',
    serviceProvider: body.serviceProvider?.trim() || '',
    expectedDate: body.expectedDate?.trim() || '',
    scheduledDate: body.scheduledDate?.trim() || '',
    preferredDate: body.preferredDate?.trim() || '',
    transportMode: body.transportMode?.trim() || '',
    trainingTopic: body.trainingTopic?.trim() || '',
    trainingName: body.trainingName?.trim() || '',
    trainingProductId: body.trainingProductId || null,
    trainingMode: body.trainingMode?.trim() || '',
    venue: body.venue?.trim() || '',
    amount: num(body.amount),
    currency: body.currency?.trim() || 'INR',
    expenseCategory: body.expenseCategory?.trim() || '',
    expenseSubCategory: body.expenseSubCategory?.trim() || '',
    payeeName: body.payeeName?.trim() || '',
    raisedFor: String(body.raisedFor || 'SELF').trim().toUpperCase() === 'OTHER' ? 'OTHER' : 'SELF',
    raisedForContactId: body.raisedForContactId || null,
    associateWithClient:
      body.associateWithClient === true ||
      String(body.associateWithClient || '').trim().toLowerCase() === 'true' ||
      String(body.associateWithClient || '').trim().toUpperCase() === 'YES',
    clientId: body.clientId || null,
    clientName: body.clientName?.trim() || '',
    clientCode: body.clientCode?.trim() || '',
    clientMasterId: body.clientMasterId || null,
    divisionTherapy: body.divisionTherapy?.trim() || '',
    expenseDate: body.expenseDate?.trim() || '',
    hiringType: body.hiringType?.trim() || '',
    hcwType: body.hcwType?.trim() || '',
    campType: body.campType?.trim() || '',
    hiringMethod: body.hiringMethod?.trim() || '',
    engagementDateTime: body.engagementDateTime?.trim() || '',
    hiringAddress: body.hiringAddress?.trim() || '',
    hiringState: body.hiringState?.trim() || '',
    hiringCity: body.hiringCity?.trim() || '',
    hiringName: body.hiringName?.trim() || '',
    hiringPinCode: body.hiringPinCode?.trim() || '',
    campRecordId: body.campRecordId || null,
    campOpsCampId: body.campOpsCampId?.trim() || body.campId?.trim() || '',
    budgetMin: num(body.budgetMin),
    budgetMax: num(body.budgetMax),
    otherCategory: body.otherCategory?.trim() || '',
    otherSubcategory: body.otherSubcategory?.trim() || '',
    masterModule: body.masterModule?.trim() || '',
    masterEntity: body.masterEntity?.trim() || '',
    masterPayload:
      body.masterPayload && typeof body.masterPayload === 'object' && !Array.isArray(body.masterPayload)
        ? body.masterPayload
        : null,
  };
}

function validateTypeDetails(requestType, details) {
  if (requestType === 'REPAIR' && !details.issueCategory) {
    throw new AppError('Issue category is required for Repair', 400, 'VALIDATION_ERROR');
  }
  if (requestType === 'REPAIR') {
    details.expectedDate = readRepairReturnDate(details.expectedDate);
  }
  if (requestType === 'MAINTENANCE' && !details.maintenanceKind) {
    throw new AppError('Maintenance kind is required', 400, 'VALIDATION_ERROR');
  }
  if (requestType === 'LOGISTICS') {
    const logisticsKind = normalizeLogisticsKind(details.logisticsKind);
    details.logisticsKind = logisticsKind;
    if (!LOGISTICS_KINDS.includes(logisticsKind)) {
      throw new AppError(
        `Issue kind must be one of: ${LOGISTICS_KINDS.join(', ')}`,
        400,
        'VALIDATION_ERROR'
      );
    }
    details.transportMode = normalizeLogisticsMode(details.transportMode);
    if (!LOGISTICS_MODES.includes(details.transportMode)) {
      throw new AppError(
        `Delivery mode must be one of: ${LOGISTICS_MODES.join(', ')}`,
        400,
        'VALIDATION_ERROR'
      );
    }
    details.priority = normalizeLogisticsPriority(details.priority);
    if (!LOGISTICS_PRIORITIES.includes(details.priority)) {
      throw new AppError(
        `Priority must be one of: ${LOGISTICS_PRIORITIES.join(', ')}`,
        400,
        'VALIDATION_ERROR'
      );
    }
    if (!details.clientId && !details.clientName) {
      throw new AppError(
        'Client name is required for Goods Issuance Request',
        400,
        'VALIDATION_ERROR'
      );
    }
    if (!details.divisionTherapy) {
      throw new AppError(
        'Division / Therapy is required for Goods Issuance Request',
        400,
        'VALIDATION_ERROR'
      );
    }
    if (!details.hiringMethod) {
      throw new AppError('Method is required for Goods Issuance Request', 400, 'VALIDATION_ERROR');
    }
  }
  if (requestType === 'TRAINING') {
    if (!details.trainingTopic) {
      throw new AppError('Training type is required', 400, 'VALIDATION_ERROR');
    }
    const asks = trainingAsks(details.trainingTopic);
    if (asks === 'name' && !details.trainingName) {
      throw new AppError('Training details are required', 400, 'VALIDATION_ERROR');
    }
    if (asks === 'device' && !details.trainingProductId && !details.trainingName) {
      throw new AppError(
        'Select an asset / device name from Product Master',
        400,
        'VALIDATION_ERROR'
      );
    }
  }
  if (requestType === 'REIMBURSEMENT') {
    if (details.amount == null || details.amount <= 0) {
      throw new AppError(
        'Expense amount (INR) is required for Finance One Request',
        400,
        'VALIDATION_ERROR'
      );
    }
    if (!details.expenseCategory) {
      throw new AppError('Expense category is required', 400, 'VALIDATION_ERROR');
    }
    if (!details.expenseSubCategory) {
      throw new AppError('Expense sub-category is required', 400, 'VALIDATION_ERROR');
    }
    if (!details.expenseDate) {
      throw new AppError('Expense date is required', 400, 'VALIDATION_ERROR');
    }
    if (details.raisedFor === 'OTHER' && !details.raisedForContactId) {
      throw new AppError(
        'Select who this expense is raised for from Contact Directory',
        400,
        'VALIDATION_ERROR'
      );
    }
    if (details.associateWithClient && !details.clientMasterId) {
      throw new AppError(
        'Select Code and Division / Therapy from Client Master',
        400,
        'VALIDATION_ERROR'
      );
    }
  }
  if (requestType === 'HIRING') {
    if (!HIRING_TYPES.includes(details.hiringType)) {
      throw new AppError('Select a valid Hiring type', 400, 'VALIDATION_ERROR');
    }
    if (!HIRING_HCW_TYPES.includes(details.hcwType)) {
      throw new AppError('Select a valid HCW type', 400, 'VALIDATION_ERROR');
    }
    if (!HIRING_CAMP_TYPES.includes(details.campType)) {
      throw new AppError('Select a valid Camp type', 400, 'VALIDATION_ERROR');
    }
    if (!HIRING_METHODS.includes(details.hiringMethod)) {
      throw new AppError('Select a valid Hiring method', 400, 'VALIDATION_ERROR');
    }
    if (!details.hiringState || !details.hiringCity) {
      throw new AppError('State and city are required', 400, 'VALIDATION_ERROR');
    }
    if (
      details.budgetMin == null ||
      details.budgetMax == null ||
      details.budgetMin < 0 ||
      details.budgetMax < details.budgetMin
    ) {
      throw new AppError(
        'Enter a valid budget range where maximum is not less than minimum',
        400,
        'VALIDATION_ERROR'
      );
    }
  }
  if (requestType === 'OTHER') {
    const allowedOptions = OTHER_REQUEST_OPTIONS[details.otherCategory];
    if (!allowedOptions) {
      throw new AppError('Select a valid Other Requests category', 400, 'VALIDATION_ERROR');
    }
    if (!allowedOptions.includes(details.otherSubcategory)) {
      throw new AppError(
        'Select a valid request option for the chosen category',
        400,
        'VALIDATION_ERROR'
      );
    }
  }
  if (requestType === 'MASTER_ADD') {
    if (!MASTER_ENTITY_IDS.includes(details.masterEntity)) {
      throw new AppError('Select a valid master to add', 400, 'VALIDATION_ERROR');
    }
    // Retired from the form. Requests already waiting can still be approved.
    if (details.masterEntity === 'parties') {
      throw new AppError('Use Vendor Master to add a vendor', 400, 'VALIDATION_ERROR');
    }
    const expectedModule = moduleForEntity(details.masterEntity);
    if (details.masterModule && details.masterModule !== expectedModule) {
      throw new AppError('Master module does not match the selected master', 400, 'VALIDATION_ERROR');
    }
    details.masterModule = expectedModule;
    const payloadErr = validateMasterAddPayload(details.masterEntity, details.masterPayload || {});
    if (payloadErr) throw new AppError(payloadErr, 400, 'VALIDATION_ERROR');
    if (details.masterEntity === 'templates') {
      // DOCX uploaded after create via /attachment
    }
  }
}

async function activeUsersWithPermissions() {
  const roles = await Role.find({ isDeleted: false });
  const roleById = new Map(roles.map((r) => [String(r._id), r]));
  const users = await User.find({ isDeleted: false, isActive: true });
  return users.map((user) => ({
    user,
    permissions: collectUserPermissions({
      roleIds: (user.roleIds || []).map((id) => roleById.get(String(id?._id || id))).filter(Boolean),
      grantedPermissions: user.grantedPermissions,
    }),
  }));
}

/**
 * Tell the people who can act on a new request: the direct manager, whatever their designation, or the
 * admins when there is none. Hiring is assigned and master records are added by the people who handle
 * them, so those go to the manager, the admins and, for Hiring, the recruiters.
 */
async function notifyApprovers({ request, actorId, reason }) {
  const isHiring = request.requestType === 'HIRING';
  const subject = request.assetName || request.trainingTopic || request.payeeName || 'Request';
  const message = {
    type: 'ASSET_REQUEST_APPROVAL',
    title: `${typeLabel(request.requestType)} ${request.requestNumber} needs ${isHiring ? 'assignment' : 'approval'}`,
    body: reason || `${subject} · ${request.custodianName || '-'}`,
    entityType: 'AssetRequest',
    entityId: request._id,
    includeWatchers: true,
    module: 'assets',
  };

  if (!['HIRING', 'MASTER_ADD'].includes(request.requestType)) {
    await notifyRmInvolvement({
      ...message,
      level: 'approve',
      subjectUserId: request.requestorId || actorId,
      actor: actorId,
    });
    return;
  }

  const people = await activeUsersWithPermissions();
  const requestor = people.find(({ user }) => String(user._id) === String(request.requestorId))?.user;
  const managerId = String(requestor?.reportingManagerId?._id || requestor?.reportingManagerId || '');
  const recipients = people
    .filter(({ user, permissions }) =>
      String(user._id) !== String(actorId) &&
      (String(user._id) === managerId ||
        isRequestAdmin(user, permissions) ||
        (isHiring && canProcessRequestType(user, permissions, 'HIRING'))))
    .map(({ user }) => user._id);
  await notifyEvent({ ...message, recipients, meta: { kind: 'approval' } });
}

/** Approved: tell the team that does the work, or the admins where nobody holds that team's access. */
async function notifyProcessors(request, actor) {
  const people = (await activeUsersWithPermissions())
    .filter(({ user, permissions }) => canProcessRequestType(user, permissions, request.requestType));
  const team = people.filter(({ user, permissions }) => !isRequestAdmin(user, permissions));
  const recipients = (team.length ? team : people)
    .map(({ user }) => user._id)
    .filter((id) => String(id) !== String(actor._id));
  if (!recipients.length) return;
  await notifyEvent({
    type: 'ASSET_REQUEST_APPROVAL',
    title: `${typeLabel(request.requestType)} ${request.requestNumber} is ready to process`,
    body: request.reason || request.assetName || 'Approved',
    entityType: 'AssetRequest',
    entityId: request._id,
    recipients,
    includeWatchers: false,
    module: 'assets',
    meta: { kind: 'approval' },
  });
}

/** Tell the requester what someone else did to their request. */
async function notifyRequestor(row, actor, { title, body }) {
  if (!row.requestorId || isRequestOwner(actor, row)) return;
  await notifyUser(row.requestorId?._id || row.requestorId, {
    type: 'ASSET_REQUEST_APPROVAL',
    title,
    body,
    entityType: 'AssetRequest',
    entityId: row._id,
    includeWatchers: true,
    includeReportingManagers: 'chain',
    module: 'assets',
    meta: { kind: 'update' },
  });
}

/** A Super Admin decides like an Admin, whichever permissions their roles hold. */
function decisionPermissions(req) {
  return isRequestAdmin(req.user, req.permissions) ? new Set([PERMISSIONS.ALL]) : req.permissions;
}

/** How a training type fills Training Details: a device, or a name. Names used before the current list still work. */
function trainingAsks(topic) {
  const key = String(topic || '').trim().toLowerCase();
  if (['non device', 'client product', 'fte onboarding', 'non device refresher', 'refresher non device'].includes(key)) return 'name';
  return 'device';
}

/** Master One requests being added right now, so two clicks cannot create the record twice. */
const addingMasters = new Set();

function isLogistics(type) {
  return type === 'LOGISTICS' || type === 'MOVEMENT';
}

/**
 * Build Hiring engagementDateTime from camp schedule as IST wall clock.
 * Prevents date-only / UTC ISO values that display as 5:30 AM/PM in IST.
 */
function formatHiringEngagementFromCamp(campDate, startTime) {
  const dateIso = String(campDate || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) return '';
  const time = normalizeTimeOfDay(startTime) || '09:00';
  return `${dateIso}T${time}:00+05:30`;
}

function engagementNeedsCampSchedule(value) {
  const text = String(value || '').trim();
  if (!text) return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return true;
  if (/T00:00:00(\.\d+)?Z$/i.test(text)) return true;
  if (/T12:00:00(\.\d+)?Z$/i.test(text)) return true;
  return !/\+05:30$/.test(text) && !/T\d{2}:\d{2}/.test(text);
}

async function resolveHiringEngagementDateTime(details = {}) {
  const campRecordId = String(details.campRecordId || '').trim();
  const current = String(details.engagementDateTime || '').trim();
  if (!campRecordId || !engagementNeedsCampSchedule(current)) {
    return current;
  }
  const camp = await CampOpsCamp.findOne({ _id: campRecordId, isDeleted: false })
    .select('campDate startTime')
    .lean();
  if (!camp) return current;
  return formatHiringEngagementFromCamp(camp.campDate, camp.startTime) || current;
}

/** Mark Camp One assignment status when a Hiring Request is submitted from a camp. */
async function markCampHiringRequested(request) {
  const campRecordId = String(request?.campRecordId || '').trim();
  if (!campRecordId) return null;
  const camp = await CampOpsCamp.findOne({ _id: campRecordId, isDeleted: false });
  if (!camp) return null;

  camp.hiringRequestedAt = new Date().toISOString();
  camp.hiringRequestId = request._id;
  camp.hiringRequestNumber = request.requestNumber || '';

  // Only flip Assignment status for approved camps that are not already Assigned.
  if (camp.status === 'approved' && camp.assignmentStatus !== 'Assigned') {
    camp.assignmentStatus = 'Hiring Requested';
    if (!camp.lifecycleStage || camp.lifecycleStage === 'request') {
      camp.lifecycleStage = 'assignment';
    }
  }
  await camp.save();
  return camp;
}

/** Its hiring request is closed, so the camp no longer waits for it. */
async function clearCampHiring(request) {
  if (request.requestType !== 'HIRING' || !request.campRecordId) return;
  await CampOpsCamp.updateOne(
    {
      _id: request.campRecordId,
      hiringRequestId: request._id,
      assignmentStatus: 'Hiring Requested',
    },
    { $set: { assignmentStatus: 'Unassigned' } }
  );
}

async function revokePendingUploadInvites(requestId) {
  await AssetRequestUploadInvite.updateMany(
    { requestId, status: 'PENDING' },
    { $set: { status: 'REVOKED' } }
  );
}

function repairedEntry(actor, at) {
  const entry = buildHiringUpdateEntry({
    kind: 'STATUS',
    message: 'Marked repaired',
    actor,
    progress: 'FULFILLED',
  });
  entry.at = at;
  return entry;
}

async function saveRepairPatch({ asset, patch, row, actor, reason }) {
  const saved = await Asset.findOneAndUpdate({ _id: asset._id }, { $set: patch });
  const statusChanged =
    patch.agreementStatus && patch.agreementStatus !== asset.agreementStatus;
  if (statusChanged && asset.deviceMasterId) {
    await DeviceMaster.updateOne(
      { _id: asset.deviceMasterId, isDeleted: false },
      { $set: { agreementStatus: patch.agreementStatus } }
    );
  }
  await AssetEvent.create({
    assetId: asset._id,
    at: new Date().toISOString(),
    eventType: 'FIELD_UPDATE',
    fromStatus: statusChanged ? asset.agreementStatus || undefined : undefined,
    toStatus: statusChanged ? patch.agreementStatus : undefined,
    relatedEntityType: 'AssetRequest',
    relatedEntityId: row._id,
    reason,
    actorId: actor._id,
    actorName: actor.fullName || actor.email || undefined,
    actorEmail: actor.email || undefined,
    actorType: 'USER',
  });
  return saved;
}

/** The asset is out for repair from the moment the request is raised, not once it is approved. */
async function startRequestRepair(row, actor) {
  if (row.requestType !== 'REPAIR' || !row.assetId) return;
  const asset = await Asset.findOne({ _id: row.assetId, isDeleted: false });
  if (!asset || String(asset.repairRequestId || '') === String(row._id)) return;
  await saveRepairPatch({
    asset,
    patch: repairStartPatch(asset, { returnDate: row.expectedDate, request: row }),
    row,
    actor,
    reason: `Repair raised in ${row.requestNumber}${
      row.expectedDate ? `; expected return date: ${formatDate(row.expectedDate)}` : ''
    }`,
  });
}

/** Repaired, or the request was refused, cancelled or deleted. */
async function endRequestRepair(row, actor, { repaired = false } = {}) {
  if (row.requestType !== 'REPAIR' || !row.assetId) return;
  const asset = await Asset.findOne({ _id: row.assetId, isDeleted: false });
  if (!asset || String(asset.repairRequestId || '') !== String(row._id)) return;
  // Asset One had already put it in repair, so refusing this request does not bring it back
  const stillInRepair =
    !repaired && asset.repairStartedBy === 'asset' && isUnderRepairsStatus(asset.agreementStatus);
  await saveRepairPatch({
    asset,
    patch: stillInRepair ? { repairRequestId: null } : await repairEndPatch(asset),
    row,
    actor,
    reason: repaired
      ? `Repair completed in ${row.requestNumber}`
      : `Repair request ${row.requestNumber} closed without repair`,
  });
}

async function releaseRequestAssetLock(row, { restoreServiceStatus = false } = {}) {
  if (!row.assetId) return null;
  const asset = await Asset.findOne({ _id: row.assetId, isDeleted: false });
  if (!asset) return null;
  if (row.requestType === 'REPAIR' && String(asset.openRepairId) === String(row._id)) {
    return Asset.findOneAndUpdate(
      { _id: asset._id, openRepairId: row._id },
      {
        $set: {
          openRepairId: null,
          ...(restoreServiceStatus ? { status: row.fromStatus || 'Purchased' } : {}),
        },
      }
    );
  }
  if (
    row.requestType === 'MAINTENANCE' &&
    String(asset.openMaintenanceId) === String(row._id)
  ) {
    return Asset.findOneAndUpdate(
      { _id: asset._id, openMaintenanceId: row._id },
      {
        $set: {
          openMaintenanceId: null,
          ...(restoreServiceStatus ? { status: row.fromStatus || 'Purchased' } : {}),
        },
      }
    );
  }
  if (isLogistics(row.requestType) && String(asset.openMovementId) === String(row._id)) {
    return Asset.findOneAndUpdate(
      { _id: asset._id, openMovementId: row._id },
      { $set: { openMovementId: null } }
    );
  }
  return asset;
}

router.get(
  '/',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query, { maxLimit: 500 });
    const filter = { isDeleted: false };
    applyArchiveListFilter(filter, req.query);
    const teamIds = await resolveTeamIds(req.user._id);
    await applyActorListScope(filter, req.user, req.permissions, { reportIds: teamIds });
    await applyRequestListQueryFilters(filter, req.query);
    const [data, total] = await Promise.all([
      AssetRequest.find(filter)
        .populate('requestorId', 'fullName email designation reportingManagerId')
        .populate('approverId', 'fullName email')
        .populate('assetId', 'assetTag deviceNameSnapshot serialNumber status custody')
        .populate('contactId', 'name contact city state')
        .populate('preferredVendorContactId', 'name organization resourceType')
        .populate('fromContactId', 'name contact city state')
        .populate('toContactId', 'name contact city state')
        .sort(sort || '-createdAt')
        .skip(skip)
        .limit(limit),
      AssetRequest.countDocuments(filter),
    ]);
    const team = new Set(teamIds);
    const rows = data.map((row) => ({
      ...(row.toObject?.() || row),
      viewerIsManager: team.has(String(row.requestorId?._id || row.requestorId)),
    }));
    res.json(paginated(await withPackedRecalls(rows), total, page, limit));
  })
);

router.get(
  '/export',
  canRead,
  asyncHandler(async (req, res) => {
    const exportFilter = { isDeleted: false };
    applyArchiveListFilter(exportFilter, req.query);
    await applyActorListScope(exportFilter, req.user, req.permissions);
    await applyRequestListQueryFilters(exportFilter, req.query);
    const rows = await AssetRequest.find(exportFilter)
      .populate('requestorId', 'fullName email designation reportingManagerId')
      .populate('approverId', 'fullName email')
      .sort('-createdAt');
    sendExcel(
      res,
      'Request_One.xlsx',
      [
        'Request Number',
        'Type',
        'Status',
        'Asset Name',
        'Asset Custody',
        'Custodian Name',
        'Custodian Contact',
        'Custodian City',
        'Custodian State',
        'Category / Kind',
        'Request Option',
        'Products',
        'Expense Amount (INR)',
        'Currency',
        'Training Type',
        'Training Name / Device',
        'Trainee Name',
        'Hiring Type',
        'HCW Type',
        'Camp Type',
        'Hiring Method',
        'Engagement Date & Time',
        'Hiring Name',
        'Hiring Address',
        'Hiring State',
        'Hiring City',
        'Hiring Pin Code',
        'Budget Minimum (INR)',
        'Budget Maximum (INR)',
        'Hiree Name',
        'Hiree Contact',
        'Payable Amount (INR)',
        'Preferred Vendor',
        'Raised For',
        'Client',
        'Remarks',
        'Requestor',
        'Approver',
        'Created At',
      ],
      rows.map((r) => [
        r.requestNumber || r._id,
        typeLabel(r.requestType),
        r.status,
        r.assetName || '',
        r.assetCustody || '',
        r.custodianName || '',
        r.custodianContact || '',
        r.custodianCity || '',
        r.custodianState || '',
        r.issueCategory ||
          r.maintenanceKind ||
          r.logisticsKind ||
          (r.requestType === 'REIMBURSEMENT'
            ? [r.expenseCategory, r.expenseSubCategory].filter(Boolean).join(' · ')
            : r.expenseCategory) ||
          r.otherCategory ||
          '',
        r.otherSubcategory || '',
        productSummary(r.logisticsProducts),
        r.amount ?? '',
        r.currency || '',
        r.trainingTopic || '',
        r.trainingName || r.assetName || '',
        r.traineeName || '',
        r.hiringType || '',
        r.hcwType || '',
        r.campType || '',
        r.hiringMethod || '',
        r.engagementDateTime || '',
        r.hiringName || '',
        r.hiringAddress || '',
        r.hiringState || '',
        r.hiringCity || '',
        r.hiringPinCode || '',
        r.budgetMin ?? '',
        r.budgetMax ?? '',
        r.hireeName || '',
        r.hireeContact || '',
        r.payableAmount ?? '',
        r.preferredVendor || '',
        r.requestType === 'REIMBURSEMENT'
          ? r.raisedFor === 'OTHER' || (r.payeeName && r.payeeName !== 'Self')
            ? r.payeeName || 'Other'
            : 'Self'
          : r.payeeName || '',
        r.requestType === 'REIMBURSEMENT' && r.associateWithClient
          ? [r.clientCode, r.divisionTherapy || r.clientName].filter(Boolean).join(' · ')
          : r.requestType === 'TRAINING'
            ? [r.clientName || r.clientCode, r.divisionTherapy].filter(Boolean).join(' · ')
            : '',
        r.reason || '',
        r.requestorId?.fullName || r.requestorId?.email || '',
        r.approverId?.fullName || r.approverId?.email || '',
        r.createdAt,
      ]),
      { sheetName: 'Request One' }
    );
  })
);

router.get(
  '/:id/product-image',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    if (!(await canViewRequestAsync(req.user, req.permissions, row))) {
      throw new AppError('Forbidden', 403, 'FORBIDDEN');
    }
    const filePath = await existingImageFilePath(row.productImage);
    if (!filePath) {
      throw new AppError('Product image not found', 404);
    }
    res.type(row.productImage.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="product-image${path.extname(filePath)}"`);
    await pipeUploadToResponse(res, filePath);
  })
);

router.post(
  '/:id/product-image',
  asyncHandler(async (req, _res, next) => {
    const row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    assertProductImageAccess(req, row);
    req.assetRequest = row;
    next();
  }),
  productPhotoUpload,
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw new AppError('productPhoto is required', 400, 'VALIDATION_ERROR');
    }
    const image = imageMetadata(req.file, 'MANUAL', req.user._id);
    const previousImage = req.assetRequest.productImage;
    const updated = await AssetRequest.findOneAndUpdate(
      {
        _id: req.assetRequest._id,
        isDeleted: false,
        requestType: { $in: ['REPAIR', 'MAINTENANCE'] },
        status: { $in: ['REQUESTED', 'APPROVED'] },
      },
      { $set: { productImage: image } }
    );
    if (!updated) {
      removeImageFile(image);
      throw new AppError('Request is no longer active', 409, 'INVALID_STATUS');
    }
    if (previousImage?.filename && previousImage.filename !== image.filename) {
      removeImageFile(previousImage);
    }
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.PRODUCT_IMAGE.UPLOAD',
      entityType: 'AssetRequest',
      entityId: req.assetRequest._id,
      after: image,
      requestId: req.requestId,
    });
    res.json({ data: { productImage: image } });
  })
);

router.get(
  '/:id/bill',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    if (!(await canViewRequestAsync(req.user, req.permissions, row))) {
      throw new AppError('Forbidden', 403, 'FORBIDDEN');
    }
    if (row.requestType !== 'REIMBURSEMENT') {
      throw new AppError('Bill is not available for this request type', 400);
    }
    const filePath = await existingAttachmentFilePath(row.billAttachment);
    if (!filePath) throw new AppError('Bill not found', 404);
    res.type(row.billAttachment.mimeType || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="bill${path.extname(filePath)}"`
    );
    await pipeUploadToResponse(res, filePath);
  })
);

router.post(
  '/:id/bill',
  asyncHandler(async (req, _res, next) => {
    const row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    assertBillAccess(req, row);
    req.assetRequest = row;
    next();
  }),
  reimbursementBillUpload,
  asyncHandler(async (req, res) => {
    if (!req.file) throw new AppError('Bill is required', 400, 'VALIDATION_ERROR');
    const attachment = imageMetadata(req.file, 'REIMBURSEMENT_BILL', req.user._id);
    const updated = await AssetRequest.findOneAndUpdate(
      {
        _id: req.assetRequest._id,
        isDeleted: false,
        requestType: 'REIMBURSEMENT',
        status: { $in: ['REQUESTED', 'APPROVED'] },
      },
      { $set: { billAttachment: attachment } }
    );
    if (!updated) {
      removeAttachmentFile(attachment);
      throw new AppError('Request is no longer active', 409, 'INVALID_STATUS');
    }
    if (req.assetRequest.billAttachment) {
      removeAttachmentFile(req.assetRequest.billAttachment);
    }
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.REIMBURSEMENT_BILL.UPLOAD',
      entityType: 'AssetRequest',
      entityId: req.assetRequest._id,
      after: attachment,
      requestId: req.requestId,
    });
    res.json({ data: { billAttachment: attachment } });
  })
);

router.get(
  '/:id/attachment',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    if (!(await canViewRequestAsync(req.user, req.permissions, row))) {
      throw new AppError('Forbidden', 403, 'FORBIDDEN');
    }
    if (row.requestType !== 'OTHER' && row.requestType !== 'MASTER_ADD') {
      throw new AppError('Attachment is not available for this request type', 400);
    }
    const filePath = await existingAttachmentFilePath(row.requestAttachment);
    if (!filePath) throw new AppError('Attachment not found', 404);
    res.type(row.requestAttachment.mimeType || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="request-attachment${path.extname(filePath)}"`
    );
    await pipeUploadToResponse(res, filePath);
  })
);

router.post(
  '/:id/attachment',
  asyncHandler(async (req, _res, next) => {
    const row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    assertOtherAttachmentAccess(req, row);
    req.assetRequest = row;
    next();
  }),
  requestAttachmentUpload,
  asyncHandler(async (req, res) => {
    if (!req.file) throw new AppError('Attachment is required', 400, 'VALIDATION_ERROR');
    const attachment = imageMetadata(req.file, 'OTHER_REQUEST_ATTACHMENT', req.user._id);
    if (req.assetRequest.masterEntity === 'templates' && attachment.mimeType !== DOCX_MIME) {
      removeAttachmentFile(attachment);
      throw new AppError('A document template must be a Word (.docx) file', 400, 'VALIDATION_ERROR');
    }
    const updated = await AssetRequest.findOneAndUpdate(
      {
        _id: req.assetRequest._id,
        isDeleted: false,
        requestType: req.assetRequest.requestType,
        status: { $in: ['REQUESTED', 'APPROVED'] },
      },
      { $set: { requestAttachment: attachment } }
    );
    if (!updated) {
      removeAttachmentFile(attachment);
      throw new AppError('Request is no longer active', 409, 'INVALID_STATUS');
    }
    if (req.assetRequest.requestAttachment) {
      removeAttachmentFile(req.assetRequest.requestAttachment);
    }
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.OTHER_ATTACHMENT.UPLOAD',
      entityType: 'AssetRequest',
      entityId: req.assetRequest._id,
      after: attachment,
      requestId: req.requestId,
    });
    res.json({ data: { requestAttachment: attachment } });
  })
);

router.get(
  '/:id/jd',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    if (!(await canViewRequestAsync(req.user, req.permissions, row))) {
      throw new AppError('Forbidden', 403, 'FORBIDDEN');
    }
    if (row.requestType !== 'HIRING') {
      throw new AppError('Job description is not available for this request type', 400);
    }
    const filePath = await existingAttachmentFilePath(row.jdAttachment);
    if (!filePath) throw new AppError('Job description not found', 404);
    res.type(row.jdAttachment.mimeType || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="jd${path.extname(filePath)}"`
    );
    await pipeUploadToResponse(res, filePath);
  })
);

router.post(
  '/:id/jd',
  asyncHandler(async (req, _res, next) => {
    const row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    assertJdAccess(req, row);
    req.assetRequest = row;
    next();
  }),
  requestAttachmentUpload,
  asyncHandler(async (req, res) => {
    if (!req.file) throw new AppError('Job description file is required', 400, 'VALIDATION_ERROR');
    const attachment = imageMetadata(req.file, 'HIRING_JD', req.user._id);
    const updated = await AssetRequest.findOneAndUpdate(
      {
        _id: req.assetRequest._id,
        isDeleted: false,
        requestType: 'HIRING',
        status: { $in: ['REQUESTED', 'APPROVED'] },
      },
      { $set: { jdAttachment: attachment } }
    );
    if (!updated) {
      removeAttachmentFile(attachment);
      throw new AppError('Request is no longer active', 409, 'INVALID_STATUS');
    }
    if (req.assetRequest.jdAttachment) {
      removeAttachmentFile(req.assetRequest.jdAttachment);
    }
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.HIRING_JD.UPLOAD',
      entityType: 'AssetRequest',
      entityId: req.assetRequest._id,
      after: attachment,
      requestId: req.requestId,
    });
    res.json({ data: { jdAttachment: attachment } });
  })
);

router.post(
  '/:id/product-image-link',
  asyncHandler(async (req, res) => {
    const row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    assertProductImageAccess(req, row);
    const activeRow = await AssetRequest.findOne({
      _id: row._id,
      isDeleted: false,
      requestType: { $in: ['REPAIR', 'MAINTENANCE'] },
      status: { $in: ['REQUESTED', 'APPROVED'] },
    });
    if (!activeRow) throw new AppError('Request is no longer active', 409, 'INVALID_STATUS');

    const contact = req.body.contactId
      ? await resolveContact(req.body.contactId, 'Custodian')
      : activeRow.contactId
        ? await findPerson(activeRow.contactId)
        : null;
    const pending = await AssetRequestUploadInvite.find({
      requestId: row._id,
      status: 'PENDING',
    });
    await AssetRequestUploadInvite.updateMany(
      { requestId: row._id, status: 'PENDING' },
      { $set: { status: 'REVOKED' } }
    );

    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const invite = await AssetRequestUploadInvite.create({
      requestId: row._id,
      tokenHash: createHash('sha256').update(token).digest('hex'),
      status: 'PENDING',
      contactId: contact?._id || null,
      custodianName: contact?.name || activeRow.custodianName || '',
      custodianContact:
        contact?.contact || contact?.mobile || activeRow.custodianContact || '',
      custodianCity: contact?.city || activeRow.custodianCity || '',
      custodianState: contact?.state || activeRow.custodianState || '',
      expiresAt,
      createdById: req.user._id,
    });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.PRODUCT_IMAGE_INVITE.CREATE',
      entityType: 'AssetRequestUploadInvite',
      entityId: invite._id,
      after: {
        requestId: row._id,
        expiresAt,
        revokedInviteIds: pending.map((item) => item._id),
      },
      requestId: req.requestId,
    });

    res.status(201).json({
      data: {
        token,
        expiresAt,
        uploadUrl: `/api/v1/request-upload/${token}`,
      },
    });
  })
);

router.get(
  '/:id',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false })
      .populate('requestorId', 'fullName email designation reportingManagerId')
      .populate('approverId', 'fullName email')
      .populate(
        'assetId',
        'assetTag deviceNameSnapshot name serialNumber status custody location contactId custodianName custodianContact custodianCity custodianState openMovementId openRepairId openMaintenanceId'
      )
      .populate('contactId', 'name contact city state')
      .populate('preferredVendorContactId', 'name organization resourceType')
      .populate('fromContactId', 'name contact city state')
      .populate('toContactId', 'name contact city state');
    if (!row) throw new AppError('Request not found', 404);
    if (!(await canViewRequestAsync(req.user, req.permissions, row))) {
      throw new AppError('Forbidden', 403, 'FORBIDDEN');
    }
    const [data] = await withPackedRecalls([row.toObject?.() || row]);
    res.json({ data });
  })
);

router.post(
  '/',
  canRequest,
  asyncHandler(async (req, res) => {
    const rawType = String(req.body.requestType || '').toUpperCase();
    if (!ALL_REQUEST_TYPES.includes(rawType) && !ALL_REQUEST_TYPES.includes(normalizeRequestType(rawType))) {
      throw new AppError(
        'requestType must be Repair & Service Request, Goods Issuance Request, Training Request, Finance One Request, Hiring Request, Other Requests, or Master One Request',
        400,
        'VALIDATION_ERROR'
      );
    }
    const requestType = normalizeRequestType(rawType);
    const reason = String(req.body.reason || req.body.description || '').trim();

    const details = pickDetails(req.body);
    assertCreatePermission(req, requestType, details);
    validateTypeDetails(requestType, details);
    if (requestType === 'HIRING') {
      details.engagementDateTime = await resolveHiringEngagementDateTime(details);
    }
    if (requestType === 'REIMBURSEMENT') {
      const expenseCategory = await LogisticsExpenseCategory.findOne({
        name: details.expenseCategory,
        isDeleted: false,
        isActive: true,
      });
      if (!expenseCategory) {
        throw new AppError(
          'Select a valid expense category from Expense Master',
          400,
          'VALIDATION_ERROR'
        );
      }
      const expenseSubCategory = await LogisticsExpenseSubCategory.findOne({
        categoryId: expenseCategory._id,
        name: details.expenseSubCategory,
        isDeleted: false,
        isActive: true,
      });
      if (!expenseSubCategory) {
        throw new AppError(
          'Select a valid expense sub-category from Expense Master',
          400,
          'VALIDATION_ERROR'
        );
      }
      details.expenseCategory = expenseCategory.name;
      details.expenseSubCategory = expenseSubCategory.name;
      details.currency = 'INR';
      if (details.raisedFor === 'OTHER') {
        const raisedForContact = await resolveContact(
          details.raisedForContactId || req.body.raisedForContactId,
          'Raised for'
        );
        if (!raisedForContact) {
          throw new AppError(
            'Select who this expense is raised for from Contact Directory',
            400,
            'VALIDATION_ERROR'
          );
        }
        details.raisedFor = 'OTHER';
        details.raisedForContactId = raisedForContact._id;
        details.payeeName = raisedForContact.name || details.payeeName || '';
      } else {
        details.raisedFor = 'SELF';
        details.raisedForContactId = null;
        details.payeeName = 'Self';
      }
      if (details.associateWithClient) {
        const master = await CampOpsClientMaster.findOne({
          _id: details.clientMasterId || req.body.clientMasterId,
          isDeleted: false,
        });
        if (!master) {
          throw new AppError(
            'Select a valid Code and Division / Therapy from Client Master',
            400,
            'VALIDATION_ERROR'
          );
        }
        const client = master.clientId
          ? await CampOpsClient.findOne({ _id: master.clientId, isDeleted: false })
          : null;
        details.associateWithClient = true;
        details.clientMasterId = master._id;
        details.clientId = client?._id || master.clientId || null;
        details.clientName = client?.name || master.clientName || '';
        details.clientCode = client?.code || details.clientCode || '';
        details.divisionTherapy =
          master.programName || master.drugTherapyName || details.divisionTherapy || '';
      } else {
        details.associateWithClient = false;
        details.clientMasterId = null;
        details.clientId = null;
        details.clientName = '';
        details.clientCode = '';
        details.divisionTherapy = '';
      }
    }

    const logisticsProducts =
      requestType === 'LOGISTICS'
        ? await normalizeLogisticsProducts(req.body.logisticsProducts)
        : [];
    const needsAsset =
      ASSET_REQUIRED_TYPES.includes(requestType) ||
      (requestType === 'LOGISTICS' &&
        logisticsProductsNeedAsset(logisticsProducts));
    const assetId = req.body.assetId || null;

    if (needsAsset && !assetId) {
      throw new AppError(
        requestType === 'LOGISTICS'
          ? 'A linked asset is required for Medical Device and Non-Medical Device products'
          : 'Asset is required for this request type',
        400,
        'VALIDATION_ERROR'
      );
    }

    let linked = emptyLinkedSnapshot();
    let asset = null;
    if (assetId) {
      linked = await buildLinkedSnapshot(assetId);
      asset = await Asset.findOne({ _id: assetId, isDeleted: false });
    }

    if (isLogistics(requestType) && asset) {
      if (asset.openMovementId) {
        throw new AppError('Asset already has an open logistics / movement request', 400, 'ASSET_LOCKED');
      }
      if (['Repair', 'Maintenance', 'Disposed'].includes(asset.status)) {
        throw new AppError('Asset is not eligible for logistics transfer', 400, 'INVALID_STATUS');
      }
    }
    if (
      requestType === 'REPAIR' &&
      (asset?.repairRequestId ||
        asset?.openRepairId ||
        asset?.openMaintenanceId ||
        asset?.openMovementId)
    ) {
      throw new AppError('Asset already has an open request', 400, 'ASSET_LOCKED');
    }
    if (
      requestType === 'MAINTENANCE' &&
      (asset?.openRepairId || asset?.openMaintenanceId || asset?.openMovementId)
    ) {
      throw new AppError('Asset already has an open request', 400, 'ASSET_LOCKED');
    }

    const vendor = await preferredVendorSnapshot(req.body);
    if (requestType === 'TRAINING') {
      const isDevice = trainingAsks(details.trainingTopic) === 'device';
      if (isDevice && details.trainingProductId) {
        const product = await LogisticsProduct.findOne({
          _id: details.trainingProductId,
          isDeleted: false,
        });
        if (!product) {
          throw new AppError(
            'Select a valid asset / device from Product Master',
            400,
            'VALIDATION_ERROR'
          );
        }
        details.trainingProductId = product._id;
        details.trainingName =
          details.trainingName ||
          product.name ||
          product.productName ||
          product.model ||
          product.deviceNameSnapshot ||
          '';
        req.body.assetName = details.trainingName;
      } else if (!isDevice) {
        details.trainingProductId = null;
      }
    }
    const traineeContact =
      requestType === 'TRAINING' && req.body.traineeContactId
        ? await resolveContact(req.body.traineeContactId, 'Trainee')
        : null;
    if (requestType === 'TRAINING' && details.trainingMode.toLowerCase() === 'physical') {
      if (!traineeContact) {
        throw new AppError(
          'Physical training requires a trainee from Contact Directory',
          400,
          'VALIDATION_ERROR'
        );
      }
      if (!trim(traineeContact.city)) {
        throw new AppError(
          'The selected trainee must have a city in Contact Directory',
          400,
          'VALIDATION_ERROR'
        );
      }
      details.venue = trim(traineeContact.city);
    } else if (
      requestType === 'TRAINING' &&
      details.trainingMode.toLowerCase() === 'virtual'
    ) {
      details.venue = '';
    }
    const trainee = traineeContact
      ? { traineeContactId: traineeContact._id, traineeName: traineeContact.name || '' }
      : { traineeContactId: null, traineeName: '' };
    let logisticsEndpoints = {
      fromContactId: null,
      fromState: '',
      fromCity: '',
      fromName: '',
      fromNumber: '',
      fromPinCode: '',
      fromAddress: '',
      toContactId: null,
      toState: '',
      toCity: '',
      toName: '',
      toNumber: '',
      toPinCode: '',
      toAddress: '',
    };
    if (isLogistics(requestType)) {
      const fromContact = req.body.fromContactId
        ? await resolveContact(req.body.fromContactId, 'From')
        : linked.contactId
          ? await findPerson(linked.contactId)
          : null;
      const toContact = await resolveContact(req.body.toContactId, 'To');
      const from = endpointSnapshot('from', req.body, fromContact, {
        contactId: fromContact?._id || null,
        state: linked.custodianState,
        city: linked.custodianCity,
        name: linked.custodianName,
        number: linked.custodianContact,
      });
      const to = endpointSnapshot('to', req.body, toContact);
      logisticsEndpoints = { ...from, ...to };

      const flow = logisticsFlow(details.logisticsKind);
      if (
        flow === 'INTER_TRANSFER' &&
        (!hasEndpoint(logisticsEndpoints, 'from') ||
          !hasEndpoint(logisticsEndpoints, 'to'))
      ) {
        throw new AppError(
          'Inter Transfer requires both From and To',
          400,
          'VALIDATION_ERROR'
        );
      }
      if (flow === 'FRESH_DISPATCH' && !hasEndpoint(logisticsEndpoints, 'to')) {
        throw new AppError('Fresh Dispatch requires To / Recipient', 400, 'VALIDATION_ERROR');
      }
      if (flow === 'RECALL_PICKUP') {
        if (!hasEndpoint(logisticsEndpoints, 'from') || !hasEndpoint(logisticsEndpoints, 'to')) {
          throw new AppError(
            'Recall / Pickup requires both Sender and Send to / Recipient',
            400,
            'VALIDATION_ERROR'
          );
        }
      }
    }

    if (requestType === 'LOGISTICS') {
      if (
        logisticsFlow(details.logisticsKind) !== 'FRESH_DISPATCH' &&
        logisticsEndpoints.fromContactId &&
        String(logisticsEndpoints.fromContactId) === String(logisticsEndpoints.toContactId)
      ) {
        throw new AppError('Sender and Recipient must be different people', 400, 'VALIDATION_ERROR');
      }
      if (details.clientId) {
        const client = await CampOpsClient.findOne({ _id: details.clientId, isDeleted: false });
        if (!client) throw new AppError('Select a valid client', 400, 'VALIDATION_ERROR');
        details.clientName = client.name || details.clientName;
      }
    }

    const row = await AssetRequest.create({
      requestNumber: await nextRequestNumber(requestType),
      requestType,
      status: 'REQUESTED',
      requestorId: req.user._id,
      reason,
      assetId: linked.assetId,
      assetTag: linked.assetTag,
      serialNumber: linked.serialNumber,
      assetName: req.body.assetName?.trim() || linked.assetName,
      assetCustody: req.body.assetCustody?.trim() || linked.assetCustody,
      custodianState: req.body.custodianState?.trim() || linked.custodianState,
      custodianName: req.body.custodianName?.trim() || linked.custodianName,
      custodianContact: req.body.custodianContact?.trim() || linked.custodianContact,
      custodianCity: req.body.custodianCity?.trim() || linked.custodianCity,
      contactId: req.body.contactId || linked.contactId,
      fromStatus: linked.fromStatus,
      ...details,
      ...trainee,
      logisticsProducts,
      ...vendor,
      ...logisticsEndpoints,
      hiringProgress: 'OPEN',
      hiringUpdates: [],
    });

    if (requestType === 'HIRING') {
      await markCampHiringRequested(row);
    }
    await startRequestRepair(row, req.user);

    await notifyApprovers({ request: row, actorId: req.user._id, reason });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.CREATE',
      entityType: 'AssetRequest',
      entityId: row._id,
      after: row.toObject?.() || row,
      requestId: req.requestId,
    });

    res.status(201).json({ data: row });
  })
);

router.post(
  '/:id/approve',
  asyncHandler(async (req, res) => {
    let row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    if (row.requestType === 'HIRING') {
      throw new AppError(
        'Hiring requests are assigned directly. Use Assign with Name, Number, and Amount.',
        400,
        'USE_FULFILL'
      );
    }
    if (row.status !== 'REQUESTED') {
      throw new AppError('Only REQUESTED items can be approved', 400, 'INVALID_STATUS');
    }
    await assertApprovalAuthority({
      actor: req.user,
      subjectUserId: row.requestorId,
      permissions: decisionPermissions(req),
      action: 'approve',
      includeManagersAbove: true,
    });
    if (row.requestType === 'REIMBURSEMENT' && !row.billAttachment) {
      throw new AppError(
        'A bill must be uploaded before this Finance One Request can be approved',
        409,
        'BILL_REQUIRED'
      );
    }

    const needsAsset =
      ASSET_REQUIRED_TYPES.includes(row.requestType) ||
      (isLogistics(row.requestType) &&
        logisticsProductsNeedAsset(row.logisticsProducts));
    let asset = null;
    if (row.assetId) {
      asset = await Asset.findOne({ _id: row.assetId, isDeleted: false });
      if (needsAsset && !asset) throw new AppError('Linked asset not found', 404);
    } else if (needsAsset) {
      throw new AppError('Linked asset not found', 404);
    }

    if (asset) {
      if (
        row.requestType === 'REPAIR' &&
        ((asset.openRepairId && String(asset.openRepairId) !== String(row._id)) ||
          asset.openMaintenanceId ||
          asset.openMovementId)
      ) {
        throw new AppError('Asset already has an open request', 400, 'ASSET_LOCKED');
      }
      if (
        row.requestType === 'MAINTENANCE' &&
        ((asset.openMaintenanceId &&
          String(asset.openMaintenanceId) !== String(row._id)) ||
          asset.openRepairId ||
          asset.openMovementId)
      ) {
        throw new AppError('Asset already has an open request', 400, 'ASSET_LOCKED');
      }
      if (isLogistics(row.requestType)) {
        if (asset.openRepairId || asset.openMaintenanceId) {
          throw new AppError('Asset already has an open request', 400, 'ASSET_LOCKED');
        }
        if (
          asset.openMovementId &&
          String(asset.openMovementId) !== String(row._id)
        ) {
          throw new AppError(
            'Asset already has an open logistics / movement request',
            400,
            'ASSET_LOCKED'
          );
        }
        if (['Repair', 'Maintenance', 'Disposed'].includes(asset.status)) {
          throw new AppError(
            'Asset is not eligible for logistics transfer',
            400,
            'INVALID_STATUS'
          );
        }
      }
      if (row.requestType === 'REPAIR' || row.requestType === 'MAINTENANCE') {
        row.fromStatus = asset.status || row.fromStatus || null;
      }
    }

    const approvedAt = new Date().toISOString();

    if (row.requestType === 'MASTER_ADD') {
      const permissions = decisionPermissions(req);
      assertMasterWritePermission(permissions, row.masterEntity);
      const processRemark = String(
        req.body?.processRemark || req.body?.remark || ''
      ).trim();
      if (!processRemark) {
        throw new AppError('Remark is required to add this master record', 400, 'VALIDATION_ERROR');
      }
      let fileBuffer = null;
      let fileName = '';
      if (row.masterEntity === 'templates') {
        const filePath = await existingAttachmentFilePath(row.requestAttachment);
        if (!filePath) {
          throw new AppError(
            'Upload a Word (.docx) template before approving this request',
            409,
            'ATTACHMENT_REQUIRED'
          );
        }
        fileBuffer = fs.readFileSync(filePath);
        fileName = row.requestAttachment?.originalName || path.basename(filePath);
      }
      const requestKey = String(row._id);
      if (addingMasters.has(requestKey)) {
        throw new AppError('This record is already being added', 409, 'INVALID_STATUS');
      }
      addingMasters.add(requestKey);
      res.once('close', () => addingMasters.delete(requestKey));
      if (!(await AssetRequest.findOne({ _id: row._id, isDeleted: false, status: 'REQUESTED' }))) {
        throw new AppError('Request status changed', 409, 'INVALID_STATUS');
      }
      const created = await createMasterFromPayload({
        entityId: row.masterEntity,
        payload: row.masterPayload || {},
        actor: { ...req.user, permissions },
        requestId: req.requestId,
        fileBuffer,
        fileName,
        ownerUser: row.requestorId ? { _id: row.requestorId } : req.user,
      });

      const masterLogEntry = buildHiringUpdateEntry({
        kind: 'STATUS',
        message: `Master added · ${created.code} — ${processRemark}`,
        actor: req.user,
        progress: 'FULFILLED',
      });
      const masterUpdates = [
        ...resolveOpenClarifications(hiringUpdatesOf(row), req.user._id, approvedAt),
        masterLogEntry,
      ];

      row = await AssetRequest.findOneAndUpdate(
        { _id: row._id, isDeleted: false, status: 'REQUESTED' },
        {
          $set: {
            status: 'COMPLETED',
            approverId: req.user._id,
            approvedAt,
            completedAt: approvedAt,
            createdMasterId: created.id,
            createdMasterCode: created.code,
            processAction: 'ADD',
            processRemark,
            hiringProgress: 'FULFILLED',
            hiringUpdates: masterUpdates,
          },
        }
      );
      if (!row) throw new AppError('Request status changed', 409, 'INVALID_STATUS');

      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: 'ASSET_REQUEST.APPROVE',
        entityType: 'AssetRequest',
        entityId: row._id,
        after: {
          createdMasterId: created.id,
          createdMasterCode: created.code,
          masterEntity: row.masterEntity,
          processRemark,
        },
        requestId: req.requestId,
      });

      if (row.requestorId) {
        await notifyUser(row.requestorId, {
          type: 'ASSET_REQUEST_APPROVAL',
          title: `Request ${row.requestNumber} approved`,
          body: `Master created · ${created.code}`,
          entityType: 'AssetRequest',
          entityId: row._id,
          includeWatchers: true,
          includeReportingManagers: 'chain',
          module: 'assets',
          meta: { kind: 'update' },
        });
      }

      return res.json({ data: row });
    }

    row = await AssetRequest.findOneAndUpdate(
      { _id: row._id, isDeleted: false, status: 'REQUESTED' },
      {
        $set: {
          status: 'APPROVED',
          approverId: req.user._id,
          approvedAt,
          fromStatus: row.fromStatus || null,
          hiringProgress:
            row.hiringProgress && row.hiringProgress !== 'OPEN'
              ? row.hiringProgress
              : 'IN_PROGRESS',
        },
      }
    );
    if (!row) throw new AppError('Request status changed', 409, 'INVALID_STATUS');

    if (asset) {
      if (row.requestType === 'REPAIR') {
        await Asset.findOneAndUpdate(
          { _id: asset._id },
          { $set: { status: 'Repair', openRepairId: row._id } }
        );
        // Requests raised before repairs were marked at once
        await startRequestRepair(row, req.user);
      } else if (row.requestType === 'MAINTENANCE') {
        await Asset.findOneAndUpdate(
          { _id: asset._id },
          { $set: { status: 'Maintenance', openMaintenanceId: row._id } }
        );
      } else if (isLogistics(row.requestType)) {
        await Asset.findOneAndUpdate(
          { _id: asset._id },
          { $set: { openMovementId: row._id } }
        );
      }
    }

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.APPROVE',
      entityType: 'AssetRequest',
      entityId: row._id,
      requestId: req.requestId,
    });

    if (row.requestorId) {
      await notifyUser(row.requestorId, {
        type: 'ASSET_REQUEST_APPROVAL',
        title: `Request ${row.requestNumber} approved`,
        body: [typeLabel(row.requestType), row.assetName || row.trainingTopic].filter(Boolean).join(' · '),
        entityType: 'AssetRequest',
        entityId: row._id,
        includeWatchers: true,
        includeReportingManagers: 'chain',
        module: 'assets',
        meta: { kind: 'update' },
      });
    }
    await notifyProcessors(row, req.user);

    res.json({ data: row });
  })
);

router.post(
  '/:id/reject',
  asyncHandler(async (req, res) => {
    let row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    if (row.status !== 'REQUESTED') {
      throw new AppError('Only REQUESTED items can be rejected', 400, 'INVALID_STATUS');
    }
    await assertApprovalAuthority({
      actor: req.user,
      subjectUserId: row.requestorId,
      permissions: decisionPermissions(req),
      action: 'reject',
      includeManagersAbove: true,
    });

    const rejectedAt = new Date().toISOString();
    const rejectionReason = String(req.body.reason || req.body.rejectionReason || '').trim();
    if (!rejectionReason) {
      throw new AppError(
        'Remark is required when refusing a request',
        400,
        'VALIDATION_ERROR'
      );
    }
    row = await AssetRequest.findOneAndUpdate(
      { _id: row._id, isDeleted: false, status: 'REQUESTED' },
      {
        $set: {
          status: 'REJECTED',
          approverId: req.user._id,
          rejectedAt,
          rejectionReason,
        },
      }
    );
    if (!row) throw new AppError('Request status changed', 409, 'INVALID_STATUS');
    await endRequestRepair(row, req.user);
    await clearCampHiring(row);
    await revokePendingUploadInvites(row._id);

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.REJECT',
      entityType: 'AssetRequest',
      entityId: row._id,
      requestId: req.requestId,
    });

    if (row.requestorId) {
      await notifyUser(row.requestorId, {
        type: 'ASSET_REQUEST_APPROVAL',
        title: `Request ${row.requestNumber} rejected`,
        body: row.rejectionReason,
        entityType: 'AssetRequest',
        entityId: row._id,
        includeWatchers: true,
        includeReportingManagers: 'chain',
        module: 'assets',
        priority: 'critical',
        meta: { kind: 'update' },
      });
    }

    res.json({ data: row });
  })
);

router.post(
  '/:id/cancel',
  asyncHandler(async (req, res) => {
    const current = await AssetRequest.findOne({
      _id: req.params.id,
      isDeleted: false,
    });
    if (!current) throw new AppError('Request not found', 404);
    if (!canCancelRequest(req.user, req.permissions, current)) {
      throw new AppError('Forbidden', 403, 'FORBIDDEN');
    }
    if (!['REQUESTED', 'APPROVED'].includes(current.status)) {
      throw new AppError(
        'Only REQUESTED or APPROVED items can be cancelled',
        400,
        'INVALID_STATUS'
      );
    }
    if ((current.fulfillmentPendingLineIds || []).length) {
      throw new AppError(
        'Request has a goods issue in progress',
        409,
        'FULFILLMENT_IN_PROGRESS'
      );
    }
    await assertNothingOut(current);

    const cancelledAt = new Date().toISOString();
    const cancellationReason =
      String(req.body.reason || req.body.cancellationReason || '').trim() || null;
    if (!cancellationReason) {
      throw new AppError(
        'Remark is required when cancelling a request',
        400,
        'VALIDATION_ERROR'
      );
    }
    const row = await AssetRequest.findOneAndUpdate(
      {
        _id: current._id,
        isDeleted: false,
        status: { $in: ['REQUESTED', 'APPROVED'] },
        fulfillmentPendingLineIds: { $nin: requestProductLineIds(current) },
      },
      {
        $set: {
          status: 'CANCELLED',
          cancelledAt,
          cancelledById: req.user._id,
          cancellationReason,
        },
      }
    );
    if (!row) throw new AppError('Request status changed', 409, 'INVALID_STATUS');

    if (current.status === 'APPROVED') {
      await releaseRequestAssetLock(current, { restoreServiceStatus: true });
    }
    await endRequestRepair(current, req.user);
    await clearCampHiring(current);
    await revokePendingUploadInvites(current._id);
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.CANCEL',
      entityType: 'AssetRequest',
      entityId: row._id,
      after: { status: row.status, cancelledAt, cancellationReason },
      requestId: req.requestId,
    });
    await notifyRequestor(row, req.user, {
      title: `Request ${row.requestNumber} cancelled`,
      body: cancellationReason,
    });
    res.json({ data: row });
  })
);

async function softDeleteAssetRequest(req, res) {
  const current = await AssetRequest.findOne({
    _id: req.params.id,
    isDeleted: false,
  });
  if (!current) throw new AppError('Request not found', 404);
  if ((current.fulfillmentPendingLineIds || []).length) {
    throw new AppError(
      'Request has a goods issue in progress',
      409,
      'FULFILLMENT_IN_PROGRESS'
    );
  }

  await assertNothingOut(current);

  const before = current.toObject ? current.toObject() : { ...current };

  await revokePendingUploadInvites(current._id);

  const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
  await commitUserSoftDeletion({
    req,
    collection: 'asset_requests',
    doc: current,
    before,
    module: 'assetRequests',
    entityType: 'AssetRequest',
    action: 'ASSET_REQUEST.DELETE',
  });

  // Only once the delete went through: it is refused without a remark
  if (before.status === 'APPROVED') {
    await releaseRequestAssetLock(current, { restoreServiceStatus: true });
  }
  if (['REQUESTED', 'APPROVED'].includes(before.status)) {
    await endRequestRepair(current, req.user);
    await clearCampHiring(current);
  }

  res.json({ data: { ok: true, id: current._id } });
}

// Prefer POST /:id/delete — some hosts/proxies do not forward DELETE reliably.
router.post('/:id/delete', requireDeleteAccess, asyncHandler(softDeleteAssetRequest));
router.delete('/:id', requireDeleteAccess, asyncHandler(softDeleteAssetRequest));

router.post(
  '/:id/complete',
  asyncHandler(async (req, res) => {
    let row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    assertCanProcessRequest(req, row, 'complete');
    if (row.requestType === 'HIRING') {
      throw new AppError(
        'Hiring requests must be fulfilled with Name, Contact Number, and Payable Amount.',
        400,
        'USE_FULFILL'
      );
    }
    if (row.status !== 'APPROVED') {
      throw new AppError('Only APPROVED items can be completed', 400, 'INVALID_STATUS');
    }

    const packedLineIds = isLogistics(row.requestType) && (row.logisticsProducts || []).length
      ? await assertReadyToIssue(row)
      : null;

    const asset = row.assetId
      ? await Asset.findOne({ _id: row.assetId, isDeleted: false })
      : null;
    if (asset) {
      if (
        row.requestType === 'REPAIR' &&
        ((asset.openRepairId && String(asset.openRepairId) !== String(row._id)) ||
          asset.openMaintenanceId ||
          asset.openMovementId)
      ) {
        throw new AppError('Asset is locked by another request', 409, 'ASSET_LOCKED');
      }
      if (
        row.requestType === 'MAINTENANCE' &&
        ((asset.openMaintenanceId &&
          String(asset.openMaintenanceId) !== String(row._id)) ||
          asset.openRepairId ||
          asset.openMovementId)
      ) {
        throw new AppError('Asset is locked by another request', 409, 'ASSET_LOCKED');
      }
      if (
        isLogistics(row.requestType) &&
        ((asset.openMovementId && String(asset.openMovementId) !== String(row._id)) ||
          asset.openRepairId ||
          asset.openMaintenanceId)
      ) {
        throw new AppError('Asset is locked by another request', 409, 'ASSET_LOCKED');
      }
      if (isLogistics(row.requestType) && logisticsFlow(row.logisticsKind) === 'RECALL_PICKUP') {
        const currentContactId = contactIdOf(asset);
        const expectedContactId = row.fromContactId?._id || row.fromContactId;
        if (
          currentContactId &&
          expectedContactId &&
          String(currentContactId) !== String(expectedContactId)
        ) {
          throw new AppError(
            'Recall source no longer matches the asset’s current contact',
            409,
            'CUSTODY_CONFLICT'
          );
        }
      }
    }

    const completedAt = new Date().toISOString();
    row = await AssetRequest.findOneAndUpdate(
      {
        _id: row._id,
        isDeleted: false,
        status: 'APPROVED',
        fulfillmentPendingLineIds: { $nin: requestProductLineIds(row) },
      },
      {
        $set: {
          status: 'COMPLETED',
          completedAt,
          hiringProgress: 'FULFILLED',
          ...(packedLineIds ? { fulfilledLineIds: packedLineIds } : {}),
          ...(row.requestType === 'REPAIR'
            ? { hiringUpdates: [...hiringUpdatesOf(row), repairedEntry(req.user, completedAt)] }
            : {}),
        },
      }
    );
    if (!row) throw new AppError('Request status changed', 409, 'INVALID_STATUS');

    if (asset) {
      if (row.requestType === 'REPAIR' || row.requestType === 'MAINTENANCE') {
        await releaseRequestAssetLock(row, { restoreServiceStatus: true });
        await endRequestRepair(row, req.user, { repaired: true });
      }
      if (isLogistics(row.requestType)) {
        await moveDeviceOnIssue(row, asset, req.user, 'Completed');
      }
    }

    await revokePendingUploadInvites(row._id);

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.COMPLETE',
      entityType: 'AssetRequest',
      entityId: row._id,
      after: { status: row.status, completedAt },
      requestId: req.requestId,
    });
    await notifyRequestor(row, req.user, {
      title: `Request ${row.requestNumber} ${row.requestType === 'REPAIR' ? 'repaired' : 'completed'}`,
      body: [typeLabel(row.requestType), row.assetName].filter(Boolean).join(' · '),
    });

    res.json({ data: row });
  })
);

router.post(
  '/:id/process',
  asyncHandler(async (req, res) => {
    let row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    if (row.requestType === 'HIRING') {
      throw new AppError(
        'Hiring requests must be assigned via fulfill',
        400,
        'USE_FULFILL'
      );
    }
    if (row.requestType === 'MASTER_ADD') {
      throw new AppError(
        'Master One requests are added via approve',
        400,
        'USE_APPROVE'
      );
    }
    if (!PROCESSABLE_TYPES.includes(row.requestType) && row.requestType !== 'SERVICE') {
      throw new AppError('This request type cannot be processed here', 400, 'INVALID_TYPE');
    }
    assertCanProcessRequest(req, row, 'process');
    if (row.status !== 'APPROVED') {
      throw new AppError('Only APPROVED items can be processed', 400, 'INVALID_STATUS');
    }


    const outcome = buildProcessOutcome(row.requestType, req.body || {}, row);
    const packedLineIds = isLogistics(row.requestType) && (row.logisticsProducts || []).length
      ? await assertReadyToIssue(row, { awbNumber: outcome.patch.awbNumber })
      : null;

    const asset = row.assetId
      ? await Asset.findOne({ _id: row.assetId, isDeleted: false })
      : null;
    if (asset) {
      if (
        row.requestType === 'REPAIR' &&
        ((asset.openRepairId && String(asset.openRepairId) !== String(row._id)) ||
          asset.openMaintenanceId ||
          asset.openMovementId)
      ) {
        throw new AppError('Asset is locked by another request', 409, 'ASSET_LOCKED');
      }
      if (
        row.requestType === 'MAINTENANCE' &&
        ((asset.openMaintenanceId &&
          String(asset.openMaintenanceId) !== String(row._id)) ||
          asset.openRepairId ||
          asset.openMovementId)
      ) {
        throw new AppError('Asset is locked by another request', 409, 'ASSET_LOCKED');
      }
      if (
        isLogistics(row.requestType) &&
        ((asset.openMovementId && String(asset.openMovementId) !== String(row._id)) ||
          asset.openRepairId ||
          asset.openMaintenanceId)
      ) {
        throw new AppError('Asset is locked by another request', 409, 'ASSET_LOCKED');
      }
      if (isLogistics(row.requestType) && logisticsFlow(row.logisticsKind) === 'RECALL_PICKUP') {
        const currentContactId = contactIdOf(asset);
        const expectedContactId = row.fromContactId?._id || row.fromContactId;
        if (
          currentContactId &&
          expectedContactId &&
          String(currentContactId) !== String(expectedContactId)
        ) {
          throw new AppError(
            'Recall source no longer matches the asset’s current contact',
            409,
            'CUSTODY_CONFLICT'
          );
        }
      }
    }

    const completedAt = new Date().toISOString();
    const processEntry = buildHiringUpdateEntry({
      kind: 'STATUS',
      message: outcome.logMessage,
      actor: req.user,
      progress: 'FULFILLED',
    });
    processEntry.at = completedAt;
    const updates = [
      ...resolveOpenClarifications(hiringUpdatesOf(row), req.user._id, completedAt),
      processEntry,
    ];

    // Naming who will repair it is not the end of the repair: "Mark repaired" (/complete) is.
    if (row.requestType === 'REPAIR') {
      processEntry.progress = 'IN_PROGRESS';
      row = await AssetRequest.findOneAndUpdate(
        { _id: row._id, isDeleted: false, status: 'APPROVED' },
        { $set: { hiringProgress: 'IN_PROGRESS', hiringUpdates: updates, ...outcome.patch } }
      );
      if (!row) throw new AppError('Request status changed', 409, 'INVALID_STATUS');
      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: 'ASSET_REQUEST.PROCESS',
        entityType: 'AssetRequest',
        entityId: row._id,
        after: { status: row.status, ...outcome.patch },
        requestId: req.requestId,
      });
      await notifyRequestor(row, req.user, {
        title: `Request ${row.requestNumber}: ${outcome.actionLabel}`,
        body: outcome.logMessage.slice(0, 180),
      });
      res.json({ data: row });
      return;
    }

    row = await AssetRequest.findOneAndUpdate(
      {
        _id: row._id,
        isDeleted: false,
        status: 'APPROVED',
        fulfillmentPendingLineIds: { $nin: requestProductLineIds(row) },
      },
      {
        $set: {
          status: 'COMPLETED',
          completedAt,
          hiringProgress: 'FULFILLED',
          hiringUpdates: updates,
          ...(packedLineIds ? { fulfilledLineIds: packedLineIds } : {}),
          ...outcome.patch,
        },
      }
    );
    if (!row) throw new AppError('Request status changed', 409, 'INVALID_STATUS');
    if (row.requestType === 'REIMBURSEMENT') {
      await recordSourcePayment({ sourceType: 'reimbursement', before: {}, after: row, actor: req.user });
    }
    if (isLogistics(row.requestType) && row.awbNumber) await sendAwbToPods(row);

    if (asset) {
      if (row.requestType === 'REPAIR' || row.requestType === 'MAINTENANCE') {
        await releaseRequestAssetLock(row, { restoreServiceStatus: true });
        await endRequestRepair(row, req.user, { repaired: true });
      }
      if (isLogistics(row.requestType)) {
        await moveDeviceOnIssue(row, asset, req.user, outcome.actionLabel);
      }
    }

    await revokePendingUploadInvites(row._id);

    if (row.requestType === 'TRAINING' && outcome.patch?.scheduledAt) {
      const calendarEventId = await createTrainingTodoForScheduler({
        row,
        schedule: {
          scheduledAt: outcome.patch.scheduledAt,
          scheduleVenue: outcome.patch.scheduleVenue,
        },
        ownerId: req.user._id,
        actor: req.user,
        createEvent,
      });
      if (calendarEventId) {
        row = await AssetRequest.findOneAndUpdate(
          { _id: row._id, isDeleted: false },
          { $set: { calendarEventId } }
        );
        if (!row) {
          row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
        }
      }
    }

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.PROCESS',
      entityType: 'AssetRequest',
      entityId: row._id,
      after: {
        status: row.status,
        completedAt,
        processAction: outcome.patch.processAction,
        calendarEventId: row.calendarEventId || '',
        ...outcome.patch,
      },
      requestId: req.requestId,
    });

    if (row.requestorId) {
      await notifyUser(row.requestorId, {
        type: 'ASSET_REQUEST_APPROVAL',
        title: `Request ${row.requestNumber}: ${outcome.actionLabel}`,
        body: outcome.logMessage.slice(0, 180),
        entityType: 'AssetRequest',
        entityId: row._id,
        includeWatchers: true,
        includeReportingManagers: 'chain',
        module: 'assets',
        meta: { kind: 'update' },
      });
    }

    res.json({ data: row });
  })
);

router.post(
  '/:id/fulfill',
  asyncHandler(async (req, res) => {
    let row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Request not found', 404);
    if (row.requestType !== 'HIRING') {
      throw new AppError('Only hiring requests can be fulfilled', 400, 'INVALID_TYPE');
    }
    if (!['REQUESTED', 'APPROVED'].includes(row.status)) {
      throw new AppError(
        'Only REQUESTED or APPROVED hiring requests can be fulfilled',
        400,
        'INVALID_STATUS'
      );
    }
    // Hiring assign is Recruitment & HR (hiring:manage) / Super Admin only —
    // Reporting Manager may view, but must not process other departments' types.
    assertCanProcessRequest(req, row, 'assign');

    const hireeName = String(req.body.hireeName || req.body.name || '').trim();
    const hireeContact = String(
      req.body.hireeContact || req.body.contactNumber || req.body.contact || ''
    ).trim();
    const payableRaw = req.body.payableAmount ?? req.body.amount;
    const payableAmount =
      payableRaw === '' || payableRaw == null ? null : Number(payableRaw);

    if (!hireeName) {
      throw new AppError('Name is required to assign a hiring request', 400, 'VALIDATION_ERROR');
    }
    if (!hireeContact) {
      throw new AppError(
        'Number is required to assign a hiring request',
        400,
        'VALIDATION_ERROR'
      );
    }
    if (payableAmount != null && (!Number.isFinite(payableAmount) || payableAmount < 0)) {
      throw new AppError(
        'Amount must be a non-negative number when provided',
        400,
        'VALIDATION_ERROR'
      );
    }

    const fulfilledAt = new Date().toISOString();
    const fulfillEntry = buildHiringUpdateEntry({
      kind: 'STATUS',
      message:
        payableAmount != null
          ? `Assigned ${hireeName} · ${hireeContact} · ₹${payableAmount}`
          : `Assigned ${hireeName} · ${hireeContact}`,
      actor: req.user,
      progress: 'FULFILLED',
    });
    const priorUpdates = resolveOpenClarifications(
      hiringUpdatesOf(row),
      req.user._id,
      fulfilledAt
    );
    row = await AssetRequest.findOneAndUpdate(
      {
        _id: row._id,
        isDeleted: false,
        requestType: 'HIRING',
        status: { $in: ['REQUESTED', 'APPROVED'] },
      },
      {
        $set: {
          status: 'COMPLETED',
          hireeName,
          hireeContact,
          payableAmount,
          hiringName: hireeName,
          fulfilledAt,
          fulfilledById: req.user._id,
          completedAt: fulfilledAt,
          approverId: req.user._id,
          approvedAt: fulfilledAt,
          hiringProgress: 'FULFILLED',
          hiringUpdates: [...priorUpdates, fulfillEntry],
        },
      }
    );
    if (!row) throw new AppError('Request status changed', 409, 'INVALID_STATUS');

    await clearCampHiring(row);
    await revokePendingUploadInvites(row._id);

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.FULFILL',
      entityType: 'AssetRequest',
      entityId: row._id,
      after: {
        status: row.status,
        hireeName,
        hireeContact,
        payableAmount,
        fulfilledAt,
        hiringProgress: 'FULFILLED',
      },
      requestId: req.requestId,
    });

    if (row.requestorId) {
      await notifyUser(row.requestorId, {
        type: 'ASSET_REQUEST_APPROVAL',
        title: `Request ${row.requestNumber} assigned`,
        body:
          payableAmount != null
            ? `${hireeName} · ${hireeContact} · ₹${payableAmount}`
            : `${hireeName} · ${hireeContact}`,
        entityType: 'AssetRequest',
        entityId: row._id,
        includeWatchers: true,
        includeReportingManagers: 'chain',
        module: 'assets',
        meta: { kind: 'update' },
      });
    }

    res.json({ data: row });
  })
);

router.get(
  '/:id/hiring-updates',
  canRead,
  asyncHandler(async (req, res) => {
    const row = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false }).populate(
      'requestorId',
      'fullName email designation reportingManagerId'
    );
    if (!row) throw new AppError('Request not found', 404);
    if (!(await canViewRequestAsync(req.user, req.permissions, row))) {
      throw new AppError('Forbidden', 403, 'FORBIDDEN');
    }
    res.json({
      data: {
        requestId: row._id,
        requestNumber: row.requestNumber,
        requestType: row.requestType,
        status: row.status,
        hiringProgress: row.hiringProgress || 'OPEN',
        openClarification: hasOpenClarification(row),
        canEditDetails:
          row.requestType === 'HIRING' &&
          canCreatorEditHiringDetails(row) &&
          isRequestOwner(req.user, row),
        rejectionReason: row.rejectionReason || '',
        cancellationReason: row.cancellationReason || '',
        rejectedAt: row.rejectedAt || null,
        cancelledAt: row.cancelledAt || null,
        updates: hiringUpdatesOf(row),
      },
    });
  })
);

router.post(
  '/:id/hiring-updates',
  asyncHandler(async (req, res) => {
    const current = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false }).populate(
      'requestorId',
      'fullName email designation reportingManagerId'
    );
    if (!current) throw new AppError('Request not found', 404);
    if (!(await canViewRequestAsync(req.user, req.permissions, current))) {
      throw new AppError('Forbidden', 403, 'FORBIDDEN');
    }
    if (!['REQUESTED', 'APPROVED'].includes(current.status)) {
      throw new AppError('Request is no longer active', 409, 'INVALID_STATUS');
    }

    const kind = normalizeHiringUpdateKind(req.body.kind);
    const message = String(req.body.message || '').trim();
    if (!kind) {
      throw new AppError(
        'kind must be STATUS, UPDATE, CLARIFICATION, or REPLY',
        400,
        'VALIDATION_ERROR'
      );
    }
    if (!message) {
      throw new AppError('Message is required', 400, 'VALIDATION_ERROR');
    }

    const isProcessor =
      canProcessRequest(req.user, req.permissions, current) ||
      isRequestAdmin(req.user, req.permissions);
    const isOwner = isRequestOwner(req.user, current);

    if (kind === 'REPLY') {
      if (!isOwner && !isRequestAdmin(req.user, req.permissions)) {
        throw new AppError('Only the requestor can reply', 403, 'FORBIDDEN');
      }
      if (!hasOpenClarification(current) && current.hiringProgress !== 'AWAITING_INFO') {
        throw new AppError('No open clarification to reply to', 409, 'INVALID_STATUS');
      }
    } else if (!isProcessor) {
      throw new AppError('Only processors can post request updates', 403, 'FORBIDDEN');
    }

    // Everything but Hiring still needs its manager's approval, so it cannot read as accepted yet
    const awaitingApproval = current.requestType !== 'HIRING' && current.status === 'REQUESTED';
    let nextProgress = current.hiringProgress || 'OPEN';
    let entryProgress = null;
    let closeAsHcwExists = false;
    if (kind === 'STATUS') {
      const progress = normalizeHiringProgress(req.body.progress);
      const allowedProgress =
        current.requestType === 'HIRING'
          ? ['IN_PROGRESS', 'AWAITING_INFO', 'ON_HOLD', 'HCW_EXISTS']
          : ['IN_PROGRESS', 'AWAITING_INFO', 'ON_HOLD'];
      if (!allowedProgress.includes(progress)) {
        throw new AppError(
          current.requestType === 'HIRING'
            ? 'Progress must be Accepted, Clarification, On hold, or HCW Exists'
            : 'Progress must be Accepted, Clarification, or On hold',
          400,
          'VALIDATION_ERROR'
        );
      }
      if (progress === 'HCW_EXISTS' && current.requestType !== 'HIRING') {
        throw new AppError(
          'HCW Exists is only available for Hiring requests',
          400,
          'INVALID_TYPE'
        );
      }
      if (progress === 'IN_PROGRESS' && awaitingApproval) {
        throw new AppError('This request must be approved before it is accepted', 409, 'INVALID_STATUS');
      }
      nextProgress = progress;
      entryProgress = progress;
      closeAsHcwExists = progress === 'HCW_EXISTS' && current.requestType === 'HIRING';
    } else if (kind === 'CLARIFICATION') {
      nextProgress = 'AWAITING_INFO';
      entryProgress = 'AWAITING_INFO';
    } else if (kind === 'REPLY' && current.hiringProgress === 'AWAITING_INFO') {
      nextProgress = awaitingApproval ? 'OPEN' : 'IN_PROGRESS';
    }

    const entry = buildHiringUpdateEntry({
      kind,
      message,
      actor: req.user,
      progress: entryProgress,
      requiresReply: kind === 'CLARIFICATION',
    });

    let updates = hiringUpdatesOf(current);
    if (kind === 'REPLY' || closeAsHcwExists) {
      updates = resolveOpenClarifications(updates, req.user._id, entry.at);
    }
    updates = [...updates, entry];

    const completedAt = closeAsHcwExists ? entry.at || new Date().toISOString() : null;
    const row = await AssetRequest.findOneAndUpdate(
      {
        _id: current._id,
        isDeleted: false,
        status: { $in: ['REQUESTED', 'APPROVED'] },
      },
      {
        $set: closeAsHcwExists
          ? {
              status: 'COMPLETED',
              completedAt,
              hiringProgress: 'HCW_EXISTS',
              hiringUpdates: updates,
            }
          : {
              hiringProgress: nextProgress,
              hiringUpdates: updates,
            },
      }
    );
    if (!row) throw new AppError('Request status changed', 409, 'INVALID_STATUS');
    if (closeAsHcwExists) await clearCampHiring(row);

    const typeLabelText = typeLabel(current.requestType);
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: `ASSET_REQUEST.UPDATE.${kind}`,
      entityType: 'AssetRequest',
      entityId: row._id,
      after: {
        kind,
        message,
        hiringProgress: closeAsHcwExists ? 'HCW_EXISTS' : nextProgress,
        status: closeAsHcwExists ? 'COMPLETED' : current.status,
        entryId: entry.id,
      },
      requestId: req.requestId,
    });

    if (kind === 'REPLY') {
      const lastRecruiter = [...hiringUpdatesOf(current)]
        .reverse()
        .find((u) => u?.actorId && String(u.actorId) !== String(req.user._id));
      if (lastRecruiter?.actorId) {
        await notifyUser(lastRecruiter.actorId, {
          type: 'ASSET_REQUEST_APPROVAL',
          title: `${typeLabelText} ${current.requestNumber}: reply received`,
          body: message.slice(0, 180),
          entityType: 'AssetRequest',
          entityId: current._id,
          module: 'assets',
          meta: { kind: 'update' },
        });
      }
    } else if (current.requestorId) {
      const titleVerb = closeAsHcwExists
        ? 'closed — HCW Exists'
        : kind === 'CLARIFICATION'
          ? 'needs your input'
          : kind === 'STATUS'
            ? 'progress updated'
            : 'new update';
      await notifyUser(current.requestorId, {
        type: 'ASSET_REQUEST_APPROVAL',
        title: `${typeLabelText} ${current.requestNumber}: ${titleVerb}`,
        body: message.slice(0, 180),
        entityType: 'AssetRequest',
        entityId: current._id,
        includeWatchers: true,
        includeReportingManagers: 'chain',
        module: 'assets',
        meta: { kind: 'update' },
      });
    }

    res.status(201).json({
      data: {
        requestId: row._id,
        status: row.status,
        hiringProgress: row.hiringProgress,
        openClarification: hasOpenClarification(row),
        entry,
        updates: hiringUpdatesOf(row),
      },
    });
  })
);

router.patch(
  '/:id/hiring-details',
  asyncHandler(async (req, res) => {
    const current = await AssetRequest.findOne({ _id: req.params.id, isDeleted: false }).populate(
      'requestorId',
      'fullName email designation reportingManagerId'
    );
    if (!current) throw new AppError('Request not found', 404);
    if (current.requestType !== 'HIRING') {
      throw new AppError('Only Hiring Request details can be updated here', 400, 'INVALID_TYPE');
    }
    const admin = isRequestAdmin(req.user, req.permissions);
    if (!admin && !isRequestOwner(req.user, current)) {
      throw new AppError('Only the requestor can update hiring details', 403, 'FORBIDDEN');
    }
    if (!canCreatorEditHiringDetails(current) && !admin) {
      throw new AppError(
        'Hiring details can only be updated while clarification is open',
        409,
        'INVALID_STATUS'
      );
    }

    const detailPatch = pickHiringDetailPatch(req.body);
    if (!Object.keys(detailPatch).length && !String(req.body.message || req.body.reply || '').trim()) {
      throw new AppError('No hiring fields or reply message provided', 400, 'VALIDATION_ERROR');
    }

    const replyMessage = String(req.body.message || req.body.reply || '').trim();
    let updates = hiringUpdatesOf(current);
    let nextProgress = current.hiringProgress || 'OPEN';
    let entry = null;
    if (replyMessage || Object.keys(detailPatch).length) {
      const at = new Date().toISOString();
      updates = resolveOpenClarifications(updates, req.user._id, at);
      entry = buildHiringUpdateEntry({
        kind: 'REPLY',
        message:
          replyMessage ||
          `Updated hiring details: ${Object.keys(detailPatch).join(', ')}`,
        actor: req.user,
      });
      entry.at = at;
      updates = [...updates, entry];
      if (nextProgress === 'AWAITING_INFO') nextProgress = 'IN_PROGRESS';
    }

    const row = await AssetRequest.findOneAndUpdate(
      {
        _id: current._id,
        isDeleted: false,
        requestType: 'HIRING',
        status: { $in: ['REQUESTED', 'APPROVED'] },
      },
      {
        $set: {
          ...detailPatch,
          hiringProgress: nextProgress,
          hiringUpdates: updates,
        },
      }
    );
    if (!row) throw new AppError('Request status changed', 409, 'INVALID_STATUS');

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'ASSET_REQUEST.HIRING_DETAILS.UPDATE',
      entityType: 'AssetRequest',
      entityId: row._id,
      after: { ...detailPatch, hiringProgress: nextProgress, entryId: entry?.id || null },
      requestId: req.requestId,
    });

    const lastRecruiter = [...hiringUpdatesOf(current)]
      .reverse()
      .find((u) => u?.actorId && String(u.actorId) !== String(req.user._id));
    if (lastRecruiter?.actorId) {
      await notifyUser(lastRecruiter.actorId, {
        type: 'ASSET_REQUEST_APPROVAL',
        title: `Hiring ${current.requestNumber}: details updated`,
        body: (replyMessage || 'Requestor updated hiring details').slice(0, 180),
        entityType: 'AssetRequest',
        entityId: current._id,
        module: 'assets',
        meta: { kind: 'update' },
      });
    }

    res.json({ data: row });
  })
);

export default router;
