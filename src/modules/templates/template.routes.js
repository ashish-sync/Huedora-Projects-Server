import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { authenticate, requirePermission, requirePermissionOrSuperAdmin, requireDeleteAccess } from '../../middleware/auth.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { applyTextSearch } from '../../utils/textSearch.js';
import { PERMISSIONS } from '../../config/constants.js';
import { env } from '../../config/env.js';
import { DocumentTemplate } from './template.model.js';
import { SignatureMaster } from '../signatures/signature.model.js';
import { writeAudit } from '../../utils/audit.js';
import {
  analyzeDocx,
  extractPlaceholdersFromText,
  fillDocxBuffer,
  fillTextPlaceholders,
  validatePlaceholderValue,
  writeBuffer,
  writeBufferPersisted,
  ensureDir,
  readDocxBuffer,
  repackDocxDocumentXml,
} from './docxPlaceholders.js';
import { rewriteServiceAgreementLineTableXml, mergeLineValuesIntoPlaceholders } from './serviceAgreementLineTable.js';
import { buildTemplatePdf } from './buildTemplatePdf.js';
import { convertDocxBufferToPdf } from './docxToPdf.js';
import { PdfEngineUnavailableError } from './pdfEngineErrors.js';
import { previewStore } from './previewStore.js';
import { sendExcel, sendCsv } from '../../utils/excelExport.js';
import { cellValue, excelUpload, sampleCsvFilename } from '../../utils/masterExcel.js';
import { importRateLimiter } from '../../middleware/importRateLimit.js';
import { executeUploadedImport } from '../imports/streaming/runStreamingImport.js';
import { uploadDir } from '../../config/paths.js';
import { rejectUnsafeUploadedFiles } from '../../utils/rejectUnsafeUpload.js';
import { ensureLocalUpload, pipeUploadToResponse } from '../../storage/serveUpload.js';
import { buildStoredUploadFileName } from '../../storage/uploadKeys.js';
import {
  DEFAULT_DOCUMENT_TYPE,
  DOCUMENT_TYPES,
  normalizeDocumentType,
  resolveTemplateDocumentType,
  shouldStampAgreementSignatureFooter,
} from './documentTypes.js';
import { applySystemPlaceholderDefaults } from './systemPlaceholders.js';

const templateRoot = uploadDir('templates');

function requireDocumentType(value, field = 'documentType') {
  const normalized = normalizeDocumentType(value);
  if (!normalized) {
    throw new AppError(
      `${field} must be one of: ${DOCUMENT_TYPES.join(', ')}`,
      400,
      'VALIDATION_ERROR'
    );
  }
  return normalized;
}
const previewRoot = uploadDir('previews');
ensureDir(templateRoot);
ensureDir(previewRoot);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.uploadMaxBytes },
});

function contentDisposition(filename, { attachment = false } = {}) {
  const safe = String(filename || 'preview')
    .replace(/[\\/:*?"<>|&]+/g, '-')
    .replace(/["\r\n]+/g, '')
    .replace(/\s+/g, ' ')
    .trim() || 'preview';
  const ascii = safe.replace(/[^\x20-\x7E]+/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()]/g, escape);
  const kind = attachment ? 'attachment' : 'inline';
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function contentDispositionInline(filename) {
  return contentDisposition(filename, { attachment: false });
}

function previewFileBase(entry, fallback = 'preview') {
  return (
    String(entry?.title || fallback)
      .replace(/[\\/:*?"<>|&]+/g, '-')
      .replace(/\s+/g, ' ')
      .trim() || fallback
  );
}

function sendPreviewPdf(req, res) {
  const entry = previewStore.get(req.params.token);
  if (!entry || entry.expires < Date.now()) {
    throw new AppError('Preview expired. Fill placeholders again.', 404, 'PREVIEW_EXPIRED');
  }
  if (!fs.existsSync(entry.pdfPath)) throw new AppError('Preview file missing', 404);
  const fromPath = String(req.params.fileBase || '')
    .replace(/\.pdf$/i, '')
    .trim();
  const base = fromPath || previewFileBase(entry);
  const asDownload = String(req.query.download || '') === '1';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', contentDisposition(`${base}.pdf`, { attachment: asDownload }));
  if (entry.pdfEngine) res.setHeader('X-PDF-Engine', entry.pdfEngine);
  res.setHeader('Cache-Control', 'private, no-store');
  fs.createReadStream(entry.pdfPath).pipe(res);
}

function sendPreviewDocx(req, res) {
  const entry = previewStore.get(req.params.token);
  if (!entry || entry.expires < Date.now()) {
    throw new AppError('Preview expired. Fill placeholders again.', 404, 'PREVIEW_EXPIRED');
  }
  if (!entry.filledDocxKey) throw new AppError('Filled Word file not available', 404);
  const full = path.join(previewRoot, entry.filledDocxKey);
  if (!fs.existsSync(full)) throw new AppError('Filled Word file missing', 404);
  const fromPath = String(req.params.fileBase || '')
    .replace(/\.docx$/i, '')
    .trim();
  const base = fromPath || previewFileBase(entry, 'preview-filled');
  const asDownload = String(req.query.download || '') === '1';
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  res.setHeader('Content-Disposition', contentDisposition(`${base}.docx`, { attachment: asDownload }));
  res.setHeader('Cache-Control', 'private, no-store');
  fs.createReadStream(full).pipe(res);
}

function sendNativePdf(res, converted, filename = 'preview.pdf') {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', contentDispositionInline(filename));
  res.setHeader('X-PDF-Engine', converted.engine);
  res.send(converted.buffer);
}

function invalidatePrintPreviewCache(docxPath) {
  try {
    fs.unlinkSync(`${docxPath}.print.pdf`);
  } catch {
    /* no cache */
  }
}

async function docxBufferForNativePdf(buffer) {
  const { xml } = await readDocxBuffer(buffer);
  const nextXml = rewriteServiceAgreementLineTableXml(xml);
  if (nextXml === xml) return buffer;
  return repackDocxDocumentXml(buffer, nextXml);
}

/** Checks an uploaded template is a safe Word file. */
async function requireWordUpload(file) {
  if (!file) throw new AppError('Word file required (.docx)', 400, 'VALIDATION_ERROR');
  await rejectUnsafeUploadedFiles(file, { allowedExt: ['.docx'], maxBytes: env.uploadMaxBytes });
  const isDocx =
    path.extname(file.originalname).toLowerCase() === '.docx' ||
    file.mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (!isDocx) throw new AppError('Please upload a Word (.docx) file only', 400, 'INVALID_FILE');
}

/** Reads the Word file's text and fields, stores it, and returns the matching template values. */
async function storeWordTemplate(file) {
  const analysis = await analyzeDocx(file.buffer);
  const storageKey = buildStoredUploadFileName(file.originalname);
  const storedPath = path.join(templateRoot, storageKey);
  await writeBufferPersisted(storedPath, file.buffer, { contentType: file.mimetype });
  invalidatePrintPreviewCache(storedPath);
  return {
    bodyHtml: analysis.plain,
    sourceType: 'DOCX',
    originalFileName: file.originalname,
    storageKey,
    contentType: file.mimetype,
    placeholders: analysis.placeholders,
    repeatableTables: analysis.repeatableTables || [],
  };
}

async function defaultSignatureValues(rawId) {
  const id = String(rawId || '').trim();
  if (!id) return { defaultSenderSignatureId: null, defaultSenderSignature: null };
  const master = await SignatureMaster.findOne({ _id: id, isDeleted: false, isActive: true });
  if (!master) throw new AppError('Default signature not found', 404);
  return {
    defaultSenderSignatureId: master._id,
    defaultSenderSignature: {
      name: master.name,
      roleLabel: master.roleLabel,
      signatureType: master.signatureType,
      signatureData: master.signatureData,
    },
  };
}

const signingTypeOf = (value) =>
  (String(value || '').toUpperCase() === 'NON_SIGNING' ? 'NON_SIGNING' : 'SIGNING');

const autoDescription = (signingType, documentType) =>
  `${signingType === 'SIGNING' ? 'Signing' : 'Non-signing'} · ${documentType}`;

const router = Router();

// Token-gated preview files — public so iframe/PDF viewers get Content-Disposition filenames
// (blob: URLs always download as a UUID in Chrome).
router.get('/preview/:token/:fileBase.pdf', asyncHandler(async (req, res) => sendPreviewPdf(req, res)));
router.get('/preview/:token.pdf', asyncHandler(async (req, res) => sendPreviewPdf(req, res)));
router.get('/preview/:token/:fileBase.docx', asyncHandler(async (req, res) => sendPreviewDocx(req, res)));
router.get('/preview/:token.docx', asyncHandler(async (req, res) => sendPreviewDocx(req, res)));

router.use(authenticate);

const canReadTemplates = requirePermission(
  PERMISSIONS.AGREEMENTS_READ,
  PERMISSIONS.AGREEMENTS_WRITE,
  PERMISSIONS.MASTERS_PEOPLE_READ,
  PERMISSIONS.MASTERS_PEOPLE_WRITE
);
router.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  return canReadTemplates(req, res, next);
});

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = { isDeleted: false };
    if (req.query.all !== 'true') filter.isActive = true;
    if (req.query.category) filter.category = req.query.category;
    if (req.query.agreementType) filter.agreementType = req.query.agreementType;
    if (req.query.q) {
      applyTextSearch(filter, req.query.q, ['name', 'description']);
    }
    const [data, total] = await Promise.all([
      DocumentTemplate.find(filter).sort(sort || 'name').skip(skip).limit(limit),
      DocumentTemplate.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  })
);

router.get(
  '/export',
  asyncHandler(async (_req, res) => {
    const rows = await DocumentTemplate.find({ isDeleted: false }).sort('name');
    sendExcel(
      res,
      'Document_Master.xlsx',
      [
        'Name of the template',
        'Document type',
        'Signing',
        'Active',
        'Description',
        'File Name',
        'Placeholders',
      ],
      rows.map((t) => [
        t.name,
        t.documentType || t.agreementType || '',
        t.category,
        t.agreementType,
        t.signingType || 'SIGNING',
        t.isActive === false ? 'No' : 'Yes',
        t.description,
        t.originalFileName || '',
        Array.isArray(t.placeholders)
          ? t.placeholders.map((p) => (typeof p === 'string' ? p : p.key || p.label || '')).filter(Boolean).join(', ')
          : '',
      ]),
      { sheetName: 'Document Master' }
    );
  })
);

import { TEMPLATE_HEADERS, TEMPLATE_SAMPLE_ROWS } from './template.excel.js';

router.get(
  '/sample',
  asyncHandler(async (_req, res) => {
    sendCsv(
      res,
      sampleCsvFilename('Document_Master'),
      TEMPLATE_HEADERS,
      TEMPLATE_SAMPLE_ROWS
    );
  })
);

router.post(
  '/import',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  importRateLimiter,
  excelUpload.single('file'),
  asyncHandler(async (req, res) => {
    const { job, summary } = await executeUploadedImport({
      file: req.file,
      userId: req.user?._id,
      importType: 'DocumentTemplate',
      processRow: async ({ record: row }) => {
        const name = cellValue(row, ['Name of the template', 'Name', 'name']);
        if (!name) return { skipped: true };
        const documentType = resolveTemplateDocumentType({
          documentType: cellValue(row, ['Document type', 'Document Type', 'documentType']),
          agreementType: cellValue(row, ['Agreement type', 'agreementType']),
          fallback: DEFAULT_DOCUMENT_TYPE,
        });
        const signingRaw = cellValue(row, ['Signing', 'Signing Mode', 'signingType']).toUpperCase();
        const signingType = signingRaw.includes('NON') ? 'NON_SIGNING' : 'SIGNING';
        const bodyHtml = `Document: ${name}\n\nEdit this template body and add placeholders as needed.`;
        await DocumentTemplate.create({
          name,
          category: 'AGREEMENT',
          agreementType: documentType,
          documentType,
          signingType,
          description: '',
          bodyHtml,
          sourceType: 'TEXT',
          placeholders: extractPlaceholdersFromText(bodyHtml),
          isActive: !['no', 'false', '0', 'inactive'].includes(
            cellValue(row, ['Active', 'isActive']).toLowerCase()
          ),
          createdBy: req.user._id,
        });
        return { ok: true };
      },
    });

    res.json({
      data: {
        jobId: job?._id,
        status: job?.status,
        percent: job?.percent ?? 100,
        totalRows: summary.totalRows,
        created: summary.created,
        updated: 0,
        errorRows: summary.errorRows,
        errors: summary.errors,
      },
    });
  })
);

router.get(
  '/preview-meta/:token',
  asyncHandler(async (req, res) => {
    const entry = previewStore.get(req.params.token);
    if (!entry || entry.expires < Date.now()) {
      throw new AppError('Preview expired', 404, 'PREVIEW_EXPIRED');
    }
    const base = previewFileBase(entry);
    const fileSeg = encodeURIComponent(base);
    res.json({
      data: {
        filledText: entry.filledText,
        values: entry.values,
        templateId: entry.templateId,
        title: entry.title,
        previewUrl: `/api/v1/templates/preview/${req.params.token}/${fileSeg}.pdf`,
        filledDocxUrl: entry.filledDocxKey
          ? `/api/v1/templates/preview/${req.params.token}/${fileSeg}.docx`
          : null,
        filledDocxKey: entry.filledDocxKey,
        pdfEngine: entry.pdfEngine || 'pdfkit',
      },
    });
  })
);

router.post(
  '/render-pdf',
  requirePermission(PERMISSIONS.AGREEMENTS_WRITE, PERMISSIONS.MASTERS_PEOPLE_WRITE),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new AppError('Word file required (.docx)', 400, 'VALIDATION_ERROR');
    await rejectUnsafeUploadedFiles(req.file, {
      allowedExt: ['.docx'],
      maxBytes: env.uploadMaxBytes,
    });
    const ext = path.extname(req.file.originalname).toLowerCase();
    const isDocx =
      ext === '.docx' ||
      req.file.mimetype ===
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (!isDocx) {
      throw new AppError('Please upload a Word (.docx) file only', 400, 'INVALID_FILE');
    }
    const converted = await convertDocxBufferToPdf(await docxBufferForNativePdf(req.file.buffer));
    if (!converted?.buffer) {
      throw new AppError(
        'Word-faithful PDF preview needs Microsoft Word or LibreOffice on this computer.',
        503,
        'PDF_ENGINE_UNAVAILABLE'
      );
    }
    sendNativePdf(res, converted, 'upload-preview.pdf');
  })
);

router.get(
  '/:id/print-preview.pdf',
  asyncHandler(async (req, res) => {
    const tpl = await DocumentTemplate.findOne({ _id: req.params.id, isDeleted: false });
    if (!tpl?.storageKey) throw new AppError('No Word file on this template', 404);
    const full = await ensureLocalUpload(path.join(templateRoot, tpl.storageKey));

    const cachePath = `${full}.print.pdf`;
    try {
      const src = fs.statSync(full);
      const cache = fs.statSync(cachePath);
      if (cache.mtimeMs >= src.mtimeMs && cache.size > 64) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline; filename="template-preview.pdf"');
        res.setHeader('X-PDF-Engine', 'cached');
        fs.createReadStream(cachePath).pipe(res);
        return;
      }
    } catch {
      /* rebuild */
    }

    const converted = await convertDocxBufferToPdf(await docxBufferForNativePdf(fs.readFileSync(full)));
    if (!converted?.buffer) {
      throw new AppError(
        'Word-faithful PDF preview needs Microsoft Word or LibreOffice on this computer.',
        503,
        'PDF_ENGINE_UNAVAILABLE'
      );
    }
    try {
      fs.writeFileSync(cachePath, converted.buffer);
    } catch {
      /* cache is optional */
    }
    sendNativePdf(res, converted, 'template-preview.pdf');
  })
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const tpl = await DocumentTemplate.findOne({ _id: req.params.id, isDeleted: false });
    if (!tpl) throw new AppError('Template not found', 404);

    if (tpl.sourceType === 'DOCX' && tpl.storageKey) {
      try {
        const full = await ensureLocalUpload(path.join(templateRoot, tpl.storageKey));
        const analysis = await analyzeDocx(fs.readFileSync(full));
        tpl.repeatableTables = analysis.repeatableTables || [];
        if (Array.isArray(analysis.placeholders)) {
          tpl.placeholders = analysis.placeholders;
        }
        tpl.bodyHtml = analysis.plain || tpl.bodyHtml;
        await tpl.save();
      } catch {
        /* keep stored metadata */
      }
    }

    res.json({ data: tpl });
  })
);

router.get(
  '/:id/file',
  asyncHandler(async (req, res) => {
    const tpl = await DocumentTemplate.findOne({ _id: req.params.id, isDeleted: false });
    if (!tpl?.storageKey) throw new AppError('No Word file on this template', 404);
    const full = await ensureLocalUpload(path.join(templateRoot, tpl.storageKey));
    res.download(full, tpl.originalFileName || 'template.docx');
  })
);

router.post(
  '/',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  asyncHandler(async (req, res) => {
    if (!req.body.name) throw new AppError('name required', 400, 'VALIDATION_ERROR');
    const bodyHtml = req.body.bodyHtml || '';
    if (!bodyHtml) throw new AppError('bodyHtml required for text templates', 400, 'VALIDATION_ERROR');
    const placeholders = extractPlaceholdersFromText(bodyHtml);
    const rawType = req.body.documentType || req.body.agreementType;
    const type = rawType
      ? requireDocumentType(rawType)
      : DEFAULT_DOCUMENT_TYPE;
    const tpl = await DocumentTemplate.create({
      name: req.body.name,
      category: req.body.category || 'AGREEMENT',
      agreementType: type,
      documentType: type,
      description: req.body.description || '',
      bodyHtml,
      sourceType: 'TEXT',
      placeholders,
      isActive: true,
      createdBy: req.user._id,
    });
    res.status(201).json({ data: tpl });
  })
);

router.post(
  '/analyze',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new AppError('Word file required (.docx)', 400, 'VALIDATION_ERROR');
    await rejectUnsafeUploadedFiles(req.file, {
      allowedExt: ['.docx'],
      maxBytes: env.uploadMaxBytes,
    });
    const ext = path.extname(req.file.originalname).toLowerCase();
    const isDocx =
      ext === '.docx' ||
      req.file.mimetype ===
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

    if (!isDocx) {
      throw new AppError('Please upload a Word (.docx) file only', 400, 'INVALID_FILE');
    }

    const analysis = await analyzeDocx(req.file.buffer);
    res.json({
      data: {
        plain: analysis.plain,
        placeholders: analysis.placeholders,
        repeatableTables: analysis.repeatableTables || [],
        originalFileName: req.file.originalname,
        sizeBytes: req.file.size,
      },
    });
  })
);

router.post(
  '/upload',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    await requireWordUpload(req.file);
    if (!req.body.name || !String(req.body.name).trim()) {
      throw new AppError('Template name is required', 400, 'VALIDATION_ERROR');
    }

    const documentType = requireDocumentType(
      req.body.documentType || req.body.agreementType || DEFAULT_DOCUMENT_TYPE
    );
    const signingType = signingTypeOf(req.body.signingType);
    const name = String(req.body.name).trim();

    const signature = await defaultSignatureValues(req.body.defaultSenderSignatureId || req.body.defaultSignatureId);
    const word = await storeWordTemplate(req.file);

    const tpl = await DocumentTemplate.create({
      name,
      category: req.body.category || 'AGREEMENT',
      // DOC-01: keep agreementType === documentType (no LETTER/OTHER → LEASE coercion)
      agreementType: documentType,
      documentType,
      signingType,
      ...signature,
      description: req.body.description || autoDescription(signingType, documentType),
      ...word,
      isActive: true,
      createdBy: req.user._id,
    });

    res.status(201).json({ data: tpl });
  })
);

router.post(
  '/:id/fill-preview',
  requirePermission(PERMISSIONS.AGREEMENTS_WRITE, PERMISSIONS.MASTERS_PEOPLE_WRITE),
  asyncHandler(async (req, res) => {
    const tpl = await DocumentTemplate.findOne({ _id: req.params.id, isDeleted: false });
    if (!tpl) throw new AppError('Template not found', 404);

    const lineRows = req.body.lineRows && typeof req.body.lineRows === 'object' ? req.body.lineRows : {};
    let placeholders = tpl.placeholders || [];
    let repeatableTables = Array.isArray(tpl.repeatableTables) ? tpl.repeatableTables : [];

    if (tpl.sourceType === 'DOCX' && tpl.storageKey) {
      try {
        const fullPath = await ensureLocalUpload(path.join(templateRoot, tpl.storageKey));
        const analysis = await analyzeDocx(fs.readFileSync(fullPath));
        placeholders = analysis.placeholders || [];
        repeatableTables = analysis.repeatableTables || [];
        tpl.placeholders = placeholders;
        tpl.repeatableTables = repeatableTables;
        if (analysis.plain) tpl.bodyHtml = analysis.plain;
        await tpl.save();
      } catch {
        /* keep stored metadata when file unavailable */
      }
    } else if (!placeholders.length && tpl.bodyHtml) {
      placeholders = extractPlaceholdersFromText(tpl.bodyHtml);
      tpl.placeholders = placeholders;
      await tpl.save();
    }

    const values = applySystemPlaceholderDefaults(
      placeholders,
      mergeLineValuesIntoPlaceholders(
        req.body.values || {},
        placeholders,
        repeatableTables,
        lineRows
      )
    );
    const missing = placeholders.filter((p) => {
      const v = values[p.key] ?? values[p.label];
      return v == null || String(v).trim() === '';
    });
    if (missing.length) {
      throw new AppError(
        `Fill all placeholders: ${missing.map((m) => m.label).join(', ')}`,
        400,
        'PLACEHOLDERS_REQUIRED',
        missing
      );
    }

    const invalid = [];
    for (const p of placeholders) {
      const v = values[p.key] ?? values[p.label];
      const err = validatePlaceholderValue(p.type, v);
      if (err) invalid.push({ ...p, message: err });
    }

    for (const table of repeatableTables) {
      const rows = Array.isArray(lineRows[table.id]) ? lineRows[table.id] : [];
      const minRows = Number(table.minRows) > 0 ? Number(table.minRows) : 1;
      const maxRows = Number(table.maxRows) > 0 ? Number(table.maxRows) : 20;
      if (rows.length < minRows) {
        throw new AppError(
          `Add at least ${minRows} line item${minRows === 1 ? '' : 's'} for the item table`,
          400,
          'LINE_ROWS_REQUIRED'
        );
      }
      if (rows.length > maxRows) {
        throw new AppError(
          `At most ${maxRows} line items are allowed`,
          400,
          'LINE_ROWS_LIMIT'
        );
      }
      rows.forEach((row, rowIndex) => {
        for (const col of table.columns || []) {
          const v = row?.[col.key] ?? row?.[col.label];
          if (v == null || String(v).trim() === '') {
            invalid.push({
              ...col,
              key: `${table.id}.${rowIndex}.${col.key}`,
              label: `Row ${rowIndex + 1} · ${col.label}`,
              message: 'This field is required',
            });
            continue;
          }
          const err = validatePlaceholderValue(col.type, v);
          if (err) {
            invalid.push({
              ...col,
              key: `${table.id}.${rowIndex}.${col.key}`,
              label: `Row ${rowIndex + 1} · ${col.label}`,
              message: err,
            });
          }
        }
      });
    }

    if (invalid.length) {
      throw new AppError(
        invalid.map((i) => `${i.label}: ${i.message}`).join('; '),
        400,
        'PLACEHOLDER_INVALID',
        invalid
      );
    }

    let filledText = fillTextPlaceholders(tpl.bodyHtml || '', values, placeholders);
    let filledDocxKey = null;
    let filledDocxBuffer = null;
    let blocks = null;
    const title = req.body.title || tpl.name;
    const safeTitleBase = String(title || 'document')
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, ' ')
      .trim() || 'document';

    if (tpl.sourceType === 'DOCX' && tpl.storageKey) {
      const full = await ensureLocalUpload(path.join(templateRoot, tpl.storageKey));
      const buffer = fs.readFileSync(full);
      const filled = await fillDocxBuffer(buffer, values, {
        repeatableTables,
        lineRows,
        documentPlaceholders: placeholders,
      });
      filledText = filled.filledText;
      blocks = filled.blocks;
      filledDocxBuffer = filled.filledBuffer;
      filledDocxKey = buildStoredUploadFileName(`${safeTitleBase}.docx`, { purpose: 'filled' });
      await writeBufferPersisted(path.join(previewRoot, filledDocxKey), filled.filledBuffer);
    }

    const signingType =
      req.body.signingType === 'NON_SIGNING' || tpl.signingType === 'NON_SIGNING'
        ? 'NON_SIGNING'
        : 'SIGNING';
    const documentType = tpl.documentType || tpl.agreementType || '';
    let pdfBuffer;
    let pdfEngine;
    try {
      ({ buffer: pdfBuffer, engine: pdfEngine } = await buildTemplatePdf({
        title,
        filledDocxBuffer,
        filledText,
        blocks,
        pdfOptions: {
          signingType,
          documentType,
          showSignatures:
            signingType === 'SIGNING' && shouldStampAgreementSignatureFooter(documentType),
          senderSample: tpl.defaultSenderSignature?.name || 'Sender',
        },
        allowPdfKitFallback: true,
      }));
    } catch (err) {
      if (err instanceof PdfEngineUnavailableError) {
        throw new AppError(err.message, err.status, err.code);
      }
      throw err;
    }
    const token = uuid();
    const pdfName = `${token}.pdf`;
    const pdfPath = path.join(previewRoot, pdfName);
    writeBuffer(pdfPath, pdfBuffer);

    previewStore.set(token, {
      pdfPath,
      filledText,
      values,
      lineRows,
      templateId: tpl._id,
      filledDocxKey,
      title,
      signingType,
      pdfEngine,
      expires: Date.now() + 60 * 60 * 1000,
    });

    const fileSeg = encodeURIComponent(previewFileBase({ title }));
    res.json({
      data: {
        previewToken: token,
        previewUrl: `/api/v1/templates/preview/${token}/${fileSeg}.pdf`,
        filledDocxUrl: filledDocxKey
          ? `/api/v1/templates/preview/${token}/${fileSeg}.docx`
          : null,
        pdfEngine,
        filledText,
        placeholders,
        repeatableTables,
        values,
        lineRows,
        signingType,
      },
    });
  })
);

router.patch(
  '/:id',
  requirePermission(PERMISSIONS.MASTERS_PEOPLE_WRITE),
  upload.single('file'), // optional: replaces the Word file
  asyncHandler(async (req, res) => {
    const tpl = await DocumentTemplate.findOne({ _id: req.params.id, isDeleted: false });
    if (!tpl) throw new AppError('Template not found', 404);
    const before = tpl.toObject ? tpl.toObject() : { ...tpl };
    if (req.body.name !== undefined) {
      req.body.name = String(req.body.name).trim();
      if (!req.body.name) throw new AppError('Template name is required', 400, 'VALIDATION_ERROR');
    }
    if (req.file) await requireWordUpload(req.file);
    for (const key of ['name', 'description', 'bodyHtml', 'category', 'isActive']) {
      if (req.body[key] !== undefined) tpl[key] = req.body[key];
    }
    if (req.body.documentType !== undefined || req.body.agreementType !== undefined) {
      const type = requireDocumentType(
        req.body.documentType !== undefined ? req.body.documentType : req.body.agreementType
      );
      tpl.documentType = type;
      tpl.agreementType = type;
    }
    if (req.body.bodyHtml !== undefined && tpl.sourceType !== 'DOCX') {
      tpl.placeholders = extractPlaceholdersFromText(req.body.bodyHtml);
    }
    if (req.body.bodyHtml !== undefined) {
      tpl.placeholders = extractPlaceholdersFromText(req.body.bodyHtml);
      if (tpl.sourceType !== 'DOCX') tpl.sourceType = 'TEXT';
    }
    if (req.body.signingType !== undefined) tpl.signingType = signingTypeOf(req.body.signingType);
    const signatureId = req.body.defaultSenderSignatureId;
    // An unchanged signature is left alone, so a since-retired one does not block the edit.
    if (signatureId !== undefined && String(signatureId || '') !== String(tpl.defaultSenderSignatureId || '')) {
      Object.assign(tpl, await defaultSignatureValues(signatureId));
    }
    // Keep the automatic description in step; leave one somebody wrote.
    if (req.body.description === undefined && before.description === autoDescription(before.signingType, before.documentType)) {
      tpl.description = autoDescription(tpl.signingType, tpl.documentType);
    }
    if (req.file) Object.assign(tpl, await storeWordTemplate(req.file));
    await tpl.save({
      clearKeys: ['description', 'defaultSenderSignatureId', 'defaultSenderSignature', 'placeholders', 'repeatableTables'],
    });
    // The signature image and full text stay out of the log.
    const logged = ({ name, documentType, signingType, defaultSenderSignatureId, originalFileName, isActive }) => ({
      name, documentType, signingType, defaultSenderSignatureId, originalFileName, isActive,
    });
    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'DOCUMENT_TEMPLATE.UPDATE',
      module: 'templates',
      entityType: 'DocumentTemplate',
      entityId: tpl._id,
      before: logged(before),
      after: logged(tpl),
    });
    res.json({ data: tpl });
  })
);

async function softDeleteTemplate(req, res) {
  const tpl = await DocumentTemplate.findOne({ _id: req.params.id, isDeleted: false });
  if (!tpl) throw new AppError('Template not found', 404);
  const before = tpl.toObject ? tpl.toObject() : { ...tpl };
  const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
  await commitUserSoftDeletion({
    req,
    collection: 'document_templates',
    doc: tpl,
    before,
    module: 'templates',
    entityType: 'DocumentTemplate',
    action: 'DOCUMENT_TEMPLATE.DELETE',
  });

  res.json({ data: { ok: true, id: tpl._id } });
}

// Prefer POST /:id/delete — some hosts/proxies do not forward DELETE reliably.
router.post(
  '/:id/delete',
  requireDeleteAccess,
  asyncHandler(softDeleteTemplate)
);

router.delete(
  '/:id',
  requireDeleteAccess,
  asyncHandler(softDeleteTemplate)
);

export { previewStore, previewRoot, templateRoot };
export default router;
