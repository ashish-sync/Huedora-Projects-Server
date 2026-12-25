import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { workbookBuffer } from '../../utils/excelExport.js';
import { campPayoutExportHeaders, campPayoutExportRows } from './campPayoutExport.js';

const HEADERS = [
  'Camp ID', 'Client Name', 'Division / Therapy', 'Method', 'Camp Date', 'Payee Name', 'Payee Association', 'PAN Card',
  'Bank Account Number', 'IFSC Code', 'Net Amount', 'Paid Amount', 'Balance Amount',
  'TDS Rate %', 'TDS Amount', 'Accounts Comment',
];

const PAYOUT = {
  campId: 'CAMP-1',
  clientName: 'Demo Pharma',
  campaignType: 'Cardio',
  campaignName: 'ECG',
  campDate: '2026-12-05',
  hcwName: 'Worker A',
  payeeName: 'Agency B',
  payeeAssociation: 'Service Provider',
  panNumber: 'ABCDE1234F',
  accountNumber: '001234567890123456',
  ifscCode: 'TEST0000001',
  totalPayout: 1500.5,
  paidAmount: 500,
  balance: 1000.5,
  paymentRemark: 'Part payment',
};

describe('payout queue download', () => {
  it('writes the agreed headers and values into the Excel file', () => {
    const buf = workbookBuffer(campPayoutExportHeaders(), campPayoutExportRows([PAYOUT]));
    const sheet = Object.values(XLSX.read(buf, { type: 'buffer' }).Sheets)[0];
    const [headers, row] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
    assert.deepEqual(headers, HEADERS);
    assert.deepEqual(row, [
      'CAMP-1', 'Demo Pharma', 'Cardio', 'ECG', '05-12-2026', 'Agency B', 'Service Provider', 'ABCDE1234F',
      '001234567890123456', 'TEST0000001', 1500.5, 500, 1000.5, '', '', 'Part payment',
    ]);
  });

  it('leaves missing details blank and amounts at zero', () => {
    const [row] = campPayoutExportRows([{ campId: 'CAMP-2' }]);
    assert.equal(row.length, HEADERS.length);
    assert.deepEqual(row, ['CAMP-2', '', '', '', '', '', '', '', '', '', 0, 0, 0, '', '', '']);
  });
});
