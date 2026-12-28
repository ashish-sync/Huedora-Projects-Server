import { Router } from 'express';
import { authenticate, hasPermission, requirePermission, requireAdmin, requireDeleteAccess } from '../../middleware/auth.js';
import { asyncHandler, parsePagination, paginated, AppError } from '../../utils/helpers.js';
import { PERMISSIONS } from '../../config/constants.js';
import { writeAudit } from '../../utils/audit.js';
import { nextSequence } from '../../utils/counters.js';
import {
  EXPENSE_CATEGORIES,
  EXPENSE_STATUSES,
  INVOICE_STATUSES,
  PAYMENT_MODES,
} from './finance.constants.js';
import { DOCUMENT_NUMBER_STANDARDS } from './documentNumbering.js';
import { FinanceExpense, FinanceInvoice, FinanceCommercialDocument } from './finance.model.js';
import financeCommercialRoutes from './financeCommercial.routes.js';
import vendorBillRoutes from './vendorBill.routes.js';
import paymentLedgerRoutes, { panOptions } from './paymentLedger.routes.js';
import { recordSourcePayment } from './paymentLedger.service.js';
import {
  payoutDateRange,
  payoutQueuePage,
  reimbursementSource,
  vendorBillSource,
  withPayeeTaxDetails,
} from './payoutQueue.service.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import {
  campPayoutAmounts,
  campPayoutStatus,
  isCampPaymentComplete,
  campSnapshotPricing,
  computeLifecycleDerived,
  deriveFinanceSettlementStatus,
  normalizeFinancePaymentStatus,
  normalizePaymentSubmitStatus,
  FINANCE_PAYMENT_STATUSES,
} from '../campOps/campOps.lifecycle.js';
import {
  assertCampSubmittedToFinance,
  campFinanceBulkExportFilename,
  campFinanceExportFilename,
} from '../campOps/campFinanceExport.js';
import { sendExcel } from '../../utils/excelExport.js';
import { escapeRegex } from '../../utils/escapeRegex.js';
import {
  CAMP_FINANCE_EXPENSE_CATEGORY,
  CAMP_FINANCE_EXPENSE_SUB_CATEGORY,
} from '../campOps/campFinanceExpense.js';
import { enrichCampPayoutsWithPayee } from '../contacts/campPayoutPayee.js';
import { assertPayoutsFitOneFile, campPayoutExportHeaders, campPayoutExportRows, payoutQueueSheet } from './campPayoutExport.js';
import {
  applyReturnCampFromPayoutQueue,
  assertCanReturnCampFromPayoutQueue,
  canCorrectPaidCamp,
  CAMP_PAYOUT_RETURN_CLEAR_KEYS,
} from './campPayoutReturn.js';

const router = Router();
router.use(authenticate);

const canRead = requirePermission(PERMISSIONS.FINANCE_READ, PERMISSIONS.FINANCE_WRITE);
const canWrite = requirePermission(PERMISSIONS.FINANCE_WRITE);

router.use(financeCommercialRoutes);
router.use(vendorBillRoutes);
router.use(paymentLedgerRoutes);

function trimStr(v) {
  return v == null ? '' : String(v).trim();
}

function toAmount(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function financeIdempotencyKey(req) {
  return trimStr(req.body?.uniqueKey || req.get('Idempotency-Key') || req.get('X-Idempotency-Key'));
}

router.get(
  '/meta',
  canRead,
  asyncHandler(async (_req, res) => {
    const { buildFinanceMeta } = await import('./finance.meta.js');
    res.json({ data: buildFinanceMeta() });
  })
);

router.get(
  '/summary',
  canRead,
  asyncHandler(async (_req, res) => {
    const openExpenseStatuses = ['Draft', 'Submitted', 'Approved'];
    const draftLike = ['Draft', 'Uploaded'];
    const clientDraftLike = ['Draft', 'Uploaded', 'Submitted', 'Approved'];

    const commercialTypes = [
      'proforma',
      'purchase_order',
      'client_invoice',
      'credit_note',
      'delivery_challan',
      'bill_of_supply',
    ];

    const [expenseAgg, invoiceAgg, commercialAgg] = await Promise.all([
      FinanceExpense.aggregate([
        { $match: { isDeleted: false } },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            total: { $sum: { $ifNull: ['$amount', 0] } },
            open: {
              $sum: {
                $cond: [{ $in: ['$status', openExpenseStatuses] }, 1, 0],
              },
            },
          },
        },
      ]),
      FinanceInvoice.aggregate([
        { $match: { isDeleted: false } },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            total: { $sum: { $ifNull: ['$totalAmount', 0] } },
            open: {
              $sum: {
                $cond: [
                  {
                    $not: {
                      $in: [
                        { $toLower: { $ifNull: ['$status', ''] } },
                        ['paid', 'cancelled'],
                      ],
                    },
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ]),
      FinanceCommercialDocument.aggregate([
        {
          $match: {
            isDeleted: false,
            documentType: { $in: commercialTypes },
          },
        },
        {
          $group: {
            _id: { documentType: '$documentType', status: '$status' },
            count: { $sum: 1 },
            grandTotal: { $sum: { $ifNull: ['$grandTotal', 0] } },
          },
        },
      ]),
    ]);

    const expense = expenseAgg[0] || { count: 0, total: 0, open: 0 };
    const invoice = invoiceAgg[0] || { count: 0, total: 0, open: 0 };

    const roll = {
      proformaCount: 0,
      proformaTotal: 0,
      proformaDraft: 0,
      proformaIssued: 0,
      purchaseOrderCount: 0,
      purchaseOrderTotal: 0,
      purchaseOrderDraft: 0,
      purchaseOrderIssued: 0,
      clientInvoiceCount: 0,
      clientInvoiceTotal: 0,
      clientInvoiceDraft: 0,
      clientInvoiceIssued: 0,
      creditNoteCount: 0,
      creditNoteTotal: 0,
      deliveryChallanCount: 0,
      deliveryChallanTotal: 0,
      billOfSupplyCount: 0,
      billOfSupplyTotal: 0,
      commercialSubmitted: 0,
    };

    for (const row of commercialAgg || []) {
      const type = row?._id?.documentType || '';
      const status = row?._id?.status || '';
      const count = Number(row.count) || 0;
      const grandTotal = Number(row.grandTotal) || 0;
      if (status === 'Submitted') roll.commercialSubmitted += count;

      if (type === 'proforma') {
        roll.proformaCount += count;
        roll.proformaTotal += grandTotal;
        if (draftLike.includes(status)) roll.proformaDraft += count;
        if (status === 'Issued') roll.proformaIssued += count;
      } else if (type === 'purchase_order') {
        roll.purchaseOrderCount += count;
        roll.purchaseOrderTotal += grandTotal;
        if (draftLike.includes(status)) roll.purchaseOrderDraft += count;
        if (status === 'Issued') roll.purchaseOrderIssued += count;
      } else if (type === 'client_invoice') {
        roll.clientInvoiceCount += count;
        roll.clientInvoiceTotal += grandTotal;
        if (clientDraftLike.includes(status)) roll.clientInvoiceDraft += count;
        if (status === 'Issued') roll.clientInvoiceIssued += count;
      } else if (type === 'credit_note') {
        roll.creditNoteCount += count;
        roll.creditNoteTotal += grandTotal;
      } else if (type === 'delivery_challan') {
        roll.deliveryChallanCount += count;
        roll.deliveryChallanTotal += grandTotal;
      } else if (type === 'bill_of_supply') {
        roll.billOfSupplyCount += count;
        roll.billOfSupplyTotal += grandTotal;
      }
    }

    res.json({
      data: {
        expenseCount: Number(expense.count) || 0,
        expenseTotal: Number(expense.total) || 0,
        expenseOpen: Number(expense.open) || 0,
        invoiceCount: Number(invoice.count) || 0,
        invoiceTotal: Number(invoice.total) || 0,
        invoiceOpen: Number(invoice.open) || 0,
        ...roll,
      },
    });
  })
);

router.get(
  '/expenses',
  canRead,
  asyncHandler(async (req, res) => {
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = { isDeleted: false };
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.category) filter.category = String(req.query.category);
    if (req.query.q) {
      const re = new RegExp(escapeRegex(String(req.query.q)), 'i');
      filter.$or = [{ expenseKey: re }, { title: re }, { payeeName: re }, { remarks: re }];
    }
    const [data, total] = await Promise.all([
      FinanceExpense.find(filter).sort(sort || '-expenseDate').skip(skip).limit(limit),
      FinanceExpense.countDocuments(filter),
    ]);
    res.json(paginated(data, total, page, limit));
  })
);

router.post(
  '/expenses',
  canWrite,
  asyncHandler(async (req, res) => {
    const title = trimStr(req.body.title);
    if (!title) throw new AppError('Title is required', 400, 'VALIDATION_ERROR');
    const category = trimStr(req.body.category) || '';
    if (!category || /^other$/i.test(category)) {
      throw new AppError('Category is required (use Other to enter a new value)', 400, 'VALIDATION_ERROR');
    }
    const amount = toAmount(req.body.amount);
    if (!(amount > 0)) throw new AppError('Amount must be greater than zero', 400, 'VALIDATION_ERROR');
    const status = trimStr(req.body.status) || 'Draft';
    if (!EXPENSE_STATUSES.includes(status)) {
      throw new AppError(
        `Status must be one of: ${EXPENSE_STATUSES.join(', ')}`,
        400,
        'VALIDATION_ERROR'
      );
    }
    const paymentMode = trimStr(req.body.paymentMode);
    if (paymentMode && /^other$/i.test(paymentMode)) {
      throw new AppError('Enter a specific payment mode instead of Other', 400, 'VALIDATION_ERROR');
    }

    const row = await FinanceExpense.create({
      expenseKey: await nextSequence('financeExpense', 'EXP'),
      title,
      category,
      amount,
      expenseDate: trimStr(req.body.expenseDate) || todayIso(),
      status,
      paymentMode,
      payeeName: trimStr(req.body.payeeName),
      contactId: req.body.contactId || null,
      remarks: trimStr(req.body.remarks),
      createdById: req.user._id,
      createdByEmail: req.user.email,
    });

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FINANCE.EXPENSE.CREATE',
      entityType: 'FinanceExpense',
      entityId: row._id,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });

    res.status(201).json({ data: row });
  })
);

router.patch(
  '/expenses/:id',
  canWrite,
  asyncHandler(async (req, res) => {
    const row = await FinanceExpense.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Expense not found', 404);
    const before = row.toObject ? row.toObject() : { ...row };

    if (req.body.title != null) {
      const title = trimStr(req.body.title);
      if (!title) throw new AppError('Title is required', 400, 'VALIDATION_ERROR');
      row.title = title;
    }
    if (req.body.category != null) {
      const category = trimStr(req.body.category);
      if (!category || /^other$/i.test(category)) {
        throw new AppError('Category is required (use Other to enter a new value)', 400, 'VALIDATION_ERROR');
      }
      row.category = category;
    }
    if (req.body.amount != null) {
      const amount = toAmount(req.body.amount);
      if (!(amount > 0)) throw new AppError('Amount must be greater than zero', 400, 'VALIDATION_ERROR');
      row.amount = amount;
    }
    if (req.body.expenseDate != null) row.expenseDate = trimStr(req.body.expenseDate);
    if (req.body.status != null) {
      const status = trimStr(req.body.status);
      if (!EXPENSE_STATUSES.includes(status)) {
        throw new AppError(
          `Status must be one of: ${EXPENSE_STATUSES.join(', ')}`,
          400,
          'VALIDATION_ERROR'
        );
      }
      row.status = status;
      if (status === 'Approved' || status === 'Paid') {
        row.approvedById = req.user._id;
        row.approvedAt = new Date().toISOString();
      }
    }
    if (req.body.paymentMode != null) {
      const paymentMode = trimStr(req.body.paymentMode);
      if (paymentMode && /^other$/i.test(paymentMode)) {
        throw new AppError('Enter a specific payment mode instead of Other', 400, 'VALIDATION_ERROR');
      }
      row.paymentMode = paymentMode;
    }
    if (req.body.payeeName != null) row.payeeName = trimStr(req.body.payeeName);
    if (req.body.contactId !== undefined) row.contactId = req.body.contactId || null;
    if (req.body.remarks != null) row.remarks = trimStr(req.body.remarks);

    await row.save();

    await writeAudit({
      actorId: req.user._id,
      actorEmail: req.user.email,
      action: 'FINANCE.EXPENSE.UPDATE',
      entityType: 'FinanceExpense',
      entityId: row._id,
      before,
      after: row.toObject ? row.toObject() : row,
      requestId: req.requestId,
    });

    res.json({ data: row });
  })
);

router.delete(
  '/expenses/:id',
  requireDeleteAccess,
  asyncHandler(async (req, res) => {
    const row = await FinanceExpense.findOne({ _id: req.params.id, isDeleted: false });
    if (!row) throw new AppError('Expense not found', 404);
    const before = row.toObject ? row.toObject() : { ...row };
    const { commitUserSoftDeletion } = await import('../deletion/deletionRemark.js');
    await commitUserSoftDeletion({
      req,
      collection: 'finance_expenses',
      doc: row,
      before,
      module: 'finance',
      entityType: 'FinanceExpense',
      action: 'FINANCE.EXPENSE.DELETE',
    });

    res.json({ data: { ok: true } });
  })
);

function campMonthKey(campDate) {
  const raw = String(campDate || '').slice(0, 7);
  return /^\d{4}-\d{2}$/.test(raw) ? raw : '';
}

function campPayoutSummary(camp) {
  const row = camp?.toObject ? camp.toObject() : { ...camp };
  const derived = computeLifecycleDerived(row, { pricing: campSnapshotPricing(row) });
  const month = campMonthKey(row.campDate);
  return {
    _id: row._id,
    campId: row.campId,
    clientId: row.clientId,
    clientName: row.clientName,
    campaignType: row.campaignType || '',
    campaignName: row.campaignName,
    campDate: row.campDate,
    campMonth: month,
    hcwCategory: row.hcwCategory || '',
    hcwName: row.hcwName,
    hcwContact: row.hcwContact,
    hcwContactId: row.hcwContactId || '',
    totalPayout: derived.totalPayout,
    balance: derived.balance,
    paymentSubmitStatus: row.paymentSubmitStatus,
    financePaymentStatus: campPayoutStatus(row),
    paymentComplete: isCampPaymentComplete(row),
    paidAmount: row.paidAmount,
    payoutTdsRate: row.payoutTdsRate ?? null,
    payoutTdsAmount: row.payoutTdsAmount ?? null,
    transactionId: row.transactionId,
    paymentRemark: row.paymentRemark,
    expenseCategory: row.expenseCategory || CAMP_FINANCE_EXPENSE_CATEGORY,
    expenseSubCategory: row.expenseSubCategory || CAMP_FINANCE_EXPENSE_SUB_CATEGORY,
    expenseSubCategoryId: row.expenseSubCategoryId || null,
    submittedToFinanceAt: row.submittedToFinanceAt,
    submittedToFinanceByEmail: row.submittedToFinanceByEmail,
    financeProcessedAt: row.financeProcessedAt,
    financeProcessedByEmail: row.financeProcessedByEmail,
    lifecycleStage: row.lifecycleStage,
    status: row.status,
    payeeContactId: '',
    payeeName: row.hcwName || '',
    payeeIsServiceProvider: false,
    assignedHcwName: row.hcwName || '',
    bankName: '',
    accountNumber: '',
    ifscCode: '',
    panCardCopyUrl: '',
    passbookCopyUrl: '',
  };
}

async function campPayoutSummaryWithPayeeBank(camp) {
  const [enriched] = await enrichCampPayoutsWithPayee([campPayoutSummary(camp)]);
  return enriched;
}

const PAYOUT_TDS_RATES = [0, 1, 2, 10, 20];
/** Blanks need naming, or the store keeps the old value. */
const CAMP_TDS_KEYS = ['payoutTdsRate', 'payoutTdsAmount'];

/** The TDS % to save. null: not entered, which is not the same as 0%. */
function campTdsRate(body, camp) {
  if (body.tdsRate === undefined) return camp.payoutTdsRate ?? null;
  if (body.tdsRate === null || trimStr(body.tdsRate) === '') return null;
  const rate = Number(body.tdsRate);
  if (!PAYOUT_TDS_RATES.includes(rate)) throw new AppError('Select a valid TDS rate', 400, 'VALIDATION_ERROR');
  return rate;
}

/** `options.correctPaid`: an Admin is changing a payment already marked Paid in Full. */
function applyCampPayoutFields(camp, body = {}, actor = {}, options = {}) {
  const derivedBefore = computeLifecycleDerived(camp, { pricing: campSnapshotPricing(camp) });
  const paidAmount = body.paidAmount !== undefined
    ? toAmount(body.paidAmount)
    : toAmount(camp.paidAmount);
  const totalPayout = toAmount(derivedBefore.totalPayout || camp.totalPayout);
  // Settlement is driven by Paid Amount (not a manual status dropdown).
  const status = deriveFinanceSettlementStatus(paidAmount, totalPayout);
  if (!FINANCE_PAYMENT_STATUSES.includes(status)) {
    throw new AppError(
      'financePaymentStatus must be paid, not_paid, or under_review',
      400,
      'VALIDATION_ERROR'
    );
  }

  const alreadyPaid = isCampPaymentComplete(camp);
  const idempotencyKey = trimStr(options.idempotencyKey);
  const correcting = alreadyPaid && options.correctPaid === true;
  if (status === 'paid' && alreadyPaid && !correcting) {
    if (body.tdsRate !== undefined && campTdsRate(body, camp) !== (camp.payoutTdsRate ?? null)) {
      throw new AppError('Only an Admin or Super Admin can change a completed payment', 403, 'FORBIDDEN');
    }
    const transactionId = trimStr(body.transactionId ?? camp.transactionId);
    if (transactionId && camp.transactionId && transactionId !== camp.transactionId) {
      throw new AppError('Payment Done already recorded with a different UTR', 409, 'CONFLICT');
    }
    if (
      idempotencyKey
      && camp.financePaymentIdempotencyKey
      && camp.financePaymentIdempotencyKey !== idempotencyKey
    ) {
      throw new AppError('Payment Done already recorded with a different idempotency key', 409, 'CONFLICT');
    }
    return { camp, changed: false };
  }

  // Charges raised after a camp was paid leave a balance: Finance can pay it, but not take back what was paid
  const tdsRate = campTdsRate(body, camp);
  const lowersPaid = normalizeFinancePaymentStatus(camp.financePaymentStatus) === 'paid' && paidAmount < toAmount(camp.paidAmount);
  if (((alreadyPaid && status !== 'paid') || lowersPaid) && !options.correctPaid) {
    throw new AppError('Only an Admin or Super Admin can change a completed payment', 403, 'FORBIDDEN');
  }

  const submit = normalizePaymentSubmitStatus(camp.paymentSubmitStatus) || 'payment_not_checked';
  if (!correcting && (status === 'paid' || status === 'under_review')) {
    if (submit === 'payment_hold') {
      throw new AppError('Release Hold before recording payment', 400, 'INVALID_TRANSITION');
    }
    if (submit !== 'payment_confirmed') {
      throw new AppError(
        'Confirm Payment in Camp Management before recording payment',
        400,
        'INVALID_TRANSITION',
      );
    }
  }

  const transactionId = trimStr(body.transactionId ?? camp.transactionId);
  const paymentDate = trimStr(body.paymentDate || body.financeProcessedAt);
  const paymentRemark = body.paymentRemark !== undefined
    ? trimStr(body.paymentRemark)
    : trimStr(camp.paymentRemark);

  if (status === 'paid' || status === 'under_review') {
    if (status === 'paid' && !paidAmount) {
      throw new AppError('Paid Amount is required when status is Paid in Full', 400, 'VALIDATION_ERROR');
    }
    if (!transactionId) {
      throw new AppError('Transaction ID / UTR is required when Paid Amount is greater than zero', 400, 'VALIDATION_ERROR');
    }
    if (!paymentDate) {
      throw new AppError('Payment Date is required when Paid Amount is greater than zero', 400, 'VALIDATION_ERROR');
    }
    camp.paidAmount = paidAmount;
    camp.payoutTdsRate = tdsRate;
    camp.payoutTdsAmount = tdsRate == null ? null : toAmount((paidAmount * tdsRate) / 100);
    camp.transactionId = transactionId;
    camp.paymentRemark = paymentRemark;
    camp.financePaymentStatus = status;
    camp.financeProcessedAt = paymentDate;
  } else {
    camp.paidAmount = 0;
    camp.payoutTdsRate = null;
    camp.payoutTdsAmount = null;
    camp.financePaymentStatus = 'not_paid';
    // Money that was never paid has no UTR
    if (correcting) camp.transactionId = '';
    else if (body.transactionId !== undefined) camp.transactionId = transactionId;
    if (body.paymentRemark !== undefined) camp.paymentRemark = paymentRemark;
    camp.financeProcessedAt = paymentDate || new Date().toISOString();
  }

  if (idempotencyKey) camp.financePaymentIdempotencyKey = idempotencyKey;

  const derived = computeLifecycleDerived(camp, { pricing: campSnapshotPricing(camp) });
  camp.balance = derived.balance;
  camp.totalPayout = derived.totalPayout;
  camp.financeProcessedById = actor?._id || null;
  camp.financeProcessedByEmail = actor?.email || '';
  return { camp, changed: true };
}

/** Which camps the picked status keeps. It depends on the amounts, so the database cannot filter on it. */
function campStatusMatcher(raw) {
  const status = raw ? normalizeFinancePaymentStatus(raw) : '';
  return status ? (row) => campPayoutStatus(row) === status : null;
}

function buildCampPayoutFilter(query = {}) {
  const filter = { isDeleted: false, submittedToFinanceAt: { $ne: null } };
  if (query.q) {
    const re = new RegExp(escapeRegex(String(query.q)), 'i');
      filter.$or = [
        { campId: re },
        { clientName: re },
        { hcwName: re },
      { hcwCategory: re },
      { campaignName: re },
      { campaignType: re },
        { transactionId: re },
      ];
    }
  return filter;
}

const listCampPayouts = asyncHandler(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const skip = (page - 1) * limit;
  const filter = buildCampPayoutFilter(req.query);
  const keep = campStatusMatcher(req.query.status);
  const all = keep ? (await CampOpsCamp.find(filter).sort('-submittedToFinanceAt')).filter(keep) : null;
  const [rows, total] = all ? [all.slice(skip, skip + limit), all.length] : await Promise.all([
    CampOpsCamp.find(filter).sort('-submittedToFinanceAt').skip(skip).limit(limit),
    CampOpsCamp.countDocuments(filter),
  ]);
  const summaries = (Array.isArray(rows) ? rows : []).map(campPayoutSummary);
  try {
    const { enrichRowsWithLiveClientNames } = await import('../campOps/clientMaster.liveResolve.js');
    await enrichRowsWithLiveClientNames(summaries);
  } catch {
    // Live client overlay is best-effort for payout queues.
  }
  const data = await enrichCampPayoutsWithPayee(summaries);
  res.json(paginated(data, total, page, limit));
});

async function useLiveClientNames(rows) {
  try {
    const { enrichRowsWithLiveClientNames } = await import('../campOps/clientMaster.liveResolve.js');
    await enrichRowsWithLiveClientNames(rows);
  } catch {
    // Live client overlay is best-effort for payouts.
  }
}

/** Same client, payee and bank details as the on-screen queue. */
async function campPayoutsForExport(camps = []) {
  const summaries = camps.map(campPayoutSummary);
  await useLiveClientNames(summaries);
  return enrichCampPayoutsWithPayee(summaries);
}

const PAYOUT_TYPES = ['camp', 'vendor_bill', 'reimbursement'];
/** What campPayoutSummary and the payment rules read. Camp photos and forms stay in the database. */
const CAMP_PAYOUT_FIELDS = 'campId clientId clientName campaignType campaignName campDate hcwCategory hcwName hcwContact '
  + 'hcwContactId campAmount travelling overtimeExpense otherExpenses paidAmount payoutTdsRate payoutTdsAmount paymentSubmitStatus financePaymentStatus '
  + 'transactionId paymentRemark expenseCategory expenseSubCategory expenseSubCategoryId submittedToFinanceAt '
  + 'submittedToFinanceByEmail financeProcessedAt financeProcessedByEmail lifecycleStage status';
/** Enough to order the queue and add up its totals, plus what each group is named from. */
const CAMP_SUMMARY_FIELDS = 'campAmount travelling overtimeExpense otherExpenses paidAmount financePaymentStatus submittedToFinanceAt';
const CAMP_GROUP_FIELDS = {
  client: 'clientId clientName',
  method: 'campaignName',
  role: 'hcwCategory',
  hcw: 'hcwContactId hcwName',
  division: 'campaignType',
};

/** Client and payee groups, and the search (`named`), use the names on the live records, like the rows do. */
async function campPayoutTotals(camps, groupBy, named = false) {
  const rows = camps.map((camp) => ({
    ...camp, ...campPayoutAmounts(camp), financePaymentStatus: campPayoutStatus(camp), payoutTypeLabel: 'Camp',
  }));
  if (named || groupBy === 'client') await useLiveClientNames(rows);
  return named || groupBy === 'hcw' ? enrichCampPayoutsWithPayee(rows, { bank: false }) : rows;
}

/** Payout Queue rows for the filters picked. Without `limit` it returns all of them (the download), or refuses if one file cannot hold them. */
async function loadPayoutQueue(req, { page, limit, groupBy } = {}) {
  const type = trimStr(req.query.type);
  if (type && !PAYOUT_TYPES.includes(type)) throw new AppError('Select a valid payout type', 400, 'VALIDATION_ERROR');
  const status = req.query.status ? normalizeFinancePaymentStatus(req.query.status) : '';
  const range = payoutDateRange(req.query);
  const q = trimStr(req.query.q);
  const query = { status, range };
  const actor = { user: req.user, permissions: req.permissions };
  const canPayCamps = hasPermission(req, PERMISSIONS.FINANCE_WRITE);
  const canCorrect = canCorrectPaidCamp(req.user, req.permissions);
  const campPayAccess = (row) => {
    let blocked = '';
    if (!canPayCamps) blocked = 'You have read-only access to camp payouts.';
    else if (row.paymentComplete && !canCorrect) blocked = 'This payment is complete. Only an Admin or Super Admin can change it.';
    return { canPay: !blocked, payBlockedReason: blocked };
  };

  const sources = {
    camp: {
      model: CampOpsCamp,
      filter: { ...buildCampPayoutFilter(), ...(range ? { campDate: range } : {}) },
      // Rows already carry the worked-out status
      keep: status ? (row) => row.financePaymentStatus === status : null,
      fields: CAMP_PAYOUT_FIELDS,
      toRows: async (docs) => (await campPayoutsForExport(docs)).map((row) => ({
        ...row,
        payoutType: 'camp',
        payoutTypeLabel: 'Camp',
        ...campPayAccess(row),
      })),
      searchFields: `${CAMP_SUMMARY_FIELDS} campId clientId clientName campaignType campaignName hcwCategory hcwContactId hcwName hcwContact transactionId`,
      summaryFields: (group) => [CAMP_SUMMARY_FIELDS, CAMP_GROUP_FIELDS[group]].filter(Boolean).join(' '),
      toSummaries: campPayoutTotals,
    },
    vendor_bill: vendorBillSource(query, actor),
    reimbursement: reimbursementSource(query, actor),
  };
  const picked = (type ? [type] : PAYOUT_TYPES).map((key) => sources[key]);
  // With a status picked, the size is checked once the camps are sorted out
  if (!limit && !q && !status) {
    const counts = await Promise.all(picked.map(({ model, filter }) => model.countDocuments(filter)));
    assertPayoutsFitOneFile(counts.reduce((sum, count) => sum + count, 0));
  }
  return payoutQueuePage(picked, { page, limit, groupBy, q, checkTotal: limit ? undefined : assertPayoutsFitOneFile });
}

router.get('/payout-queue', canRead, asyncHandler(async (req, res) => {
  const { page, limit } = parsePagination(req.query);
  const { rows, meta } = await loadPayoutQueue(req, { page, limit, groupBy: trimStr(req.query.groupBy) });
  res.json({ data: rows, meta });
}));

router.get('/payout-queue/export', canRead, asyncHandler(async (req, res) => {
  const { rows } = await loadPayoutQueue(req);
  const sheet = payoutQueueSheet(await withPayeeTaxDetails(rows, panOptions(req)), trimStr(req.query.type));
  sendExcel(res, 'Payout_Queue.xlsx', sheet.headers, sheet.rows, { sheetName: 'Payout Queue' });
}));

const exportCampPayouts = asyncHandler(async (req, res) => {
  const filter = buildCampPayoutFilter(req.query);
  assertPayoutsFitOneFile(await CampOpsCamp.countDocuments(filter));
  const camps = (await CampOpsCamp.find(filter).sort('-submittedToFinanceAt')).filter(campStatusMatcher(req.query.status) || Boolean);
  const payouts = await withPayeeTaxDetails(await campPayoutsForExport(camps), panOptions(req));
  sendExcel(
    res,
    campFinanceBulkExportFilename(),
    campPayoutExportHeaders(),
    campPayoutExportRows(payouts),
    { sheetName: 'Camp Payouts' },
  );
});

const bulkUpdateCampPayouts = asyncHandler(async (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  if (!ids.length) {
    throw new AppError('Select at least one camp payout', 400, 'VALIDATION_ERROR');
  }

  const transactionId = trimStr(req.body?.transactionId);
  const paymentRemark = trimStr(req.body?.paymentRemark);
  const bulkPaymentDate = trimStr(req.body?.paymentDate || req.body?.financeProcessedAt);
  if (req.body?.paidAmount === undefined || req.body?.paidAmount === '') {
    throw new AppError('Paid Amount is required', 400, 'VALIDATION_ERROR');
  }
  const sharedPaidAmount = toAmount(req.body.paidAmount);

  const camps = await CampOpsCamp.find({
    _id: { $in: ids },
    isDeleted: false,
    submittedToFinanceAt: { $ne: null },
  });
  if (!camps.length) {
    throw new AppError('No matching camp payouts found', 404);
  }

  const campTotals = camps.map((camp) => {
    const derived = computeLifecycleDerived(camp, { pricing: campSnapshotPricing(camp) });
    return toAmount(derived.totalPayout || camp.totalPayout);
  });
  const combinedTotal = Math.round(campTotals.reduce((sum, n) => sum + n, 0) * 100) / 100;
  const status = deriveFinanceSettlementStatus(sharedPaidAmount, combinedTotal);

  if ((status === 'paid' || status === 'under_review') && !transactionId) {
    throw new AppError('Transaction ID / UTR is required when Paid Amount is greater than zero', 400, 'VALIDATION_ERROR');
  }
  if ((status === 'paid' || status === 'under_review') && !bulkPaymentDate) {
    throw new AppError('Payment Date is required when Paid Amount is greater than zero', 400, 'VALIDATION_ERROR');
  }

  const amounts = [];
  if (status === 'not_paid') {
    for (let i = 0; i < camps.length; i += 1) amounts.push(0);
  } else if (status === 'paid' || combinedTotal <= 0) {
    for (const total of campTotals) amounts.push(total);
  } else {
    let allocated = 0;
    for (let i = 0; i < camps.length; i += 1) {
      if (i === camps.length - 1) {
        amounts.push(Math.round((sharedPaidAmount - allocated) * 100) / 100);
        break;
      }
      const share = Math.round(((campTotals[i] / combinedTotal) * sharedPaidAmount) * 100) / 100;
      amounts.push(share);
      allocated = Math.round((allocated + share) * 100) / 100;
    }
  }

  const a = req.user;
  const idempotencyKey = financeIdempotencyKey(req);
  const updated = [];
  for (let i = 0; i < camps.length; i += 1) {
    const camp = camps[i];
    const before = camp.toObject ? camp.toObject() : { ...camp };
    const paidAmount = amounts[i];

    const { changed } = applyCampPayoutFields(camp, {
      paidAmount,
      transactionId: status === 'not_paid' ? (req.body?.transactionId ?? camp.transactionId) : transactionId,
      paymentRemark: paymentRemark || camp.paymentRemark,
      paymentDate: req.body?.paymentDate,
      financeProcessedAt: req.body?.financeProcessedAt,
      tdsRate: req.body?.tdsRate,
    }, a, { idempotencyKey });
    if (changed) {
      await camp.save({ clearKeys: CAMP_TDS_KEYS });
      await recordSourcePayment({ sourceType: 'camp', before, after: camp, actor: a });
      await writeAudit({
        actorId: a?._id || null,
        actorEmail: a?.email || null,
        action: 'FINANCE.CAMP_PAYOUT_UPDATE',
        entityType: 'camp_ops_camp',
        entityId: camp._id,
        before,
        after: camp.toObject ? camp.toObject() : { ...camp },
        requestId: req.requestId,
      });
    }
    updated.push(await campPayoutSummaryWithPayeeBank(camp));
  }

  await writeAudit({
    actorId: a?._id || null,
    actorEmail: a?.email || null,
    action: 'FINANCE.CAMP_PAYOUT_BULK_UPDATE',
    entityType: 'camp_ops_camp',
    entityId: null,
    after: {
      count: updated.length,
      financePaymentStatus: status,
      paidAmount: sharedPaidAmount,
      transactionId: status === 'not_paid' ? undefined : transactionId,
      ids: updated.map((row) => row._id),
    },
    requestId: req.requestId,
  });

  const statusLabel = status === 'paid'
    ? 'Paid in Full'
    : status === 'under_review'
      ? 'Partially Paid'
      : 'Not Paid';
  res.json({
    data: updated,
    message: `Updated ${updated.length} camp payout${updated.length === 1 ? '' : 's'} (${statusLabel})`,
  });
});

const exportCampPayoutById = asyncHandler(async (req, res) => {
  const camp = await CampOpsCamp.findOne({
    _id: req.params.campId,
    isDeleted: false,
    submittedToFinanceAt: { $ne: null },
  });
  if (!camp) throw new AppError('Camp payout not found', 404);
  assertCampSubmittedToFinance(camp);
  const payouts = await withPayeeTaxDetails(await campPayoutsForExport([camp]), panOptions(req));
  sendExcel(
    res,
    campFinanceExportFilename(camp),
    campPayoutExportHeaders(),
    campPayoutExportRows(payouts),
    { sheetName: 'Camp Payout' },
  );
});

const updateCampPayoutById = asyncHandler(async (req, res) => {
    const camp = await CampOpsCamp.findOne({
      _id: req.params.campId,
      isDeleted: false,
      submittedToFinanceAt: { $ne: null },
    });
    if (!camp) throw new AppError('Camp payout not found', 404);

    const a = req.user;
  const before = camp.toObject ? camp.toObject() : { ...camp };
  const canCorrect = canCorrectPaidCamp(a, req.permissions);
  const correcting = canCorrect && isCampPaymentComplete(camp);
  const { changed } = applyCampPayoutFields(camp, req.body, a, {
    idempotencyKey: financeIdempotencyKey(req),
    correctPaid: canCorrect,
  });
  if (changed) {
    // Without clearKeys a remark that was emptied would keep its old text
    await camp.save({ clearKeys: correcting ? ['paymentRemark', 'transactionId', ...CAMP_TDS_KEYS] : CAMP_TDS_KEYS });
    await recordSourcePayment({ sourceType: 'camp', before, after: camp, actor: a, correcting });
    await writeAudit({
      actorId: a?._id || null,
      actorEmail: a?.email || null,
      action: 'FINANCE.CAMP_PAYOUT_UPDATE',
      entityType: 'camp_ops_camp',
      entityId: camp._id,
      before,
      after: camp.toObject ? camp.toObject() : { ...camp },
      requestId: req.requestId,
    });
  }

  res.json({ data: await campPayoutSummaryWithPayeeBank(camp) });
});

/** Return camp from Payout Queue → Camp One Financial (Confirmed Payment). */
const returnCampPayoutToFinancial = asyncHandler(async (req, res) => {
  assertCanReturnCampFromPayoutQueue(req.user, req.permissions);
  const camp = await CampOpsCamp.findOne({
    _id: req.params.campId,
    isDeleted: false,
    submittedToFinanceAt: { $ne: null },
  });
  if (!camp) throw new AppError('Camp payout not found', 404);

  const a = req.user;
  const before = camp.toObject ? camp.toObject() : { ...camp };
  applyReturnCampFromPayoutQueue(camp);
  // clearKeys required: blank-preserve merge would keep submittedToFinanceAt and leave
  // the camp in Payout Queue (also hiding Confirm Payment on Financial).
  await camp.save({ clearKeys: CAMP_PAYOUT_RETURN_CLEAR_KEYS });
  await writeAudit({
    actorId: a?._id || null,
    actorEmail: a?.email || null,
    action: 'FINANCE.CAMP_PAYOUT_RETURN',
    entityType: 'camp_ops_camp',
    entityId: camp._id,
    before,
    after: camp.toObject ? camp.toObject() : { ...camp },
    requestId: req.requestId,
  });

  res.json({
    data: { _id: camp._id, campId: camp.campId, returned: true },
    message: 'Camp returned to Camp One Financial (Pending Confirmation)',
  });
});

const bulkReturnCampPayoutsToFinancial = asyncHandler(async (req, res) => {
  assertCanReturnCampFromPayoutQueue(req.user, req.permissions);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((id) => String(id || '').trim()).filter(Boolean) : [];
  if (!ids.length) {
    throw new AppError('Select at least one camp payout', 400, 'VALIDATION_ERROR');
  }

  const camps = await CampOpsCamp.find({
    _id: { $in: ids },
    isDeleted: false,
    submittedToFinanceAt: { $ne: null },
  });
  if (!camps.length) throw new AppError('No matching camp payouts found', 404);

  const a = req.user;
  const returned = [];
  const skipped = [];
  for (const camp of camps) {
    if (normalizeFinancePaymentStatus(camp.financePaymentStatus) === 'paid') {
      skipped.push({ _id: camp._id, campId: camp.campId, reason: 'Payment Done' });
      continue;
    }
    const before = camp.toObject ? camp.toObject() : { ...camp };
    applyReturnCampFromPayoutQueue(camp);
    await camp.save({ clearKeys: CAMP_PAYOUT_RETURN_CLEAR_KEYS });
    await writeAudit({
      actorId: a?._id || null,
      actorEmail: a?.email || null,
      action: 'FINANCE.CAMP_PAYOUT_RETURN',
      entityType: 'camp_ops_camp',
      entityId: camp._id,
      before,
      after: camp.toObject ? camp.toObject() : { ...camp },
      requestId: req.requestId,
    });
    returned.push({ _id: camp._id, campId: camp.campId });
  }

  res.json({
    data: { returned, skipped },
    message: `Returned ${returned.length} camp${returned.length === 1 ? '' : 's'} to Camp One Financial (Pending Confirmation)`,
  });
});

// Canonical paths + /payouts aliases (SPA historically called /finance/payouts).
for (const base of ['/camp-payouts', '/payouts']) {
  router.get(base, canRead, listCampPayouts);
  router.get(`${base}/export`, canRead, exportCampPayouts);
  router.post(`${base}/bulk`, canWrite, bulkUpdateCampPayouts);
  router.post(`${base}/bulk-return-to-camp-financial`, canRead, bulkReturnCampPayoutsToFinancial);
  router.get(`${base}/:campId/export`, canRead, exportCampPayoutById);
  router.patch(`${base}/:campId`, canWrite, updateCampPayoutById);
  router.post(`${base}/:campId/return-to-camp-financial`, canRead, returnCampPayoutToFinancial);
}

export default router;
