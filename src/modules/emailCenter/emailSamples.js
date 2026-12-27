import { MONITORING_EXCEPTION } from '../campOps/campOps.monitoring.js';
import { renderMonitoringDigestBody, renderUnassignedCampsBody } from '../campOps/campOps.monitoringDigest.js';
import { buttonHtml, plainLinkHtml } from './emailLayout.js';

const SIGN_URL = 'https://example.com/s/abc123';

const camp = (campId, city, hcwName, exceptions = []) => ({
  campId,
  clientName: 'Acme Pharma',
  division: 'Cardio',
  city,
  hcwName,
  scheduledStartTime: '10:00 AM',
  selfieStatus: exceptions.length ? 'missing' : 'uploaded',
  attentionRequired: exceptions.length > 0,
  exceptions,
});

const SAMPLES = {
  'critical-action': () => ({
    subject: 'TYLO ONE alert: Repeated server errors',
    title: 'Repeated server errors',
    recipientName: 'Admin',
    message: '6 requests failed in the last 10 minutes. Check the server log.',
    moduleLabel: 'System',
    reference: '26-12-2026 11:05 AM',
  }),
  'account-security': () => ({
    subject: 'TYLO ONE: Your password was changed',
    title: 'Your password was changed',
    message: 'If you did not change it, contact your administrator straight away.',
  }),
  'camp-monitoring-digest': () => renderMonitoringDigestBody({
    date: '2026-12-26',
    summary: { total: 3, selfiesUploaded: 2, attentionRequired: 1, byException: { [MONITORING_EXCEPTION.MISSING_IN_SELFIE]: 1 } },
    rows: [
      camp('26-12-0104', 'Pune', 'Neha Joshi', [{ code: MONITORING_EXCEPTION.MISSING_IN_SELFIE }]),
      camp('26-12-0105', 'Mumbai', 'Ravi Kumar'),
      camp('26-12-0106', 'Nagpur', 'Sunita Rao'),
    ],
  }),
  'camp-monitoring-unassigned': () => renderUnassignedCampsBody([{
    _id: 'sample',
    campId: '26-12-0107',
    clientName: 'Acme Pharma',
    campaignType: 'Cardio',
    campaignName: 'BP Screening',
    campDate: '2026-12-26',
    startTime: '10:00',
    city: 'Pune',
    hcwName: 'Neha Joshi',
    hcwContactId: 'sample',
    assignmentStatus: 'assigned',
  }], { now: new Date('2026-12-26T12:30:00Z') }),
  'smtp-test': () => ({ sentAt: '26-12-2026 10:30 AM' }),
  'direct-compose': () => ({
    subject: 'Camp kit collection',
    title: 'Camp kit collection',
    message: 'The camp kit is ready for collection from the Mumbai office.',
    messageHtml: 'The camp kit is ready for collection from the Mumbai office.',
  }),
  'document-one-envelope': () => ({
    subject: 'CRT-104233: Training Certificate',
    title: 'Training Certificate',
    message: 'Your training certificate is ready for review and signature.',
    messageHtml: 'Your training certificate is ready for review and signature.',
    actionButtonHtml: buttonHtml('Open &amp; Sign Document', SIGN_URL) + plainLinkHtml(SIGN_URL),
  }),
};

/** Made-up values for the Email Centre preview, built by the code that builds the real email, so both always match. */
export function withSamples(template) {
  const own = SAMPLES[template.code]?.() || {};
  const samples = Object.fromEntries(template.placeholders.filter((name) => own[name] != null).map((name) => [name, own[name]]));
  return { ...template, samples };
}
