import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCampFullExportRow,
  campFullExportHeaders,
  prepareCampForFullExport,
  resolveExportColumns,
} from './campFullExport.js';

describe('campFullExport date/time standards', () => {
  it('exports dates as DD-MM-YYYY and times as hh:mm AM/PM', () => {
    const row = prepareCampForFullExport({
      campDate: '2026-08-15',
      requestDate: '2026-08-10',
      startTime: '11:00 AM',
      endTime: '6:00 PM',
      inTime: '20:30',
      outTime: '15:30',
      source: 'excel',
      status: 'approved',
    });

    assert.equal(row.campDate, '15-08-2026');
    assert.equal(row.requestDate, '10-08-2026');
    assert.equal(row.startTime, '11:00 AM');
    assert.equal(row.endTime, '06:00 PM');
    assert.equal(row.inTime, '08:30 PM');
    assert.equal(row.outTime, '03:30 PM');
    assert.equal(row.timeFrameRange, '11:00 AM – 06:00 PM');
  });

  it('exports duration fields as HH:MM from elapsed minutes', () => {
    const row = prepareCampForFullExport({
      campDate: '2026-08-15',
      durationHours: 4,
      inTime: '11:00',
      outTime: '15:05',
      status: 'approved',
    });
    assert.equal(row.durationHours, '04:00');
    assert.equal(row.totalHours, '04:05');
    assert.match(String(row.extraHours || ''), /^\d{2}:\d{2}$/);
  });

  it('exports cancellation party as Tylo/Client with date-time stamp', () => {
    const cancelled = prepareCampForFullExport({
      campDate: '2026-08-15',
      status: 'cancelled',
      cancelledBy: 'khw',
      cancelledAt: '2026-08-18T14:30:00.000Z',
      assignmentRefusalReason: 'Cancelled by Tylo',
    });
    assert.equal(cancelled.cancelledByLabel, 'Tylo');
    assert.match(String(cancelled.cancelledAt), /^18-08-2026/);

    const byClient = prepareCampForFullExport({
      campDate: '2026-08-15',
      status: 'cancelled',
      cancelledBy: 'brand',
      cancelledAt: '2026-08-19T09:05:00.000Z',
    });
    assert.equal(byClient.cancelledByLabel, 'Client');
    assert.match(String(byClient.cancelledAt), /^19-08-2026/);
  });

  it('puts the remark, date, time and source of a cancellation in one column', () => {
    const headers = campFullExportHeaders();
    const at = headers.indexOf('Cancellation / Refusal Remark');
    assert.equal(headers.some((label) => label.startsWith('When Cancelled?')), false);
    const cell = (camp) => buildCampFullExportRow({ campDate: '2026-12-05', ...camp })[at];

    assert.equal(cell({
      status: 'cancelled',
      cancellationReason: 'Cancelled by Tylo · Resource Issue · HCW Backout',
      cancelledAt: '2026-12-19T09:27:00.000Z',
      cancellationSource: 'Whatsapp',
    }), 'Cancelled by Tylo · Resource Issue · HCW Backout · 19-12-2026 · 02:57 PM · Whatsapp');
    // 20:00 UTC is already the next day in IST; no remark leaves no stray separator
    assert.equal(cell({
      status: 'cancelled',
      cancelledAt: '2026-12-05T20:00:00.000Z',
      cancellationSource: 'Others',
      cancellationSourceOther: 'SMS',
    }), '06-12-2026 · 01:30 AM · Others - SMS');
    assert.equal(cell({ status: 'rejected', cancellationReason: 'Refused · Request Issue · Short Notice' }), 'Refused · Request Issue · Short Notice');
    assert.equal(cell({ status: 'approved' }), '');
  });

  it('gives templates saved with the old When Cancelled? columns the combined column once', () => {
    const keys = (selected) => resolveExportColumns(selected).map((column) => column.key);
    assert.deepEqual(keys(['campId', 'cancelledDate', 'cancelledTime', 'cancellationSourceLabel']), ['campId', 'cancellationReason']);
    assert.deepEqual(keys(['cancellationReason', 'cancelledDate', 'campId']), ['cancellationReason', 'campId']);
  });

  it('maps soft-delete fields for Excel Deleted columns', () => {
    const live = prepareCampForFullExport({
      campDate: '2026-08-15',
      isDeleted: false,
      status: 'approved',
    });
    assert.equal(live.deletedLabel, 'No');
    assert.equal(live.deletionReason, '');
    assert.equal(live.deletedBy, '');

    const deleted = prepareCampForFullExport({
      campDate: '2026-08-15',
      isDeleted: true,
      deletedAt: '2026-08-20T10:00:00.000Z',
      deletionReason: 'Duplicate entry',
      deletedBy: 'admin-1',
      status: 'approved',
    });
    assert.equal(deleted.deletedLabel, 'Yes');
    assert.match(String(deleted.deletedAt), /^20-08-2026/);
    assert.equal(deleted.deletionReason, 'Duplicate entry');
    assert.equal(deleted.deletedBy, 'admin-1');
  });
});

describe('campFullExport camp status', () => {
  it('exports Camp Status in Title Case', () => {
    const cases = {
      pending_review: 'Pending Review',
      approved: 'Approved',
      rejected: 'Rejected',
      cancelled: 'Cancelled',
      executed: 'Executed',
    };
    for (const [status, expected] of Object.entries(cases)) {
      const row = prepareCampForFullExport({ campDate: '2026-08-15', status });
      assert.equal(row.status, expected);
    }
  });
});

describe('campFullExport execution status wording', () => {
  const exec = (camp) => prepareCampForFullExport({ campDate: '2026-08-15', status: 'approved', ...camp }).executionStatus;
  it('Camp Completed / Marked Executed → Camp Executed', () => {
    assert.equal(exec({ status: 'executed', executionStatus: 'Camp Completed' }), 'Camp Executed');
    assert.equal(exec({ executionStatus: 'Marked Executed' }), 'Camp Executed');
  });
  it('scheduled but refused → Camp Refused', () => {
    assert.equal(exec({ status: 'rejected', executionStatus: 'Camp Scheduled' }), 'Camp Refused');
    assert.equal(exec({ executionStatus: 'Camp Scheduled', assignmentStatus: 'Refused', assignmentDecision: 'refuse' }), 'Camp Refused');
  });
  it('Planned (Scheduled / Ongoing) → Camp Scheduled', () => {
    assert.equal(exec({ executionStatus: 'Camp Scheduled' }), 'Camp Scheduled');
    assert.equal(exec({ executionStatus: 'Camp Ongoing' }), 'Camp Scheduled');
    assert.equal(exec({}), 'Camp Scheduled');
  });
  it('Cancelled by Client / Tylo stay as is', () => {
    assert.equal(exec({ status: 'cancelled', executionStatus: 'Cancelled by Client', assignmentStatus: 'Refused', assignmentDecision: 'refuse', assignmentRefusalReason: 'Cancelled by Client' }), 'Cancelled by Client');
    assert.equal(exec({ status: 'cancelled', executionStatus: 'Cancelled by Tylo' }), 'Cancelled by Tylo');
  });
});
