import { Router } from 'express';
import { authenticate, requirePermission, requireAdmin, requireDeleteAccess } from '../../middleware/auth.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { PERMISSIONS } from '../../config/constants.js';
import { writeAudit } from '../../utils/audit.js';
import { escapeRegex } from '../../utils/escapeRegex.js';
import { assignPreservingExisting } from '../../store/dataIntegrity.js';
import { FormMaster, normalizeFormPayload } from './form.model.js';
import {
  FORM_CATEGORIES,
  FORM_FIELD_FORMATS,
  FORM_FIELD_TYPES,
  FORM_FIELD_WIDTHS,
  FORM_SHOW_OPERATORS,
  HCW_ACTIVITY_TEMPLATE,
  PUBLIC_CAMP_REQUEST_TEMPLATE,
} from './form.constants.js';
import { TEST_FORM_TEMPLATES } from './testFormTemplates.js';
import { compilePattern, DEFAULT_FORM_SETTINGS, defaultFormSettingsForCategory } from './formFieldRuntime.js';
import { CampOpsClientMaster } from '../campOps/campOps.model.js';

/** Live programmes that use this form as their Request or Activity form. */
async function linkedPrograms(formId) {
  const id = String(formId);
  const rows = await CampOpsClientMaster.find({
    isDeleted: false,
    $or: [{ formMasterId: id }, { activityFormMasterId: id }],
  });
  return rows.map((row) => `${row.clientName || 'Client'} – ${row.programName || ''} / ${row.campName || ''}`);
}

function assertNotLinked(names, verb) {
  if (!names.length) return;
  const shown = names.slice(0, 5).join('; ');
  const more = names.length > 5 ? ` and ${names.length - 5} more` : '';
  throw new AppError(
    `This form is linked to ${names.length} programme${names.length === 1 ? '' : 's'} (${shown}${more}). Choose another form for ${names.length === 1 ? 'it' : 'them'} in Client Master before you ${verb} it.`,
    409,
    'FORM_IN_USE',
    { programs: names },
  );
}

function assertPatternsValid(fields = []) {
  for (const field of fields) {
    if (field.min != null && field.max != null && Number(field.min) > Number(field.max)) {
      throw new AppError(`${field.label}: the lowest allowed value is above the highest`, 400, 'VALIDATION_ERROR');
    }
    const compiled = compilePattern(field.pattern);
    if (!compiled.ok) {
      throw new AppError(`Invalid pattern on “${field.label}”: ${compiled.error}`, 400, 'VALIDATION_ERROR');
    }
  }
}

const router = Router();
router.use(authenticate);

const canReadForms = requirePermission(
  PERMISSIONS.AGREEMENTS_READ,
  PERMISSIONS.AGREEMENTS_WRITE,
  PERMISSIONS.MASTERS_READ,
  PERMISSIONS.MASTERS_PEOPLE_READ,
  PERMISSIONS.MASTERS_PEOPLE_WRITE,
  PERMISSIONS.CAMPS_READ,
  PERMISSIONS.CAMPS_REQUEST,
);
router.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  return canReadForms(req, res, next);
});

router.get(
  '/meta',
  asyncHandler(async (_req, res) => {
    res.json({
      data: {
        categories: FORM_CATEGORIES,
        fieldTypes: FORM_FIELD_TYPES,
        fieldWidths: FORM_FIELD_WIDTHS,
        fieldFormats: FORM_FIELD_FORMATS,
        showOperators: FORM_SHOW_OPERATORS,
        testTemplates: TEST_FORM_TEMPLATES,
        templates: [PUBLIC_CAMP_REQUEST_TEMPLATE, HCW_ACTIVITY_TEMPLATE],
      },
    });
  }),
);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query, { maxLimit: 500 });
    const filter = { isDeleted: false };
    if (req.query.active !== 'false') filter.isActive = true;
    if (req.query.all === 'true') delete filter.isActive;
    if (req.query.category) filter.category = String(req.query.category).trim().toUpperCase();
    if (req.query.q) {
      const q = escapeRegex(String(req.query.q));
      filter.$or = [
        { name: new RegExp(q, 'i') },
        { code: new RegExp(q, 'i') },
        { description: new RegExp(q, 'i') },
        { category: new RegExp(q, 'i') },
      ];
    }

    const [data, total] = await Promise.all([
      FormMaster.find(filter).sort(sort || 'category name').skip(skip).limit(limit),
      FormMaster.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  }),
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const row = await FormMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Form format not found', 404);
    res.json({ data: row });
  }),
);

router.post(
  '/',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  asyncHandler(async (req, res) => {
    const payload = normalizeFormPayload(req.body);
    if (!payload.name) throw new AppError('Form name is required', 400, 'VALIDATION_ERROR');
    if (!payload.code) throw new AppError('Form code is required', 400, 'VALIDATION_ERROR');
    if (!payload.fields.length) {
      throw new AppError('Add at least one field to the form format', 400, 'VALIDATION_ERROR');
    }
    assertPatternsValid(payload.fields);

    const duplicate = await FormMaster.findOne({
      code: payload.code,
      isDeleted: false,
    });
    if (duplicate) {
      throw new AppError(`Form code ${payload.code} already exists`, 400, 'DUPLICATE');
    }

    const row = await FormMaster.create({
      ...payload,
      createdBy: req.user._id,
      updatedBy: req.user._id,
    });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FORM_MASTER.CREATE',
      entityType: 'FormMaster',
      entityId: row._id,
      after: { name: row.name, code: row.code, category: row.category, fieldCount: row.fields?.length || 0 },
      requestId: req.requestId,
    });

    res.status(201).json({ data: row });
  }),
);

router.patch(
  '/:id',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  asyncHandler(async (req, res) => {
    const row = await FormMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Form format not found', 404);

    const payload = normalizeFormPayload({ ...row, ...req.body });
    if (!payload.name) throw new AppError('Form name is required', 400, 'VALIDATION_ERROR');
    if (!payload.code) throw new AppError('Form code is required', 400, 'VALIDATION_ERROR');
    if (!payload.fields.length) {
      throw new AppError('Add at least one field to the form format', 400, 'VALIDATION_ERROR');
    }
    assertPatternsValid(payload.fields);

    if (payload.code !== row.code) {
      const duplicate = await FormMaster.findOne({
        code: payload.code,
        isDeleted: false,
        _id: { $ne: row._id },
      });
      if (duplicate) {
        throw new AppError(`Form code ${payload.code} already exists`, 400, 'DUPLICATE');
      }
    }

    if (row.isActive !== false && payload.isActive === false) {
      assertNotLinked(await linkedPrograms(row._id), 'switch off');
    }
    // A description sent blank is a deliberate clear.
    const clearKeys = req.body.description !== undefined && !payload.description ? ['description'] : [];
    assignPreservingExisting(row, payload, clearKeys.length ? { clearKeys } : undefined);
    row.updatedBy = req.user._id;
    await row.save(clearKeys.length ? { clearKeys } : undefined);

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FORM_MASTER.UPDATE',
      entityType: 'FormMaster',
      entityId: row._id,
      after: {
        name: row.name,
        code: row.code,
        category: row.category,
        isActive: row.isActive,
        fieldCount: row.fields?.length || 0,
      },
      requestId: req.requestId,
    });

    res.json({ data: row });
  }),
);

router.delete(
  '/:id',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await FormMaster.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Form format not found', 404);
    assertNotLinked(await linkedPrograms(row._id), 'delete');
    const before = row.toObject ? row.toObject() : { ...row };
    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'form_masters',
      doc: row,
      before,
      module: 'forms',
      entityType: 'FormMaster',
      action: 'FORM_MASTER.DELETE',
    });

    res.json({ data: { ok: true } });
  }),
);

export default router;
