import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { prepareCampForFullExport } from './campFullExport.js';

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
