import { Router } from 'express';
import { authenticate, hasPermission, requirePermission } from '../../middleware/auth.js';
import { PERMISSIONS } from '../../config/constants.js';
import { AppError, asyncHandler } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { sendMultiSheetExcel } from '../../utils/excelExport.js';
import { loadLedger, payeeTotals, pendingLedgerWork, recentPendingLedgerWork, syncPaymentLedger } from './paymentLedger.service.js';

const router = Router();
router.use(authenticate);

const canRead = requirePermission(PERMISSIONS.FINANCE_READ, PERMISSIONS.FINANCE_WRITE);
const canWrite = requirePermission(PERMISSIONS.FINANCE_WRITE);

/** Full PAN only for people who work in Finance; view-only users see the last four characters. */
export function panOptions(req) {
  return {
    showPan: hasPermission(req, PERMISSIONS.FINANCE_WRITE) || hasPermission(req, PERMISSIONS.FINANCE_PAY),
  };
}

function readYear(req) {
  const year = String(req.query.fy || '').trim();
  if (year && year !== 'all' && !/^\d{4}-\d{2}$/.test(year)) {
    throw new AppError('Select a valid financial year', 400, 'VALIDATION_ERROR');
  }
  return year;
}

router.get('/payment-ledger', canRead, asyncHandler(async (req, res) => {
  res.json({ data: await loadLedger(readYear(req), panOptions(req)) });
}));

router.get('/payment-ledger/pending', canRead, asyncHandler(async (req, res) => {
  res.json({ data: await (req.query.recent === '1' ? recentPendingLedgerWork() : pendingLedgerWork()) });
}));

router.get('/payment-ledger/payee-totals', canRead, asyncHandler(async (req, res) => {
  const ids = (value) => String(value || '').split(',').map((id) => id.trim()).filter(Boolean).slice(0, 50);
  const payees = { contactIds: ids(req.query.contactIds), supplierIds: ids(req.query.supplierIds) };
  res.json({ data: await payeeTotals(payees, panOptions(req)) });
}));

router.post('/payment-ledger/sync', canWrite, asyncHandler(async (req, res) => {
  const result = await syncPaymentLedger(req.user);
  await writeAudit({
    actorId: req.user._id,
    actorEmail: req.user.email,
    action: 'FINANCE.PAYMENT_LEDGER.SYNC',
    entityType: 'FinancePayment',
    entityId: null,
    after: result,
    requestId: req.requestId,
  });
  res.json({ data: result });
}));

router.get('/payment-ledger/export', canRead, asyncHandler(async (req, res) => {
  const { financialYear, payees } = await loadLedger(readYear(req), panOptions(req));
  const panCell = (payee) => payee.pan || 'PAN missing';
  sendMultiSheetExcel(res, `Payee_Ledger_${financialYear}.xlsx`, [
    {
      name: 'Totals by PAN',
      headers: ['PAN', 'Payee Name', 'Other Names', 'Total Paid', 'Camp', 'Vendor Bill', 'Reimbursement', 'Payments', 'Last Paid On'],
      rows: payees.map((payee) => [
        panCell(payee), payee.payeeName, payee.otherNames.join(', '), payee.total, payee.byType.camp,
        payee.byType.vendor_bill, payee.byType.reimbursement, payee.payments.length, payee.lastPaidOn,
      ]),
    },
    {
      name: 'All payments',
      headers: ['PAN', 'Payee Name', 'Payment Date', 'Type', 'Reference', 'Details', 'Amount', 'Transaction ID / UTR', 'Payment Mode', 'Remark', 'Entry'],
      rows: payees.flatMap((payee) => payee.payments.map((row) => [
        panCell(payee), row.payeeName, row.paidOn, row.sourceLabel, row.sourceRef, row.description, row.amount,
        row.transactionId, row.paymentMode, row.remark,
        row.kind === 'correction' ? 'Correction' : row.imported ? 'Imported' : 'Payment',
      ])),
    },
  ]);
}));

export default router;
