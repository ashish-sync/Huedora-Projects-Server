import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { configurePersistence } from '../../store/persistence.js';
import {
  assertBookingWallClockWindow,
  buildBookingUtcWindow,
  reservationConflictsWithGap,
  summarizeDayAvailability,
  assertSerialWindowFree,
} from './deviceBooking.calendar.js';
import { DeviceBookingReservation } from './deviceBooking.model.js';
import { BOOKING_GAP_MINUTES } from './deviceBooking.constants.js';

describe('deviceBooking Stage 2 calendar', () => {
  let dataDirectory;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'device-booking-cal-'));
    configurePersistence({ backend: 'file', dataDirectory });
  });

  after(() => {
    try {
      fs.rmSync(dataDirectory, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  beforeEach(async () => {
    await DeviceBookingReservation.deleteMany({});
  });

  it('enforces 07:00–22:00 wall clock with no minimum duration', () => {
    assert.equal(assertBookingWallClockWindow({ startTime: '07:00', endTime: '08:00' }).ok, true);
    assert.equal(assertBookingWallClockWindow({ startTime: '06:59', endTime: '10:00' }).ok, false);
    assert.equal(assertBookingWallClockWindow({ startTime: '20:00', endTime: '22:01' }).ok, false);
    assert.equal(assertBookingWallClockWindow({ startTime: '18:00', endTime: '22:00' }).ok, true);
  });

  it('builds UTC window from IST camp date', () => {
    const built = buildBookingUtcWindow('2026-12-15', '09:00', '13:00');
    assert.equal(built.ok, true);
    assert.equal(built.startAt, '2026-12-15T03:30:00.000Z');
    assert.equal(built.endAt, '2026-12-15T07:30:00.000Z');
  });

  it('applies 1-hour gap after an existing camp', () => {
    const existing = [{
      startAt: '2026-12-15T03:30:00.000Z', // 09:00 IST
      endAt: '2026-12-15T07:30:00.000Z', // 13:00 IST
    }];
    // Next at 13:00 conflicts (needs gap until 14:00)
    assert.equal(
      reservationConflictsWithGap(
        { startAt: '2026-12-15T07:30:00.000Z', endAt: '2026-12-15T11:30:00.000Z' },
        existing,
        BOOKING_GAP_MINUTES,
      ),
      true,
    );
    // Next at 14:00 OK
    assert.equal(
      reservationConflictsWithGap(
        { startAt: '2026-12-15T08:30:00.000Z', endAt: '2026-12-15T12:30:00.000Z' },
        existing,
        BOOKING_GAP_MINUTES,
      ),
      false,
    );
  });

  it('summarizeDayAvailability tones open/partial/full', () => {
    const assets = [{ _id: 'a1' }, { _id: 'a2' }, { _id: 'a3' }];
    const map = new Map([
      ['a1', [{ _id: 'r1' }]],
      ['a2', []],
      ['a3', []],
    ]);
    const summary = summarizeDayAvailability(assets, map);
    assert.equal(summary.total, 3);
    assert.equal(summary.booked, 1);
    assert.equal(summary.available, 2);
    assert.equal(summary.tone, 'partial');
  });

  it('assertSerialWindowFree blocks overlapping reservation on same serial', async () => {
    await DeviceBookingReservation.create({
      assetId: 'asset-1',
      campDate: '2026-12-15',
      startAt: '2026-12-15T03:30:00.000Z',
      endAt: '2026-12-15T07:30:00.000Z',
      startTime: '09:00',
      endTime: '13:00',
      status: 'confirmed',
      isDeleted: false,
    });
    const conflict = await assertSerialWindowFree({
      assetId: 'asset-1',
      campDate: '2026-12-15',
      startTime: '12:00',
      endTime: '16:00',
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'SLOT_CONFLICT');

    const free = await assertSerialWindowFree({
      assetId: 'asset-1',
      campDate: '2026-12-15',
      startTime: '14:00',
      endTime: '18:00',
    });
    assert.equal(free.ok, true);
  });
});
