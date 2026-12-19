import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-month-'));
process.env.DATA_DIR = dir;
process.env.DB_MODE = 'file';

let service;
before(async () => {
  const { connectDb } = await import('../../config/db.js');
  await connectDb();
  service = await import('./financeCommercial.service.js');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const invoice = (extra = {}) => ({
  _id: `doc-${Math.random()}`,
  documentType: 'client_invoice',
  documentDate: '2026-11-30',
  documentNumber: '',
  orgProfileId: 'default',
  ...extra,
});
const orgProfile = { _id: 'default', documentCode: 'TC' };

test('the number carries the approval month', async () => {
  const row = invoice();
  await service.assignCommercialDocumentNumber(row, { orgProfile, approvedOn: '2026-12-02' });
  assert.equal(row.documentNumber, 'TCIN26-27/12/001');

  const next = invoice({ documentDate: '2026-12-02' });
  await service.assignCommercialDocumentNumber(next, { orgProfile, approvedOn: '2026-12-02' });
  assert.equal(next.documentNumber, 'TCIN26-27/12/002');
});

test('approval after 31 March takes the new financial year', async () => {
  const row = invoice({ documentDate: '2027-03-31' });
  await service.assignCommercialDocumentNumber(row, { orgProfile, approvedOn: '2027-04-02' });
  assert.equal(row.documentNumber, 'TCIN27-28/04/001');
});

test('a number an admin entered before approval is kept as typed', async () => {
  const row = invoice({ documentNumber: 'TCIN26-27/11/050' });
  await service.assignCommercialDocumentNumber(row, { orgProfile, approvedOn: '2026-12-02' });
  assert.equal(row.documentNumber, 'TCIN26-27/11/050');
});

test('approval dates the document and moves the due date by the same days', () => {
  const row = invoice({
    dueDate: '2026-12-15',
    builderForm: { invoice: { issueDate: '2026-11-30', dueDate: '2026-12-15', originalInvoiceDate: '2026-10-01' } },
  });
  service.applyApprovalDates(row, '2026-12-02');
  assert.equal(row.documentDate, '2026-12-02');
  assert.equal(row.dueDate, '2026-12-17');
  assert.equal(row.documentPeriod, '26-27_12');
  assert.deepEqual(row.builderForm.invoice, {
    issueDate: '2026-12-02', dueDate: '2026-12-17', originalInvoiceDate: '2026-10-01',
  });

  const noDue = invoice({ dueDate: '' });
  service.applyApprovalDates(noDue, '2026-12-02');
  assert.equal(noDue.dueDate, '');
});

test('proforma and purchase order forms are dated too; a delivery date does not move', () => {
  const proforma = invoice({
    documentType: 'proforma', dueDate: '2026-12-30', builderForm: { document: { issueDate: '2026-11-30' } },
  });
  service.applyApprovalDates(proforma, '2026-12-02');
  assert.deepEqual(proforma.builderForm.document, { issueDate: '2026-12-02', dueDate: '2027-01-01' });

  const po = invoice({
    documentType: 'purchase_order', dueDate: '2026-12-20', builderForm: { po: { documentDate: '2026-11-30', deliveryDate: '2026-12-20' } },
  });
  service.applyApprovalDates(po, '2026-12-02');
  assert.equal(po.documentDate, '2026-12-02');
  assert.equal(po.dueDate, '2026-12-20');
  assert.deepEqual(po.builderForm.po, { documentDate: '2026-12-02', deliveryDate: '2026-12-20' });
});

test('Bill of Supply stays due 30 days after approval, and uploaded files keep their date', () => {
  const bos = invoice({ documentType: 'bill_of_supply', dueDate: '2026-12-01' });
  service.applyApprovalDates(bos, '2026-12-02');
  assert.equal(bos.dueDate, '2027-01-01');

  const uploaded = invoice({ source: 'uploaded', dueDate: '2026-12-15' });
  service.applyApprovalDates(uploaded, '2026-12-02');
  assert.equal(uploaded.documentDate, '2026-11-30');
  assert.equal(uploaded.dueDate, '2026-12-15');
});
