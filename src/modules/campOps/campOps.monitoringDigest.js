/**
 * Stage-1 daily email: Camp-wise Monitoring report for IST today + analysis.
 * Uses Sab Theek monitoring projection; sends via Email Centre queue.
 */

import { CampOpsCamp, CampOpsClient } from './campOps.model.js';
import {
  MONITORING_EXCEPTION,
  MONITORING_EXCEPTION_LABEL,
  attachClientCodesToMonitoringCamps,
  buildMonitoringPayload,
} from './campOps.monitoring.js';
import { resolveCoordinatorStakeholders } from './campOps.coordinatorNotify.js';
import { istDateTimeParts, istTodayIso } from './istTime.js';
import { isEmailRuleOn, isEmailTransportConfigured, queueEmail } from '../emailCenter/emailCenter.service.js';

/** Send once after this hour IST (18:00). */
export const MONITORING_DIGEST_HOUR_IST = 18;

export const MONITORING_DIGEST_TRIGGER = 'camp-monitoring-daily-digest';

const MONITORING_SELECT = [
  '_id',
  'campId',
  'campDate',
  'startTime',
  'clientId',
  'clientName',
  'programName',
  'division',
  'campaignType',
  'campaignName',
  'campName',
  'city',
  'state',
  'hcwContactId',
  'hcwName',
  'hcwCategory',
  'assignmentStatus',
  'assignmentDecision',
  'status',
  'executionStatus',
  'latitude',
  'longitude',
  'inTime',
  'inTimeSelfieUrl',
  'executorGps',
  'isDeleted',
].join(' ');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function trim(value) {
  return value == null ? '' : String(value).trim();
}

function formatExceptionList(exceptions = []) {
  if (!exceptions.length) return 'None';
  return exceptions.map((ex) => ex.label || MONITORING_EXCEPTION_LABEL[ex.code] || ex.code).join(', ');
}

function buildAnalysisLines(summary = {}) {
  const total = Number(summary.total) || 0;
  const attention = Number(summary.attentionRequired) || 0;
  const selfies = Number(summary.selfiesUploaded) || 0;
  const awaiting = Number(summary.awaitingUpload) || 0;
  const by = summary.byException || {};
  const lines = [];
  if (!total) {
    lines.push('No assigned camps are scheduled for monitoring today.');
    return lines;
  }
  const attentionPct = Math.round((attention / total) * 100);
  lines.push(
    `${total} camp${total === 1 ? '' : 's'} in today's monitoring cohort (assigned HCW, not cancelled).`,
  );
  lines.push(
    `${selfies} selfie${selfies === 1 ? '' : 's'} uploaded · ${awaiting} awaiting / missing upload.`,
  );
  lines.push(
    attention
      ? `${attention} camp${attention === 1 ? '' : 's'} need attention (${attentionPct}% of today's cohort).`
      : 'No attention exceptions right now — all cohort camps look clear.',
  );
  const exceptionBits = [
    [MONITORING_EXCEPTION.MISSING_IN_SELFIE, by[MONITORING_EXCEPTION.MISSING_IN_SELFIE]],
    [MONITORING_EXCEPTION.POOR_PUNCTUALITY, by[MONITORING_EXCEPTION.POOR_PUNCTUALITY]],
    [MONITORING_EXCEPTION.GPS_MISMATCH, by[MONITORING_EXCEPTION.GPS_MISMATCH]],
    [MONITORING_EXCEPTION.GPS_UNAVAILABLE, by[MONITORING_EXCEPTION.GPS_UNAVAILABLE]],
  ]
    .filter(([, count]) => Number(count) > 0)
    .map(([code, count]) => `${MONITORING_EXCEPTION_LABEL[code] || code}: ${count}`);
  if (exceptionBits.length) {
    lines.push(`Exception mix — ${exceptionBits.join(' · ')}.`);
  }
  return lines;
}

/** Pure HTML/text body for the digest (injected into important-digest template). */
export function renderMonitoringDigestBody(payload = {}) {
  const date = payload.date || istTodayIso();
  const summary = payload.summary || {};
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  const analysis = buildAnalysisLines(summary);
  const attentionRows = rows.filter((row) => row.attentionRequired);
  const clearRows = rows.filter((row) => !row.attentionRequired);

  const analysisHtml = analysis
    .map((line) => `<li style="margin:0 0 6px;">${escapeHtml(line)}</li>`)
    .join('');

  const rowHtml = (row) => {
    const programme = [row.division, row.clientCode, row.programName || row.campaignType]
      .filter(Boolean)
      .join(' · ') || '—';
    return [
      '<tr>',
      `<td style="padding:8px 10px;border-bottom:1px solid #E5E7EB;vertical-align:top;">`,
      `<div style="font-weight:700;">${escapeHtml(row.campId || '—')}</div>`,
      `<div style="font-size:12px;color:#6B7280;">${escapeHtml(row.scheduledStartTime || row.startTime || '—')} · ${escapeHtml(row.city || '—')}</div>`,
      `</td>`,
      `<td style="padding:8px 10px;border-bottom:1px solid #E5E7EB;vertical-align:top;">`,
      `<div style="font-weight:600;">${escapeHtml(row.clientName || '—')}</div>`,
      `<div style="font-size:12px;color:#6B7280;">${escapeHtml(programme)}</div>`,
      `</td>`,
      `<td style="padding:8px 10px;border-bottom:1px solid #E5E7EB;vertical-align:top;">`,
      `<div>${escapeHtml(row.hcwName || 'Unassigned')}</div>`,
      `<div style="font-size:12px;color:#6B7280;">${escapeHtml(row.punctuality || '—')} · Selfie ${escapeHtml(row.selfieStatus || '—')}</div>`,
      `</td>`,
      `<td style="padding:8px 10px;border-bottom:1px solid #E5E7EB;vertical-align:top;font-size:13px;">`,
      escapeHtml(formatExceptionList(row.exceptions)),
      `</td>`,
      '</tr>',
    ].join('');
  };

  const table = (title, list) => {
    if (!list.length) {
      return `<p style="margin:16px 0 0;font-size:14px;color:#6B7280;"><strong>${escapeHtml(title)}</strong> — none.</p>`;
    }
    return [
      `<h3 style="margin:20px 0 8px;font-size:15px;">${escapeHtml(title)} (${list.length})</h3>`,
      '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:13px;">',
      '<thead><tr>',
      '<th align="left" style="padding:8px 10px;background:#F3F5F8;border-bottom:1px solid #D7DEE7;">Camp</th>',
      '<th align="left" style="padding:8px 10px;background:#F3F5F8;border-bottom:1px solid #D7DEE7;">Client</th>',
      '<th align="left" style="padding:8px 10px;background:#F3F5F8;border-bottom:1px solid #D7DEE7;">HCW / Timing</th>',
      '<th align="left" style="padding:8px 10px;background:#F3F5F8;border-bottom:1px solid #D7DEE7;">Exceptions</th>',
      '</tr></thead>',
      `<tbody>${list.map(rowHtml).join('')}</tbody>`,
      '</table>',
    ].join('');
  };

  const digestHtml = [
    `<p style="margin:0 0 12px;"><strong>Camp-wise monitoring for ${escapeHtml(date)}</strong></p>`,
    '<ul style="margin:0 0 16px;padding-left:18px;">',
    analysisHtml,
    '</ul>',
    table('Needs attention', attentionRows),
    table('On track', clearRows.slice(0, 40)),
    clearRows.length > 40
      ? `<p style="margin:8px 0 0;font-size:12px;color:#6B7280;">Showing first 40 on-track camps of ${clearRows.length}.</p>`
      : '',
  ].join('');

  const digestText = [
    `Camp-wise monitoring for ${date}`,
    '',
    ...analysis.map((line) => `• ${line}`),
    '',
    attentionRows.length ? `Needs attention (${attentionRows.length}):` : 'Needs attention: none',
    ...attentionRows.map((row) => (
      `- ${row.campId || '—'} | ${row.clientName || '—'} | ${row.hcwName || 'Unassigned'} | ${formatExceptionList(row.exceptions)}`
    )),
    '',
    clearRows.length ? `On track (${clearRows.length}) — see TYLO ONE Sab Theek for full list.` : 'On track: none',
  ].join('\n');

  return {
    date,
    subject: `Camp Monitoring — Today ${date}`,
    title: 'Camp-wise Monitoring',
    periodLabel: date,
    digestHtml,
    digestText,
    analysis,
    summary,
    attentionCount: attentionRows.length,
    total: rows.length,
  };
}

export function shouldRunMonitoringDigest(now = new Date()) {
  if (process.env.MONITORING_DIGEST_ENABLED === 'false') return false;
  const { hour } = istDateTimeParts(now);
  return hour >= MONITORING_DIGEST_HOUR_IST;
}

async function loadTodayMonitoringCamps(now = new Date()) {
  const today = istTodayIso(now);
  const camps = await CampOpsCamp.find({
    isDeleted: false,
    campDate: today,
  })
    .select(MONITORING_SELECT)
    .limit(2000)
    .maxTime(12000);

  const raw = (camps || []).map((row) => (row?.toObject ? row.toObject() : { ...row }));
  const clientIds = [
    ...new Set(raw.map((camp) => trim(camp.clientId)).filter(Boolean)),
  ];
  let clients = [];
  if (clientIds.length) {
    clients = await CampOpsClient.find({
      isDeleted: false,
      _id: { $in: clientIds },
    }).select('_id name code clientCode');
  }
  attachClientCodesToMonitoringCamps(raw, clients);
  const missingNames = [
    ...new Set(
      raw
        .filter((camp) => !trim(camp.clientCode) && trim(camp.clientName))
        .map((camp) => trim(camp.clientName)),
    ),
  ];
  if (missingNames.length) {
    const byName = await CampOpsClient.find({
      isDeleted: false,
      name: { $in: missingNames },
    }).select('_id name code clientCode');
    if (byName?.length) attachClientCodesToMonitoringCamps(raw, byName);
  }
  return raw;
}

async function resolveDigestRecipients(clientIds = []) {
  const byEmail = new Map();
  for (const clientId of clientIds) {
    const { coordinators, managers } = await resolveCoordinatorStakeholders(clientId);
    for (const user of [...coordinators, ...managers]) {
      const email = String(user.email || '').trim().toLowerCase();
      if (!email) continue;
      if (!byEmail.has(email)) {
        byEmail.set(email, {
          email,
          name: trim(user.name || user.fullName || user.email) || email,
        });
      }
    }
  }
  return [...byEmail.values()];
}

/**
 * Build today's monitoring payload + analysis (no send).
 */
export async function buildCampMonitoringDigest({ now = new Date() } = {}) {
  const camps = await loadTodayMonitoringCamps(now);
  const payload = buildMonitoringPayload(camps, { now });
  const rendered = renderMonitoringDigestBody(payload);
  const clientIds = [
    ...new Set(payload.rows.map((row) => trim(row.clientId)).filter(Boolean)),
  ];
  return {
    ...rendered,
    payload,
    clientIds,
  };
}

/**
 * Queue the daily camp monitoring digest to Client Master coordinators + managers.
 * Dedupe: one email per recipient per IST date.
 */
export async function runCampMonitoringDigest({
  now = new Date(),
  force = false,
  actor = null,
} = {}) {
  if (!force && !shouldRunMonitoringDigest(now)) {
    return {
      sent: false,
      skipped: true,
      reason: 'before_digest_hour',
      hourIst: istDateTimeParts(now).hour,
      digestHourIst: MONITORING_DIGEST_HOUR_IST,
    };
  }

  if (!isEmailTransportConfigured() && process.env.MONITORING_DIGEST_ALLOW_UNCONFIGURED !== 'true') {
    return { sent: false, skipped: true, reason: 'smtp_not_configured' };
  }

  if (!(await isEmailRuleOn(MONITORING_DIGEST_TRIGGER))) {
    return { sent: false, skipped: true, reason: 'rule_off' };
  }

  const digest = await buildCampMonitoringDigest({ now });
  const recipients = await resolveDigestRecipients(digest.clientIds);

  if (!recipients.length) {
    return {
      sent: false,
      skipped: true,
      reason: 'no_recipients',
      date: digest.date,
      total: digest.total,
      attentionCount: digest.attentionCount,
    };
  }

  let queued = 0;
  let duplicates = 0;
  let failed = 0;
  for (const recipient of recipients) {
    try {
      const result = await queueEmail({
        triggerCode: MONITORING_DIGEST_TRIGGER,
        templateCode: 'important-digest',
        to: [recipient.email],
        payload: {
          subject: digest.subject,
          title: digest.title,
          periodLabel: digest.periodLabel,
          recipientName: recipient.name,
          digestHtml: digest.digestHtml,
          digestText: digest.digestText,
        },
        dedupeKey: `camp-monitoring-daily:${digest.date}:${recipient.email}`,
        priority: 'important',
        meta: {
          kind: 'camp_monitoring_daily',
          date: digest.date,
          total: digest.total,
          attentionCount: digest.attentionCount,
        },
        actor,
      });
      if (result.queued) queued += 1;
      else if (result.duplicate) duplicates += 1;
    } catch {
      failed += 1;
    }
  }

  return {
    sent: queued > 0,
    date: digest.date,
    total: digest.total,
    attentionCount: digest.attentionCount,
    recipients: recipients.length,
    queued,
    duplicates,
    failed,
    analysis: digest.analysis,
  };
}
