import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MONITORING_DIGEST_HOUR_IST,
  renderMonitoringDigestBody,
  shouldRunMonitoringDigest,
} from './campOps.monitoringDigest.js';
import { MONITORING_EXCEPTION } from './campOps.monitoring.js';

describe('Camp monitoring daily digest', () => {
  it('renders analysis and camp-wise sections from summary + rows', () => {
    const rendered = renderMonitoringDigestBody({
      date: '2026-12-09',
      summary: {
        total: 3,
        selfiesUploaded: 1,
        awaitingUpload: 2,
        attentionRequired: 2,
        byException: {
          [MONITORING_EXCEPTION.MISSING_IN_SELFIE]: 1,
          [MONITORING_EXCEPTION.POOR_PUNCTUALITY]: 1,
          [MONITORING_EXCEPTION.GPS_MISMATCH]: 0,
          [MONITORING_EXCEPTION.GPS_UNAVAILABLE]: 0,
        },
      },
      rows: [
        {
          campId: '26-12-0001',
          clientId: 'c1',
          clientName: 'Acme',
          clientCode: 'ACM',
          division: 'Oncology',
          city: 'Pune',
          scheduledStartTime: '09:00',
          hcwName: 'Neha',
          punctuality: 'Irregular',
          selfieStatus: 'missing',
          attentionRequired: true,
          exceptions: [
            { code: MONITORING_EXCEPTION.MISSING_IN_SELFIE, label: 'Missing In Selfie' },
            { code: MONITORING_EXCEPTION.POOR_PUNCTUALITY, label: 'Irregular Punctuality' },
          ],
        },
        {
          campId: '26-12-0002',
          clientId: 'c1',
          clientName: 'Acme',
          city: 'Mumbai',
          scheduledStartTime: '11:00',
          hcwName: 'Ravi',
          punctuality: 'Consistent',
          selfieStatus: 'uploaded',
          attentionRequired: false,
          exceptions: [],
        },
        {
          campId: '26-12-0003',
          clientId: 'c2',
          clientName: 'Beta',
          city: 'Delhi',
          scheduledStartTime: '14:00',
          hcwName: 'Asha',
          punctuality: '',
          selfieStatus: 'awaiting',
          attentionRequired: true,
          exceptions: [{ code: MONITORING_EXCEPTION.MISSING_IN_SELFIE, label: 'Missing In Selfie' }],
        },
      ],
    });

    assert.equal(rendered.date, '2026-12-09');
    assert.equal(rendered.subject, 'Camp monitoring, 9 December 2026: 2 of 3 camps need attention');
    assert.equal(rendered.total, 3);
    assert.equal(rendered.attentionCount, 2);
    assert.ok(rendered.analysis.some((line) => /2 camps need attention/i.test(line)));
    assert.ok(rendered.analysis.some((line) => /Missing In Selfie: 1/i.test(line)));
    assert.match(rendered.digestHtml, /Needs attention \(2\)/);
    assert.match(rendered.digestHtml, /26-12-0001/);
    assert.match(rendered.digestHtml, /On track \(1\)/);
    assert.match(rendered.digestText, /Neha/);
    assert.match(rendered.digestText, /Irregular Punctuality/);
  });

  it('handles empty cohort with a clear analysis line', () => {
    const rendered = renderMonitoringDigestBody({
      date: '2026-12-09',
      summary: {
        total: 0,
        selfiesUploaded: 0,
        awaitingUpload: 0,
        attentionRequired: 0,
        byException: {},
      },
      rows: [],
    });
    assert.equal(rendered.total, 0);
    assert.equal(rendered.attentionCount, 0);
    assert.ok(rendered.analysis[0].includes('No assigned camps'));
  });

  it('keeps every attention camp, trims on-track camps to fit, and escapes names', () => {
    const camp = (n, attentionRequired) => ({
      campId: `26-12-${n}`, clientName: 'A <b>& Co', city: 'Pune', scheduledStartTime: '09:00', hcwName: 'Neha',
      punctuality: 'Consistent', selfieStatus: 'uploaded', attentionRequired,
      exceptions: attentionRequired ? [{ code: MONITORING_EXCEPTION.GPS_UNAVAILABLE, label: 'GPS Unavailable' }] : [],
    });
    const rows = [
      ...Array.from({ length: 90 }, (_, i) => camp(1000 + i, true)),
      ...Array.from({ length: 50 }, (_, i) => camp(2000 + i, false)),
    ];
    const { digestHtml } = renderMonitoringDigestBody({
      date: '2026-12-09',
      rows,
      summary: { total: 140, selfiesUploaded: 140, attentionRequired: 90, byException: { [MONITORING_EXCEPTION.GPS_UNAVAILABLE]: 90 } },
    });
    assert.equal(digestHtml.match(/26-12-1\d{3}/g).length, 90);
    assert.match(digestHtml, /of 50 on-track camps/);
    assert.ok(!digestHtml.includes('A <b>& Co'));
    assert.match(digestHtml, /\/sab-theek\?date=2026-12-09/);
  });

  it('gates the digest to after the IST hour unless forced externally', () => {
    assert.equal(typeof MONITORING_DIGEST_HOUR_IST, 'number');
    const morning = new Date('2026-12-09T03:30:00.000Z'); // 09:00 IST
    const evening = new Date('2026-12-09T13:30:00.000Z'); // 19:00 IST
    const prev = process.env.MONITORING_DIGEST_ENABLED;
    process.env.MONITORING_DIGEST_ENABLED = 'true';
    try {
      assert.equal(shouldRunMonitoringDigest(morning), false);
      assert.equal(shouldRunMonitoringDigest(evening), true);
    } finally {
      if (prev == null) delete process.env.MONITORING_DIGEST_ENABLED;
      else process.env.MONITORING_DIGEST_ENABLED = prev;
    }
  });
});
