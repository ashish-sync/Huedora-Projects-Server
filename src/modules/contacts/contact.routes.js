import fs from 'fs';
import { isRename, renameMasterWithLinks, renameSummary, runMasterRename } from '../masters/masterRename.js';
import { Router } from 'express';
import multer from 'multer';
import { authenticate, requirePermission, requireDeleteAccess } from '../../middleware/auth.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { PERMISSIONS, RAISE_REQUEST_PERMISSIONS } from '../../config/constants.js';
import { Contact, normalizeContactPayload } from './contact.model.js';
import {
  CONTACT_CATEGORIES,
  RESOURCE_TYPES,
  HCW_RESOURCE_TYPES,
  PROFESSIONS,
  CLIENT_PROFESSIONS,
  VENDOR_PROFESSIONS,
  SUPPLY_CATEGORIES,
  isServiceProviderContact,
} from './contact.constants.js';
import { writeAudit } from '../../utils/audit.js';
import { contactDeletionCheck } from './contactDeletionGuard.js';
import { DeletionHistory } from '../deletion/deletionHistory.model.js';
import { sendExcel, sendCsv } from '../../utils/excelExport.js';
import { notifyImportFailures } from '../imports/importErrorReport.js';
import {
  assertContactIdentityAvailable,
  buildContactReuseMerge,
  findContactByIdentity,
  resolveOrCreateContact,
} from './contactIdentity.js';
import { cleanPhone, isMobileNumber, isSinglePhone, normalizePhone } from '../../utils/identityNormalize.js';
import { escapeRegex } from '../../utils/escapeRegex.js';
import { uploadDir } from '../../config/paths.js';
import { createUploadStorage } from '../../storage/createUploadStorage.js';
import { ensureUploadCommit, finalizeRequestUploads } from '../../storage/uploadLifecycle.js';
import { publicUploadPath, toUploadObjectKey } from '../../storage/uploadKeys.js';
import { assignPreservingExisting, resolveClearKeys } from '../../store/dataIntegrity.js';
import { assertEntityNotStale } from '../../utils/mutationGuards.js';
import {
  assertSpreadsheetUpload,
  discardUploadBuffer,
  excelUpload,
  parseSheetRows,
  sampleCsvFilename,
} from '../../utils/masterExcel.js';
import { importRateLimiter } from '../../middleware/importRateLimit.js';
import { loadCappedRowsFromUpload } from '../imports/streaming/loadCappedRows.js';
import {
  CONTACT_KYC_ACCEPT_EXTENSIONS,
  CONTACT_KYC_MAX_BYTES,
  CONTACT_KYC_REJECT_MESSAGE,
  isAllowedContactKycFile,
  withSignedContactKyc,
  storageContactKycUrl,
} from './contactKycUpload.js';
import { requireSafeUploads } from '../../utils/rejectUnsafeUpload.js';
import { triggerEducationalQieAfterUpload } from '../qie/qie.service.js';
import { EDUCATIONAL_QIE_DOC_TYPES } from '../qie/qieStatus.js';
import {
  buildContactExportRows,
  CONTACT_EXPORT_HEADERS,
  CONTACT_HEADERS,
  CONTACT_SAMPLE_ROWS,
  mergeProviderEmployee,
  normalizeImportEmployee,
} from './contact.excel.js';
import {
  addWorker,
  buildDirectoryRows,
  buildPickerPeople,
  filterDirectoryRows,
  findWorkerRow,
  keepWorkerRecord,
  removeWorker,
  sortDirectoryRows,
  updateWorker,
  withProviderLock,
  workerDeletionCheck,
  workerIdOf,
  workerIndex,
  workerRowId,
} from './contactWorkers.js';
import { applyPersonalDetails, readPersonalDetails } from '../common/personalDetails.js';
import { createWorkerPlaceReader, readImportDate } from './contactImportDetails.js';
import { requireDeletionReason } from '../deletion/deletionRemark.js';

const contactUploadRoot = uploadDir('contacts');

const router = Router();
router.use(authenticate);

const CONTACT_READ_PERMISSIONS = [
  PERMISSIONS.MASTERS_PEOPLE_READ,
  PERMISSIONS.MASTERS_PEOPLE_WRITE,
  PERMISSIONS.AGREEMENTS_READ,
  PERMISSIONS.AGREEMENTS_WRITE,
  PERMISSIONS.ASSETS_READ,
  PERMISSIONS.CAMPS_READ,
  PERMISSIONS.CAMPS_REQUEST,
  PERMISSIONS.CAMPS_APPROVE,
  PERMISSIONS.FINANCE_READ,
  PERMISSIONS.FINANCE_WRITE,
  PERMISSIONS.ASSET_REQUESTS_READ,
  ...RAISE_REQUEST_PERMISSIONS,
  PERMISSIONS.ASSET_REQUESTS_APPROVE,
];
const canReadContacts = requirePermission(...CONTACT_READ_PERMISSIONS);
// Movement One entries pick a person too, but need only the short list, not the full directory.
const canPickPeople = requirePermission(...CONTACT_READ_PERMISSIONS, PERMISSIONS.LOGISTICS_WRITE, PERMISSIONS.LOGISTICS_MASTER);
// Super Admin-only safeguard views (deleted list, deletion check) are gated by
// requireDeleteAccess on the route itself, not by the general read permission.
const SUPER_ADMIN_READ_PATHS = [/^\/deleted\/?$/, /^\/[^/]+(\/workers\/[^/]+)?\/deletion-check\/?$/];
router.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  if (SUPER_ADMIN_READ_PATHS.some((re) => re.test(req.path))) return next();
  if (/^\/people\/?$/.test(req.path)) return canPickPeople(req, res, next);
  return canReadContacts(req, res, next);
});

async function validateServiceProviderLink(payload, contactId = null) {
  if (payload.contactCategory !== 'Healthcare Worker') return;
  const spId = payload.serviceProviderContactId;
  if (!spId) return;
  if (contactId && String(spId) === String(contactId)) {
    throw new AppError('A contact cannot be their own service provider', 400, 'VALIDATION_ERROR');
  }
  const provider = await Contact.findOne({ _id: spId, isDeleted: false });
  if (!provider) {
    throw new AppError('Service provider contact not found', 404, 'NOT_FOUND');
  }
  if (!isServiceProviderContact(provider)) {
    throw new AppError(
      'Linked service provider must be a Healthcare Worker with Association set to Service Provider',
      400,
      'VALIDATION_ERROR'
    );
  }
}

async function enrichContactsWithProviders(contacts = [], { signKyc = true } = {}) {
  const ids = [
    ...new Set(
      contacts.map((c) => c.serviceProviderContactId).filter(Boolean).map(String)
    ),
  ];
  const attachProviderName = (c, byId = {}) => ({
    ...(c.toObject ? c.toObject() : c),
    serviceProviderName: c.serviceProviderContactId
      ? byId[String(c.serviceProviderContactId)] || ''
      : '',
  });
  if (!ids.length) {
    return contacts.map((c) => (signKyc ? withSignedContactKyc(c) : attachProviderName(c)));
  }
  const providers = await Contact.find({ _id: { $in: ids }, isDeleted: false });
  const byId = Object.fromEntries(providers.map((p) => [String(p._id), p.name || '']));
  return contacts.map((c) => {
    const row = attachProviderName(c, byId);
    return signKyc ? withSignedContactKyc(row) : row;
  });
}

const kycUpload = multer({
  storage: createUploadStorage({
    destination: (_req, _file, cb) => {
      try {
        fs.mkdirSync(contactUploadRoot, { recursive: true });
        cb(null, contactUploadRoot);
      } catch (err) {
        cb(err);
      }
    },
  }),
  limits: { fileSize: CONTACT_KYC_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    const allowed = isAllowedContactKycFile({
      mimetype: file.mimetype,
      originalname: file.originalname,
    });
    cb(allowed ? null : new Error(CONTACT_KYC_REJECT_MESSAGE), allowed);
  },
});

const KYC_DOC_TYPES = {
  passbook: 'passbookCopyUrl',
  pan_card: 'panCardCopyUrl',
  aadhaar_front: 'aadhaarFrontUrl',
  aadhaar_back: 'aadhaarBackUrl',
  educational_qualification: 'educationalQualificationUrl',
  resume: 'resumeUrl',
};

const KYC_DOC_TYPE_LIST = [
  ...Object.keys(KYC_DOC_TYPES),
  'employee_educational_qualification',
].join(', ');

function sheetRows(buffer) {
  return parseSheetRows(buffer);
}

/** The value as Excel gave it, so a real date is not turned into text first. */
function rawCell(row, name) {
  const key = Object.keys(row).find((k) => k.trim().toLowerCase() === name.toLowerCase());
  return key ? row[key] : '';
}

function cell(row, names) {
  for (const n of names) {
    if (row[n] !== undefined && String(row[n]).trim() !== '') return String(row[n]).trim();
  }
  const keys = Object.keys(row);
  for (const n of names) {
    const found = keys.find(
      (k) => k.toLowerCase().replace(/[\s_]+/g, '') === n.toLowerCase().replace(/[\s_]+/g, '')
    );
    if (found && String(row[found]).trim() !== '') return String(row[found]).trim();
  }
  return '';
}

const ONE_PHONE_MESSAGE = 'Contact Number must be one 10-digit number';

/** Search text as a pattern; digits also find numbers saved with spaces or dashes. */
function phoneSearchPattern(q) {
  const digits = cleanPhone(q).replace(/[\s-]/g, '');
  return /^\d{4,}$/.test(digits) ? new RegExp(digits.split('').join('[\\s-]*')) : new RegExp(escapeRegex(q), 'i');
}

/** Profession match clauses for Assignment list / facets. */
function buildProfessionRoleClauses(professionQuery = '', { includeBlank = false } = {}) {
  const roles = String(professionQuery || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!roles.length) return null;
  const roleClauses = [];
  for (const role of roles) {
    const key = role.toLowerCase();
    if (key === 'dietician' || key === 'dietitian') {
      roleClauses.push({ profession: /^\s*dieti[cs]ian\s*$/i });
    } else if (key === 'phlebotomist' || key === 'phlebotomy') {
      roleClauses.push({ profession: /^\s*phlebotom(ist|y)\s*$/i });
    } else if (key === 'technician' || key === 'lab technician') {
      roleClauses.push({ profession: /^\s*(lab\s+)?technician\s*$/i });
    } else {
      const escaped = role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      roleClauses.push({ profession: new RegExp(`^\\s*${escaped}\\s*$`, 'i') });
      // Soft: "Lab Technician" / embedded labels still count for facets.
      if (includeBlank) roleClauses.push({ profession: new RegExp(escaped, 'i') });
    }
  }
  if (includeBlank) {
    // Client Master treats blank/Other as assignable — include them in state/city facets.
    roleClauses.push(
      { profession: null },
      { profession: '' },
      { profession: /^\s*other\s*$/i },
    );
  }
  return roleClauses.length ? roleClauses : null;
}

function applyAssignProfessionFilter(filter, professionQuery = '', opts = {}) {
  const roleClauses = buildProfessionRoleClauses(professionQuery, opts);
  if (!roleClauses) return filter;
  filter.$and = [...(filter.$and || []), { $or: roleClauses }];
  return filter;
}

/** Distinct non-empty geo labels from Contact Directory (case-preserved first seen). */
/** Providers whose own place, or that of one of their people, matches; the screen then picks the people. */
function providerOrPeopleIn(field, pattern) {
  return { $or: [{ [field]: pattern }, { [`providerEmployees.${field}`]: pattern }] };
}

function distinctLabels(values) {
  const byKey = new Map();
  for (const value of values) {
    const label = String(value || '').trim();
    if (label && !byKey.has(label.toLowerCase())) byKey.set(label.toLowerCase(), label);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

async function distinctContactGeoLabels(filter, field) {
  const rows = await Contact.aggregate([
    { $match: filter },
    {
      $project: {
        label: {
          $trim: { input: { $ifNull: [`$${field}`, ''] } },
        },
      },
    },
    { $match: { label: { $ne: '' } } },
    {
      $group: {
        _id: { $toLower: '$label' },
        label: { $first: '$label' },
      },
    },
    { $sort: { label: 1 } },
    { $limit: 200 },
  ]);
  return (rows || []).map((row) => String(row.label || '').trim()).filter(Boolean);
}

router.get(
  '/meta',
  asyncHandler(async (_req, res) => {
    const { buildContactsMeta } = await import('./contacts.meta.js');
    res.json({ data: buildContactsMeta() });
  })
);

router.get(
  '/meta/picklists',
  asyncHandler(async (_req, res) => {
    const { buildContactsMeta } = await import('./contacts.meta.js');
    const meta = buildContactsMeta();
    res.json({
      data: {
        contactCategories: meta.contactCategories,
        resourceTypes: meta.resourceTypes,
        hcwResourceTypes: meta.hcwResourceTypes,
        professions: meta.professions,
        clientProfessions: meta.clientProfessions,
        vendorProfessions: meta.vendorProfessions,
        healthcareWorkerProfessions: meta.healthcareWorkerProfessions,
        supplyCategories: meta.supplyCategories,
      },
    });
  })
);

/**
 * Assignment picker facets — states/cities that exist in Contact Directory
 * for the selected HCW resource type (+ optional profession / state).
 */
router.get(
  '/assign-facets',
  asyncHandler(async (req, res) => {
    const resourceType = String(req.query.resourceType || '').trim();
    const state = String(req.query.state || '').trim();
    const profession = String(req.query.profession || '').trim();

    const filter = {
      isDeleted: false,
      contactCategory: 'Healthcare Worker',
    };

    if (resourceType === 'Service Provider') {
      filter.$or = [
        { resourceType: 'Service Provider' },
        { serviceProviderContactId: { $nin: [null, ''] } },
      ];
    } else if (resourceType) {
      filter.resourceType = resourceType;
    }

    if (resourceType === 'Service Provider') {
      // The people, each with their own state and city, not the agencies they come through.
      const people = buildDirectoryRows(await Contact.find(filter).select('name contact mobile city district state contactCategory resourceType serviceProviderContactId providerEmployees'))
        .filter((row) => row.rowType === 'worker' || row.serviceProviderContactId);
      const inState = people.filter((row) => String(row.state || '').trim().toLowerCase() === state.toLowerCase());
      res.set('Cache-Control', 'private, no-store');
      return res.json({
        data: state
          ? { states: [], cities: distinctLabels(inState.map((row) => row.city)) }
          : { states: distinctLabels(people.map((row) => row.state)), cities: [] },
      });
    }

    // Soft profession match for facets so state list is not empty when roles differ slightly.
    applyAssignProfessionFilter(filter, profession, { includeBlank: true });

    if (state) {
      const escaped = state.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.state = new RegExp(`^\\s*${escaped}\\s*$`, 'i');
      const cities = await distinctContactGeoLabels(filter, 'city');
      res.set('Cache-Control', 'private, no-store');
      return res.json({ data: { states: [], cities } });
    }

    let states = await distinctContactGeoLabels(filter, 'state');
    // Fallback: if role filter yields nothing, still show states for the resource type.
    if (!states.length && profession) {
      const loose = {
        isDeleted: false,
        contactCategory: 'Healthcare Worker',
      };
      if (resourceType) {
        loose.resourceType = resourceType;
      }
      states = await distinctContactGeoLabels(loose, 'state');
    }
    res.set('Cache-Control', 'private, no-store');
    res.json({ data: { states, cities: [] } });
  })
);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const isHcwDirectory = String(req.query.contactCategory || '').trim() === 'Healthcare Worker';
    const assignLight = String(req.query.assign || '') === '1';
    const allowFullDirectory =
      String(req.query.fullDirectory || '') === '1' || String(req.query.exportMode || '') === '1';
    const hasAssignFilters = Boolean(
      String(req.query.state || '').trim()
      || String(req.query.city || '').trim()
      || String(req.query.profession || '').trim()
      || String(req.query.q || '').trim(),
    );
    // Assign picker: client asks for 75; server allows up to 100 per request.
    const assignMax = allowFullDirectory ? 2000 : 100;
    const { page, limit, skip, sort } = parsePagination(req.query, {
      maxLimit: assignLight
        ? assignMax
        : isHcwDirectory
          ? (allowFullDirectory ? 2000 : 100)
          // Vendor and other pickers load the list once and search it on the page
          : 500,
    });
    const filter = { isDeleted: false };
    if (req.query.q) {
      const q = escapeRegex(String(req.query.q));
      const phoneQ = phoneSearchPattern(String(req.query.q));
      filter.$or = [
        { name: new RegExp(q, 'i') },
        { email: new RegExp(q, 'i') },
        { contact: phoneQ },
        { mobile: phoneQ },
        { resourceType: new RegExp(q, 'i') },
        { contactCategory: new RegExp(q, 'i') },
        { organization: new RegExp(q, 'i') },
        { supplyCategory: new RegExp(q, 'i') },
        { profession: new RegExp(q, 'i') },
        { panNumber: new RegExp(q, 'i') },
        { bankName: new RegExp(q, 'i') },
        { ifscCode: new RegExp(q, 'i') },
        { city: new RegExp(q, 'i') },
        { state: new RegExp(q, 'i') },
        { pinCode: new RegExp(q, 'i') },
        { address: new RegExp(q, 'i') },
        { 'providerEmployees.name': new RegExp(q, 'i') },
        { 'providerEmployees.mobile': phoneQ },
      ];
    }
    const wantsProviders = String(req.query.resourceType || '').trim() === 'Service Provider';
    const placeFilters = [];
    if (req.query.state) {
      const state = String(req.query.state).trim();
      if (state) {
        const escaped = state.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp(`^\\s*${escaped}\\s*$`, 'i');
        if (wantsProviders) placeFilters.push(providerOrPeopleIn('state', pattern));
        else filter.state = pattern;
      }
    }
    if (req.query.city) {
      const city = String(req.query.city).trim();
      if (city) {
        const escaped = city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp(`^\\s*${escaped}\\s*$`, 'i');
        if (wantsProviders) placeFilters.push(providerOrPeopleIn('city', pattern));
        else filter.city = pattern;
      }
    }
    if (placeFilters.length) filter.$and = placeFilters;
    if (req.query.profession) {
      const rt = String(req.query.resourceType || '').trim();
      // Service Provider agencies rarely store Profession on the org row — roles live on
      // embedded providerEmployees / linked staff. Applying the role filter here would
      // drop agencies and hide their employee roster in Camp Assignment.
      if (rt !== 'Service Provider') {
        // Match Client Master / facets: blank, Other, and close labels stay assignable
        // so a newly saved Contact Directory HCW is not dropped from the picker.
        applyAssignProfessionFilter(filter, req.query.profession, { includeBlank: true });
      }
    }
    if (req.query.stateId) {
      filter.stateId = String(req.query.stateId);
    }
    if (req.query.contactCategory) {
      filter.contactCategory = String(req.query.contactCategory).trim();
    }
    if (req.query.resourceType) {
      filter.resourceType = String(req.query.resourceType).trim();
    }
    if (req.query.serviceProviderContactId) {
      filter.serviceProviderContactId = String(req.query.serviceProviderContactId).trim();
    }
    if (String(req.query.hasServiceProvider || '') === '1') {
      // Linked staff only — exclude blank / missing provider links.
      filter.serviceProviderContactId = { $nin: [null, ''] };
    }

    const ASSIGN_PROJECTION =
      'name email contact mobile resourceType contactCategory profession organization city state district pinCode campAmount serviceProviderContactId providerEmployees';

    let query = Contact.find(filter).sort(sort || 'name').skip(skip).limit(limit);
    if (assignLight) {
      query = query.select(ASSIGN_PROJECTION).lean();
    }
    // Assignment picker only needs one page — skip countDocuments (expensive with
    // profession/state regex) so free-tier requests finish before the connection drops.
    if (assignLight) {
      const rawData = await query;
      const data = (await enrichContactsWithProviders(rawData, { signKyc: false })).map((row) => (
        // Choosing someone for a camp never needs their date of birth.
        row.providerEmployees?.length
          ? { ...row, providerEmployees: row.providerEmployees.map(({ dateOfBirth: _dob, ...emp }) => emp) }
          : row
      ));
      const hasMore = data.length >= limit;
      const total = skip + data.length + (hasMore ? 1 : 0);
      res.set('Cache-Control', 'private, no-store');
      return res.json(paginated(data, total, page, limit));
    }
    const [rawData, total] = await Promise.all([
      query,
      Contact.countDocuments(filter),
    ]);
    const data = await enrichContactsWithProviders(rawData, { signKyc: true });
    res.json(paginated(data, total, page, limit));
  })
);

/** Contact Directory screen: one row per person, including those who work through a provider. */
router.get(
  '/directory',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, { maxLimit: 100 });
    const q = String(req.query.q || '').trim();
    const rows = sortDirectoryRows(filterDirectoryRows(
      buildDirectoryRows(await Contact.find({ isDeleted: false })),
      {
        textPattern: q ? new RegExp(escapeRegex(q), 'i') : null,
        phonePattern: q ? phoneSearchPattern(q) : null,
        category: String(req.query.contactCategory || '').trim(),
        providers: String(req.query.providers || '') === '1',
        providerId: String(req.query.providerId || '').trim(),
      },
    ));
    const data = rows.slice(skip, skip + limit).map((row) => withSignedContactKyc(row));
    res.set('Cache-Control', 'private, no-store');
    res.json(paginated(data, rows.length, page, limit));
  })
);

/** Every person at once, for the lists where a form picks someone. */
router.get(
  '/people',
  asyncHandler(async (_req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ data: buildPickerPeople(await Contact.find({ isDeleted: false })) });
  })
);

/** Names of all Service Providers, to choose who a new worker comes through. */
router.get(
  '/providers',
  asyncHandler(async (_req, res) => {
    const rows = await Contact.find({
      isDeleted: false,
      contactCategory: 'Healthcare Worker',
      resourceType: 'Service Provider',
    }).sort('name');
    res.json({ data: rows.map((row) => ({ _id: row._id, name: row.name || '' })) });
  })
);

router.get(
  '/export',
  asyncHandler(async (_req, res) => {
    const rows = await Contact.find({ isDeleted: false }).sort('name');
    const enriched = await enrichContactsWithProviders(rows, { signKyc: false });
    sendExcel(
      res,
      'Contact_Directory.xlsx',
      CONTACT_EXPORT_HEADERS,
      buildContactExportRows(enriched),
      { sheetName: 'Contacts' }
    );
  })
);

router.get(
  '/sample',
  asyncHandler(async (_req, res) => {
    sendCsv(
      res,
      sampleCsvFilename('Contact_Directory'),
      CONTACT_HEADERS,
      CONTACT_SAMPLE_ROWS
    );
  })
);

router.get(
  '/:id/staff',
  asyncHandler(async (req, res) => {
    const provider = await Contact.findOne({ _id: req.params.id, isDeleted: false });
    if (!provider) throw new AppError('Contact not found', 404);
    if (!isServiceProviderContact(provider)) {
      throw new AppError('Contact is not a Service Provider', 400, 'VALIDATION_ERROR');
    }
    const staff = await Contact.find({
      isDeleted: false,
      contactCategory: 'Healthcare Worker',
      serviceProviderContactId: provider._id,
    }).sort('name');
    res.json({
      data: staff.map((row) => withSignedContactKyc(row)),
      meta: {
        count: staff.length,
        employeeCount: (provider.providerEmployees || []).length,
        providerId: provider._id,
        providerEmployees: provider.providerEmployees || [],
      },
    });
  })
);

/** Latest soft-delete history row per contact id (who deleted, when, why). */
async function latestDeletionRows(ids) {
  const want = new Set(ids.map(String));
  if (!want.size) return new Map();
  const rows = await DeletionHistory.find({ entityType: 'Contact', deletionKind: 'soft' });
  const latest = new Map();
  for (const row of rows) {
    const id = String(row.entityId || '');
    if (!want.has(id)) continue;
    const prev = latest.get(id);
    if (!prev || String(row.at || '') > String(prev.at || '')) latest.set(id, row);
  }
  return latest;
}

/** Super Admin: soft-deleted contacts, newest first, with who / when / why. */
router.get(
  '/deleted',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    let rows = await Contact.find({ isDeleted: true });
    rows = rows.map((row) => (row.toObject ? row.toObject() : row));
    if (q) {
      rows = rows.filter((row) =>
        [row.name, row.contact, row.mobile, row.email, row.city, row.contactCategory]
          .some((v) => String(v || '').toLowerCase().includes(q)));
    }
    rows.sort((a, b) => String(b.deletedAt || '').localeCompare(String(a.deletedAt || '')));
    const history = await latestDeletionRows(rows.map((r) => r._id));
    const data = rows.slice(0, 500).map((row) => {
      const h = history.get(String(row._id));
      return {
        _id: row._id,
        name: row.name || '',
        contactCategory: row.contactCategory || '',
        resourceType: row.resourceType || '',
        contact: row.contact || row.mobile || '',
        email: row.email || '',
        city: row.city || '',
        state: row.state || '',
        deletedAt: row.deletedAt || h?.at || null,
        deletedByEmail: h?.userEmail || '',
        deletionReason: row.deletionReason || h?.deletionReason || '',
        documentCount: [
          'panCardCopyUrl', 'aadhaarFrontUrl', 'aadhaarBackUrl', 'passbookCopyUrl',
          'educationalQualificationUrl', 'resumeUrl',
        ].filter((k) => String(row[k] || '').trim()).length,
      };
    });
    res.json({ data, meta: { total: rows.length } });
  })
);

/** Super Admin: what deleting this contact would affect (blockers + warnings). */
router.get(
  '/:id/deletion-check',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const contact = await Contact.findOne({ _id: req.params.id, isDeleted: false });
    if (!contact) throw new AppError('Contact not found', 404, 'NOT_FOUND');
    res.json({ data: await contactDeletionCheck(contact) });
  })
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    if (String(req.params.id).startsWith('spe:')) {
      const worker = await findWorkerRow(req.params.id);
      if (!worker) throw new AppError('Contact not found', 404);
      return res.json({ data: withSignedContactKyc(worker) });
    }
    const contact = await Contact.findOne({ _id: req.params.id, isDeleted: false });
    if (!contact) throw new AppError('Contact not found', 404);
    const [enriched] = await enrichContactsWithProviders([contact]);
    res.json({ data: enriched });
  })
);

router.post(
  '/',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  asyncHandler(async (req, res) => {
    const payload = normalizeContactPayload(req.body, { validate: true });
    if (payload.contactCategory === 'Vendor') {
      throw new AppError(
        'Vendors are created in Vendor Master for Finance One, not in Contact Directory.',
        400,
        'VALIDATION_ERROR'
      );
    }
    if (payload.contact && !isSinglePhone(payload.contact)) {
      throw new AppError(ONE_PHONE_MESSAGE, 400, 'VALIDATION_ERROR');
    }
    Object.assign(payload, readPersonalDetails(req.body));
    await validateServiceProviderLink(payload);
    const { contact, created, reused } = await resolveOrCreateContact(payload, req.user._id);

    if (created) {
      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: 'CONTACT.CREATE',
        entityType: 'Contact',
        entityId: contact._id,
        after: contact.toObject(),
        requestId: req.requestId,
      });
      return res.status(201).json({ data: withSignedContactKyc(contact) });
    }

    res.status(200).json({ data: withSignedContactKyc(contact), meta: { reused: Boolean(reused) } });
  })
);

router.patch(
  '/:id',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  asyncHandler(async (req, res) => {
    const contact = await Contact.findOne({ _id: req.params.id, isDeleted: false });
    if (!contact) throw new AppError('Contact not found', 404);

    try {
      assertEntityNotStale(contact, req.body, 'Contact');
    } catch (err) {
      if (err?.code === 'STALE_UPDATE' || err?.status === 409) {
        throw new AppError(err.message || 'Contact was changed elsewhere', 409, 'STALE_UPDATE');
      }
      throw err;
    }

    const payload = normalizeContactPayload(
      {
        name: req.body.name !== undefined ? req.body.name : contact.name,
        email: req.body.email !== undefined ? req.body.email : contact.email,
        contactCategory:
          req.body.contactCategory !== undefined ? req.body.contactCategory : contact.contactCategory,
        resourceType: req.body.resourceType !== undefined ? req.body.resourceType : contact.resourceType,
        profession: req.body.profession !== undefined ? req.body.profession : contact.profession,
        contact:
          req.body.contact !== undefined
            ? req.body.contact
            : req.body.mobile !== undefined
              ? req.body.mobile
              : contact.contact || contact.mobile,
        city: req.body.city !== undefined ? req.body.city : contact.city,
        state: req.body.state !== undefined ? req.body.state : contact.state,
        district: req.body.district !== undefined ? req.body.district : contact.district,
        pinCode: req.body.pinCode !== undefined ? req.body.pinCode : contact.pinCode,
        address: req.body.address !== undefined ? req.body.address : contact.address,
        latitude: req.body.latitude !== undefined ? req.body.latitude : contact.latitude,
        longitude: req.body.longitude !== undefined ? req.body.longitude : contact.longitude,
        googlePlaceId:
          req.body.googlePlaceId !== undefined ? req.body.googlePlaceId : contact.googlePlaceId,
        organization: req.body.organization !== undefined ? req.body.organization : contact.organization,
        supplyCategory:
          req.body.supplyCategory !== undefined ? req.body.supplyCategory : contact.supplyCategory,
        panNumber: req.body.panNumber !== undefined ? req.body.panNumber : contact.panNumber,
        aadhaarNumber:
          req.body.aadhaarNumber !== undefined ? req.body.aadhaarNumber : contact.aadhaarNumber,
        upiId: req.body.upiId !== undefined ? req.body.upiId : contact.upiId,
        ifscCode: req.body.ifscCode !== undefined ? req.body.ifscCode : contact.ifscCode,
        bankName: req.body.bankName !== undefined ? req.body.bankName : contact.bankName,
        accountNumber:
          req.body.accountNumber !== undefined ? req.body.accountNumber : contact.accountNumber,
        passbookCopyUrl: storageContactKycUrl(
          req.body.passbookCopyUrl !== undefined ? req.body.passbookCopyUrl : undefined,
          contact.passbookCopyUrl,
        ),
        panCardCopyUrl: storageContactKycUrl(
          req.body.panCardCopyUrl !== undefined ? req.body.panCardCopyUrl : undefined,
          contact.panCardCopyUrl,
        ),
        aadhaarFrontUrl: storageContactKycUrl(
          req.body.aadhaarFrontUrl !== undefined ? req.body.aadhaarFrontUrl : undefined,
          contact.aadhaarFrontUrl,
        ),
        aadhaarBackUrl: storageContactKycUrl(
          req.body.aadhaarBackUrl !== undefined ? req.body.aadhaarBackUrl : undefined,
          contact.aadhaarBackUrl,
        ),
        educationalQualificationUrl: storageContactKycUrl(
          req.body.educationalQualificationUrl !== undefined
            ? req.body.educationalQualificationUrl
            : undefined,
          contact.educationalQualificationUrl,
        ),
        resumeUrl: storageContactKycUrl(
          req.body.resumeUrl !== undefined ? req.body.resumeUrl : undefined,
          contact.resumeUrl,
        ),
        notes: req.body.notes !== undefined ? req.body.notes : contact.notes,
        stateId: req.body.stateId !== undefined ? req.body.stateId : contact.stateId,
        districtId: req.body.districtId !== undefined ? req.body.districtId : contact.districtId,
        cityId: req.body.cityId !== undefined ? req.body.cityId : contact.cityId,
        serviceProviderContactId:
          req.body.serviceProviderContactId !== undefined
            ? req.body.serviceProviderContactId
            : contact.serviceProviderContactId,
        // Camp Amount must be forwarded — omit → normalize defaults to 0 and wipe
        // existing HCW amounts (0 is not blank-preserved).
        campAmount:
          req.body.campAmount !== undefined
            ? req.body.campAmount
            : req.body['Camp Amount'] !== undefined
              ? req.body['Camp Amount']
              : req.body.camp_amount !== undefined
                ? req.body.camp_amount
                : contact.campAmount,
        ...(Object.prototype.hasOwnProperty.call(req.body, 'providerEmployees')
          ? { providerEmployees: req.body.providerEmployees }
          : {}),
      },
      { validate: true }
    );
    // An unclear number saved earlier doesn't block other edits; changing it does need a valid one.
    const phoneChanged = payload.contact !== cleanPhone(contact.contact || contact.mobile);
    if (payload.contact && phoneChanged && !isSinglePhone(payload.contact)) {
      throw new AppError(ONE_PHONE_MESSAGE, 400, 'VALIDATION_ERROR');
    }
    await validateServiceProviderLink(payload, contact._id);
    await assertContactIdentityAvailable({
      email: payload.email,
      phone: payload.contact,
      excludeId: contact._id,
    });

    const wasProvider = isServiceProviderContact(contact);
    const stillProvider = isServiceProviderContact(payload);
    const clearKeys = resolveClearKeys(req.body, {
      clearProviderEmployees: 'providerEmployees',
      clearServiceProviderContactId: 'serviceProviderContactId',
    });
    const roster = Array.isArray(contact.providerEmployees) ? contact.providerEmployees : [];
    const wantsLeaveProvider = wasProvider && !stillProvider;

    // Leaving Service Provider with an existing roster requires an explicit clear flag.
    if (wantsLeaveProvider && roster.length > 0 && !clearKeys.includes('providerEmployees')) {
      throw new AppError(
        'This Service Provider has employees. Confirm clearing the employee roster before changing category/type.',
        409,
        'PROVIDER_ROSTER_CLEAR_REQUIRED',
      );
    }
    if (wantsLeaveProvider && clearKeys.includes('providerEmployees')) {
      payload.providerEmployees = [];
    }
    // Staying non-provider: never let a missing/empty roster field wipe history.
    if (!stillProvider && !clearKeys.includes('providerEmployees')) {
      delete payload.providerEmployees;
    }
    // Accidental blank must not unlink staff from their Service Provider.
    if (
      !clearKeys.includes('serviceProviderContactId')
      && Object.prototype.hasOwnProperty.call(payload, 'serviceProviderContactId')
      && !String(payload.serviceProviderContactId || '').trim()
      && String(contact.serviceProviderContactId || '').trim()
    ) {
      delete payload.serviceProviderContactId;
    }
    if (clearKeys.includes('serviceProviderContactId')) {
      payload.serviceProviderContactId = '';
    }
    // Staying provider: empty [] without clearProviderEmployees is treated as accidental
    // (stale form / LocationCascade merge) and must not wipe a persisted roster.
    if (
      stillProvider
      && Array.isArray(payload.providerEmployees)
      && payload.providerEmployees.length === 0
      && Array.isArray(contact.providerEmployees)
      && contact.providerEmployees.length > 0
      && req.body.clearProviderEmployees !== true
      && req.body.clearProviderEmployees !== 'true'
      && !clearKeys.includes('providerEmployees')
    ) {
      delete payload.providerEmployees;
    }

    if (Array.isArray(payload.providerEmployees)) {
      payload.providerEmployees = keepWorkerRecord(payload.providerEmployees, contact.providerEmployees);
    }

    // A name correction can also update the copies of this name on camps, assets and requests.
    // The person saving must choose first (updateLinkedRecords true / false) when any exist.
    const previousName = String(contact.name || '').trim();
    const nextName = String(payload.name ?? previousName).trim();
    const renameContext = { id: String(contact._id), from: previousName, to: nextName };
    const renaming = isRename(previousName, nextName);
    const wantsLinked = req.body.updateLinkedRecords;
    if (renaming && wantsLinked !== true && wantsLinked !== false) {
      const preview = await runMasterRename('contact', renameContext, { dryRun: true });
      if (preview.total) {
        throw new AppError(
          `${preview.total} other record${preview.total === 1 ? '' : 's'} still show "${previousName}". Choose whether to update them too.`,
          409,
          'LINKED_RECORDS_CONFIRM',
          { linkedRecords: renameSummary(preview), from: previousName, to: nextName },
        );
      }
    }

    assignPreservingExisting(contact, payload, clearKeys.length ? { clearKeys } : undefined);
    applyPersonalDetails(contact, req.body);
    contact.updatedBy = req.user._id;
    let renameResult = null;
    if (renaming && wantsLinked !== false) {
      renameResult = await renameMasterWithLinks({
        kind: 'contact',
        masterId: contact._id,
        context: renameContext,
        actor: { id: req.user._id, email: req.user.email },
        req,
        saveMaster: () => contact.save(),
      });
    } else {
      await contact.save();
    }
    const linked = renameSummary(renameResult);
    res.json({ data: withSignedContactKyc(contact), ...(linked?.total || linked?.failed ? { meta: { renamePropagation: linked } } : {}) });
  })
);

function auditWorker(req, action, providerId, before, after, reason) {
  return writeAudit({
    actorId: req.user._id,
    actorEmail: req.user.email,
    action,
    entityType: 'Contact',
    entityId: providerId,
    before,
    after,
    requestId: req.requestId,
    ...(reason ? { reason } : {}),
  });
}

/** Add, correct or remove one person who works through a provider; the others are untouched. */
router.post(
  '/:id/workers',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  asyncHandler(async (req, res) => {
    const { worker, restored } = await addWorker(req.params.id, req.body || {}, req.user._id);
    await auditWorker(req, 'CONTACT.WORKER_ADD', req.params.id, null, worker);
    res.status(201).json({ data: { _id: workerRowId(req.params.id, worker), workerId: workerIdOf(worker), ...worker }, meta: { restored } });
  })
);

router.patch(
  '/:id/workers/:workerId',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  asyncHandler(async (req, res) => {
    const { worker, before } = await updateWorker(req.params.id, req.params.workerId, req.body || {}, req.user._id);
    await auditWorker(req, 'CONTACT.WORKER_UPDATE', req.params.id, before, worker);
    res.json({ data: { _id: workerRowId(req.params.id, worker), workerId: workerIdOf(worker), ...worker } });
  })
);

router.get(
  '/:id/workers/:workerId/deletion-check',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    res.json({ data: await workerDeletionCheck(req.params.id, req.params.workerId) });
  })
);

router.post(
  '/:id/workers/:workerId/delete',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const reason = requireDeletionReason(req);
    const { employee } = await removeWorker(req.params.id, req.params.workerId, {
      actor: req.user, reason, requestId: req.requestId,
    });
    await auditWorker(req, 'CONTACT.WORKER_REMOVE', req.params.id, employee, null, reason);
    res.json({ data: { ok: true } });
  })
);

router.post(
  '/:id/kyc-document',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  kycUpload.single('file'),
  ensureUploadCommit(),
  requireSafeUploads({ allowedExt: CONTACT_KYC_ACCEPT_EXTENSIONS }),
  asyncHandler(async (req, res) => {
    const docType = String(req.body?.docType || '').trim();
    const field = KYC_DOC_TYPES[docType];
    const isEmployeeEdu = docType === 'employee_educational_qualification';
    if (!field && !isEmployeeEdu) {
      throw new AppError(
        `docType must be one of: ${KYC_DOC_TYPE_LIST}`,
        400,
        'VALIDATION_ERROR',
      );
    }
    if (!req.file) throw new AppError('Select a file to upload', 400, 'VALIDATION_ERROR');

    let contact = await Contact.findOne({ _id: req.params.id, isDeleted: false });
    if (!contact) throw new AppError('Contact not found', 404, 'NOT_FOUND');
    if (contact.contactCategory === 'Client') {
      throw new AppError('KYC documents are not applicable for Client contacts', 400, 'VALIDATION_ERROR');
    }

    let before = contact.toObject();
    // Finalize (image→webp / dedupe) BEFORE persisting the URL — ensureUploadCommit
    // runs on res.json and would otherwise rename the file after we saved the old path.
    await finalizeRequestUploads(req);
    const objectKey = String(req.file.objectKey || toUploadObjectKey(req.file.path) || '').trim()
      || `contacts/${req.file.filename}`;
    const storedPath = publicUploadPath(objectKey) || `/uploads/contacts/${req.file.filename}`;

    let uploadedEmployeeId = '';
    if (isEmployeeEdu) {
      if (!isServiceProviderContact(contact)) {
        throw new AppError(
          'Employee documents can only be uploaded for Service Provider contacts',
          400,
          'VALIDATION_ERROR',
        );
      }
      const employeeId = String(req.body?.employeeId || '').trim();
      if (!employeeId) {
        throw new AppError('employeeId is required for employee document uploads', 400, 'VALIDATION_ERROR');
      }
      // Read the provider again: storing the file takes a moment and others may have saved meanwhile.
      await withProviderLock(contact._id, async () => {
        contact = await Contact.findOne({ _id: req.params.id, isDeleted: false });
        const idx = contact ? workerIndex(contact, employeeId) : -1;
        if (idx < 0) {
          throw new AppError('Employee not found on this Service Provider', 404, 'NOT_FOUND');
        }
        before = contact.toObject();
        contact.providerEmployees = contact.providerEmployees.map((row, i) => (
          i === idx ? { ...row, id: employeeId, educationalQualificationUrl: storedPath } : row
        ));
        contact.updatedBy = req.user._id;
        await contact.save();
      });
      uploadedEmployeeId = employeeId;
    } else {
      contact[field] = storedPath;
      contact.updatedBy = req.user._id;
      await contact.save();
    }

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'CONTACT.KYC_UPLOAD',
      entityType: 'Contact',
      entityId: contact._id,
      before,
      after: contact.toObject(),
      requestId: req.requestId,
    });

    // QIE post-upload verification — never blocks or rolls back a successful upload.
    if (EDUCATIONAL_QIE_DOC_TYPES.has(docType)) {
      void triggerEducationalQieAfterUpload({
        contactId: String(contact._id),
        employeeId: uploadedEmployeeId,
        docType,
        storedPath,
        objectKey,
        originalName: req.file.originalname,
        contentType: req.file.mimetype,
        actorId: req.user._id,
        actorEmail: req.user.email,
        requestId: req.requestId,
      });
    }

    res.json({ data: withSignedContactKyc(contact) });
  })
);

router.post(
  '/import',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  importRateLimiter,
  excelUpload.single('file'),
  asyncHandler(async (req, res) => {
    const mode = req.body.mode === 'DRY_RUN' ? 'DRY_RUN' : 'COMMIT';
    const { rows, fileName } = await loadCappedRowsFromUpload(req.file);
    const errors = [];
    const warnings = [];
    let created = 0;
    let updated = 0;
    let skipped = 0;
    let classificationPreserved = 0;
    const seenEmails = new Set();
    const seenPhones = new Set();
    const readWorkerPlace = createWorkerPlaceReader();

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 2;
      let payload;
      try {
        const fullName = cell(row, ['Full Name', 'Name', 'name']);
        const organizationRaw = cell(row, [
          'Organization Name',
          'Organization',
          'organization',
          'Org',
        ]);
        const categoryHint = cell(row, [
          'Contact Category',
          'ContactCategory',
          'contactCategory',
          'Category',
        ]);
        payload = normalizeContactPayload(
          {
            name: fullName,
            email: cell(row, ['Email ID', 'Email', 'email']),
            contactCategory: categoryHint,
            resourceType: cell(row, ['Association', 'Associated As', 'Resource Type', 'ResourceType', 'resourceType']),
            profession: cell(row, ['Profession / Role', 'Profession', 'profession']),
            // Client form requires Organization Name; sample correlates it from Full Name when omitted.
            organization:
              organizationRaw
              || (String(categoryHint || '').trim().toLowerCase() === 'client' ? fullName : ''),
            supplyCategory: cell(row, [
              'Supply Category',
              'SupplyCategory',
              'supplyCategory',
            ]),
            contact: cell(row, [
              'Contact Number',
              'Contact',
              'contact',
              'Mobile',
              'Phone',
            ]),
            city: cell(row, ['City / District', 'City', 'city']),
            state: cell(row, ['State', 'state']),
            address: cell(row, ['Street Address', 'Address', 'address']),
            pinCode: cell(row, ['PIN Code', 'Pin Code', 'pinCode', 'PIN']),
            panNumber: cell(row, ['PAN Number', 'PAN', 'panNumber']),
            aadhaarNumber: cell(row, [
              'Aadhaar Number',
              'Aadhaar',
              'aadhaarNumber',
              'Aadhar Number',
              'Aadhar',
            ]),
            upiId: cell(row, ['UPI ID', 'UPI', 'upiId', 'Upi Id']),
            ifscCode: cell(row, ['IFSC Code', 'IFSC', 'ifscCode']),
            bankName: cell(row, ['Bank Name', 'bankName']),
            accountNumber: cell(row, ['Account Number', 'accountNumber', 'Account']),
            // Legacy columns still accepted for older workbooks (not in current sample headers).
            campAmount: cell(row, ['Camp Amount', 'campAmount', 'CampAmount']),
          },
          { validate: true }
        );
        // Directory Record form: Individual/Full-Time never sit under a Service Provider agency.
        payload.serviceProviderContactId = null;

        const agencyCol = cell(row, [
          'Service Provider (agency)',
          'Service Provider',
          'serviceProvider',
          'ServiceProvider',
        ]);
        if (agencyCol) {
          errors.push({
            row: rowNum,
            field: 'Service Provider (agency)',
            message:
              'Individual / Full-Time contacts cannot be linked to a Service Provider via Excel. '
              + 'Create the Service Provider in the Directory Record form, then add employees under that agency.',
          });
          continue;
        }

        const importEmployee = normalizeImportEmployee({
          name: cell(row, ['Employee Full Name', 'Employee Name', 'employeeName']),
          mobile: cell(row, [
            'Employee Contact Number',
            'Employee Contact',
            'Employee Mobile',
            'employeeMobile',
          ]),
          profession: cell(row, [
            'Employee Profession / Role',
            'Employee Profession',
            'employeeProfession',
          ]),
        });
        const dateOfBirth = readImportDate(rawCell(row, 'Date of Birth'), 'Date of Birth');
        if (dateOfBirth) payload.dateOfBirth = dateOfBirth;
        if (importEmployee) {
          Object.assign(importEmployee, await readWorkerPlace({
            pinCode: cell(row, ['Employee PIN Code']),
            city: cell(row, ['Employee City']),
            state: cell(row, ['Employee State']),
          }));
          const born = readImportDate(rawCell(row, 'Employee Date of Birth'), 'Employee Date of Birth');
          if (born) importEmployee.dateOfBirth = born;
        }
        if (payload.contact && !isSinglePhone(payload.contact)) {
          errors.push({ row: rowNum, field: 'Contact Number', message: ONE_PHONE_MESSAGE });
          continue;
        }
        if (importEmployee?.mobile && !isMobileNumber(importEmployee.mobile)) {
          errors.push({
            row: rowNum,
            field: 'Employee Contact Number',
            message: 'Employee Contact Number must be 10 digits starting with 6, 7, 8 or 9',
          });
          continue;
        }
        if (importEmployee && !isServiceProviderContact(payload)) {
          errors.push({
            row: rowNum,
            field: 'Employee Full Name',
            message:
              'Employee Details columns apply only to Service Provider rows. '
              + 'Add employees under an existing Service Provider agency.',
          });
          continue;
        }
        await validateServiceProviderLink(payload);
        payload._importEmployee = importEmployee;
      } catch (err) {
        errors.push({ row: rowNum, field: 'import', message: err.message });
        continue;
      }

      const emailKey = payload.email;
      const phoneKey = normalizePhone(payload.contact);
      const importEmployee = payload._importEmployee || null;
      delete payload._importEmployee;

      // Same Service Provider may appear on multiple rows (one per employee). Allow that.
      const spEmployeeAppend = Boolean(importEmployee && isServiceProviderContact(payload));
      if (emailKey && seenEmails.has(emailKey) && !spEmployeeAppend) {
        errors.push({
          row: rowNum,
          field: 'Email ID',
          message: 'Duplicate email in this file',
        });
        continue;
      }
      if (phoneKey && seenPhones.has(phoneKey) && !spEmployeeAppend) {
        errors.push({
          row: rowNum,
          field: 'Contact Number',
          message: 'Duplicate phone number in this file',
        });
        continue;
      }
      if (emailKey) seenEmails.add(emailKey);
      if (phoneKey) seenPhones.add(phoneKey);

      try {
        if (mode === 'COMMIT') {
          const existing = await findContactByIdentity({
            email: payload.email,
            phone: payload.contact,
          });

          // Service Provider agencies must be created in the form first.
          if (isServiceProviderContact(payload) && !existing) {
            errors.push({
              row: rowNum,
              field: 'Association',
              message:
                'Service Provider agencies can only be created in the Directory Record form. '
                + 'After the agency exists, use Excel to add employees under it '
                + '(match the agency by Full Name / Email ID / Contact Number).',
            });
            continue;
          }
          if (
            isServiceProviderContact(payload)
            && existing
            && !isServiceProviderContact(existing)
          ) {
            errors.push({
              row: rowNum,
              field: 'Association',
              message:
                `Matched existing contact “${existing.name || existing.email || existing._id}” `
                + 'which is not a Service Provider agency. Create the agency in the form first.',
            });
            continue;
          }

          if (existing) {
            await assertContactIdentityAvailable({
              email: payload.email,
              phone: payload.contact,
              excludeId: existing._id,
            });
            // Never silently reclassify SP ↔ Individual (or clear roster) via import identity match.
            const { mergePayload, preservedClassification } = buildContactReuseMerge(
              existing,
              payload,
              { allowReclassify: false },
            );
            // Excel must not re-link Individual/Full-Time under an agency.
            delete mergePayload.serviceProviderContactId;
            assignPreservingExisting(existing, mergePayload);
            if (importEmployee && isServiceProviderContact(existing)) {
              mergeProviderEmployee(existing, importEmployee);
            }
            existing.updatedBy = req.user._id;
            await existing.save();
            updated += 1;
            if (preservedClassification.length && !(importEmployee && isServiceProviderContact(existing))) {
              classificationPreserved += 1;
              warnings.push({
                row: rowNum,
                field: preservedClassification.join(', '),
                message:
                  `Matched existing contact “${existing.name || existing.email || existing._id}” `
                  + `(${existing.contactCategory || '—'}/${existing.resourceType || '—'}). `
                  + 'Category, Association and employee roster were left unchanged; other fields were updated.',
                code: 'CLASSIFICATION_PRESERVED',
              });
            }
          } else {
            // Never create agency links or SP agencies through Excel.
            delete payload.serviceProviderContactId;
            delete payload.providerEmployees;
            const resolved = await resolveOrCreateContact(payload, req.user._id, {
              rejectClassificationConflict: false,
            });
            if (resolved.created) created += 1;
            else {
              updated += 1;
              if (resolved.preservedClassification?.length) {
                classificationPreserved += 1;
                warnings.push({
                  row: rowNum,
                  field: resolved.preservedClassification.join(', '),
                  message:
                    `Matched existing contact; classification preserved `
                    + `(${resolved.contact.contactCategory || '—'}/${resolved.contact.resourceType || '—'}).`,
                  code: 'CLASSIFICATION_PRESERVED',
                });
              }
            }
          }
        } else {
          // DRY_RUN: still validate SP-create rule without writing.
          if (isServiceProviderContact(payload)) {
            const existingSp = await findContactByIdentity({
              email: payload.email,
              phone: payload.contact,
            });
            if (!existingSp) {
              errors.push({
                row: rowNum,
                field: 'Association',
                message:
                  'Service Provider agencies can only be created in the Directory Record form. '
                  + 'After the agency exists, use Excel to add employees under it.',
              });
              continue;
            }
          }
          skipped += 1;
        }
      } catch (err) {
        errors.push({ row: rowNum, field: 'import', message: err.message });
      }
      rows[i] = null;
    }

    if (mode === 'COMMIT') {
      await writeAudit({
        actorId: req.user._id,
        actorEmail: req.user.email,
        action: 'CONTACT.IMPORT',
        entityType: 'Contact',
        after: {
          created,
          updated,
          errors: errors.length,
          classificationPreserved,
          fileName,
        },
        requestId: req.requestId,
      });
    }

    let errorReport = null;
    if (errors.length) {
      errorReport = await notifyImportFailures({
        userId: req.user._id,
        importType: `CONTACT_${mode}`,
        sourceFileName: fileName,
        totalRows: rows.length,
        successRows: mode === 'DRY_RUN' ? rows.length - errors.length : created + updated,
        errors,
        entityType: 'Contact',
      });
    }

    res.json({
      data: {
        mode,
        totalRows: rows.length,
        created,
        updated,
        classificationPreserved,
        validated: mode === 'DRY_RUN' ? rows.length - errors.length : created + updated,
        errorRows: errors.length,
        errors: errors.slice(0, 200),
        warnings: warnings.slice(0, 200),
        errorReport: errorReport
          ? {
              fileName: errorReport.fileName,
              downloadPath: errorReport.downloadPath,
              notificationId: errorReport.notificationId,
            }
          : null,
      },
    });
  })
);

function describeGroups(groups) {
  return groups.map((g) => `${g.label} (${g.count})`).join('; ');
}

async function softDeleteContact(req, res) {
  const contact = await Contact.findOne({ _id: req.params.id, isDeleted: false });
  if (!contact) throw new AppError('Contact not found', 404, 'NOT_FOUND');

  const check = await contactDeletionCheck(contact);
  if (check.blockers.length) {
    throw new AppError(
      `This contact can't be deleted yet: ${describeGroups(check.blockers)}. Settle these first.`,
      409,
      'CONTACT_DELETE_BLOCKED',
      check,
    );
  }
  const confirmed = [true, 'true', '1', 1].includes(req.body?.confirmWarnings ?? req.query?.confirmWarnings);
  if (check.warnings.length && !confirmed) {
    throw new AppError(
      `Confirm before deleting: ${describeGroups(check.warnings)}.`,
      409,
      'CONTACT_DELETE_CONFIRM_REQUIRED',
      check,
    );
  }

  const before = contact.toObject();
  const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
  await commitUserSoftDeletion({
    req,
    collection: 'contacts',
    doc: contact,
    before,
    module: 'contacts',
    entityType: 'Contact',
    action: 'CONTACT.DELETE',
  });

  res.json({ data: { ok: true, id: contact._id } });
}

/** Super Admin: bring back a soft-deleted contact with all its documents and links. */
router.post(
  '/:id/restore',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const contact = await Contact.findOne({ _id: req.params.id, isDeleted: true });
    if (!contact) throw new AppError('Deleted contact not found', 404, 'NOT_FOUND');

    const phone = normalizePhone(contact.contact || contact.mobile || '');
    const email = String(contact.email || '').trim().toLowerCase();
    const pan = String(contact.panNumber || '').trim().toUpperCase();
    if (phone || email || pan) {
      const active = await Contact.find({ isDeleted: false });
      const clash = active.find((row) =>
        (phone && normalizePhone(row.contact || row.mobile || '') === phone)
        || (email && String(row.email || '').trim().toLowerCase() === email)
        || (pan && String(row.panNumber || '').trim().toUpperCase() === pan));
      if (clash) {
        throw new AppError(
          `An active contact already has the same phone, email or PAN: ${clash.name || clash._id}. Merge or remove that record before restoring.`,
          409,
          'CONTACT_RESTORE_DUPLICATE',
          { duplicateId: String(clash._id), duplicateName: clash.name || '' },
        );
      }
    }

    const before = contact.toObject();
    const at = new Date().toISOString();
    contact.isDeleted = false;
    contact.deletedAt = null;
    contact.deletedBy = null;
    contact.deletionReason = '';
    contact.restoredAt = at;
    contact.restoredBy = req.user?._id != null ? String(req.user._id) : null;
    contact.updatedAt = at;
    await contact.save({ clearKeys: ['deletedAt', 'deletedBy', 'deletionReason'] });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'CONTACT.RESTORE',
      entityType: 'Contact',
      entityId: contact._id,
      before,
      after: contact.toObject(),
      requestId: req.requestId,
      source: 'UI',
    });
    res.json({ data: { ok: true, id: contact._id, name: contact.name || '' } });
  })
);

// Prefer POST /:id/delete — some hosts/proxies do not forward DELETE reliably.
router.post(
  '/:id/delete',
  requireDeleteAccess,
  asyncHandler(softDeleteContact)
);

router.delete(
  '/:id',
  requireDeleteAccess,
  asyncHandler(softDeleteContact)
);

export default router;
