/**
 * Stage-1 daily email: Camp-wise Monitoring report for IST today + analysis.
 * Uses Sab Theek monitoring projection; sends via Email Centre queue.
 */

import { User } from '../users/user.model.js';
import { requiresTeamDataScope, resolveTeamMemberEmails } from '../users/userTeamScope.js';
import {
  collectAssignmentsForEmails,
  filterRowsByCampClientScope,
  parseAssignedUserEmails,
} from './campOps.clientAccess.js';
import { isCampAdmin } from './campOps.auth.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from './campOps.model.js';
import {
  MONITORING_EXCEPTION,
  MONITORING_EXCEPTION_LABEL,
  attachClientCodesToMonitoringCamps,
  buildMonitoringPayload,
  isMonitoringCohortCamp,
} from './campOps.monitoring.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { istDateTimeParts, istTodayIso } from './istTime.js';
import { isEmailRuleOn, isEmailTransportConfigured, queueEmail } from '../emailCenter/emailCenter.service.js';

/** Send once after this hour IST (18:00). */
export const MONITORING_DIGEST_HOUR_IST = 18;

export const MONITORING_DIGEST_TRIGGER = 'camp-monitoring-daily-digest';
export const UNASSIGNED_CAMPS_TRIGGER = 'camp-monitoring-unassigned';

/** Gmail cuts off an email over about 102 KB. On-track camps stop being listed before that; attention camps never do. */
const DIGEST_BODY_LIMIT = 84_000;
const ON_TRACK_LIMIT = 40;

/** Set on every cell: many mail apps drop styles from the page and body. */
const FONT = "font-family:'Segoe UI',Arial,sans-serif;";
const MUTED = 'font-size:12px;color:#51647A;';

/** Order used in the exception mix, with each exception's label colours. */
const EXCEPTION_STYLE = {
  [MONITORING_EXCEPTION.MISSING_IN_SELFIE]: { bg: '#FDE4E1', ink: '#8C1D18' },
  [MONITORING_EXCEPTION.POOR_PUNCTUALITY]: { bg: '#FFEBCC', ink: '#7A3E00' },
  [MONITORING_EXCEPTION.GPS_MISMATCH]: { bg: '#DCEBFC', ink: '#123F75' },
  [MONITORING_EXCEPTION.GPS_UNAVAILABLE]: { bg: '#E9E1FB', ink: '#3B2482' },
};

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

function exceptionCounts(byException = {}) {
  return Object.keys(EXCEPTION_STYLE)
    .map((code) => ({ code, label: MONITORING_EXCEPTION_LABEL[code] || code, count: Number(byException[code]) || 0 }))
    .filter(({ count }) => count > 0);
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
  const exceptionBits = exceptionCounts(by).map(({ label, count }) => `${label}: ${count}`);
  if (exceptionBits.length) {
    lines.push(`Exception mix — ${exceptionBits.join(' · ')}.`);
  }
  return lines;
}

const image = (name, size) => `<img src="cid:tylo-${name}" width="${size}" height="${size}" alt="" style="display:block;border:0;">`;

function summaryCard({ icon, bg, line, value, label, note }) {
  return [
    `<td class="kpi" width="24%" bgcolor="${bg}" valign="middle" style="background:${bg};border-radius:10px;padding:14px 10px;">`,
    '<table role="presentation" cellspacing="0" cellpadding="0"><tr>',
    `<td valign="middle" style="padding-right:10px;border-right:1px solid ${line};">${image(icon, 28)}</td>`,
    `<td valign="middle" style="${FONT}padding-left:10px;color:#0B2239;">`,
    `<div style="font-size:26px;line-height:28px;font-weight:700;">${value}</div>`,
    `<div style="font-size:13px;line-height:18px;font-weight:700;">${label}</div>`,
    `<div style="font-size:12px;line-height:16px;color:#3D5166;">${note}</div>`,
    '</td></tr></table></td>',
  ].join('');
}

function summaryCardsHtml(summary) {
  const total = Number(summary.total) || 0;
  const attention = Number(summary.attentionRequired) || 0;
  const awaiting = Number(summary.awaitingUpload) || 0;
  const exceptions = exceptionCounts(summary.byException).reduce((sum, { count }) => sum + count, 0);
  const cards = [
    { icon: 'tent', bg: '#E1F5EA', line: '#5FAE88', value: total, label: 'Camps Monitored', note: 'Today’s cohort' },
    { icon: 'photo', bg: '#E2F0FD', line: '#6FA3DB', value: Number(summary.selfiesUploaded) || 0, label: 'Selfies Uploaded', note: `${awaiting} awaiting / missing` },
    { icon: 'warning', bg: '#FFF0D9', line: '#E9A15C', value: attention, label: 'Need Attention', note: `${total ? Math.round((attention / total) * 100) : 0}% of cohort` },
    { icon: 'grid', bg: '#EEE8FC', line: '#9C8AD8', value: exceptions, label: 'Exceptions', note: `In ${attention} camp${attention === 1 ? '' : 's'}` },
  ];
  return `<table role="presentation" class="kpis" width="100%" cellspacing="0" cellpadding="0"><tr>${
    cards.map(summaryCard).join('<td class="gap" width="8" style="font-size:0;">&nbsp;</td>')
  }</tr></table>`;
}

function exceptionMixHtml(summary) {
  const counts = exceptionCounts(summary.byException);
  if (!counts.length) return '';
  const items = counts
    .map(({ label, count }) => `<span style="white-space:nowrap;">${escapeHtml(label)}: <strong>${count}</strong></span>`)
    .join(' <span style="color:#8A9BAD;">&nbsp;|&nbsp;</span> ');
  return [
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:14px;"><tr>',
    `<td bgcolor="#EDF1F6" style="${FONT}background:#EDF1F6;border-radius:8px;padding:12px 16px;font-size:13px;line-height:22px;color:#0B2239;">`,
    `<strong>Exception Mix:</strong>&nbsp; ${items}</td></tr></table>`,
  ].join('');
}

function campRowHtml(row) {
  const programme = [row.division, row.clientCode, row.programName || row.campaignType]
    .map(trim)
    // Division falls back to the programme name, so the same words can come twice.
    .filter((part, i, all) => part && all.indexOf(part) === i)
    .join(' · ');
  const timing = [row.punctuality, row.selfieStatus && `Selfie ${row.selfieStatus}`].filter(Boolean).join(' · ');
  const labels = (row.exceptions || []).map((ex) => {
    const { bg, ink } = EXCEPTION_STYLE[ex.code] || { bg: '#EDF1F6', ink: '#0B2239' };
    return `<span style="display:inline-block;margin:1px 0 3px;padding:3px 9px;border-radius:8px;background:${bg};color:${ink};font-size:12px;font-weight:700;white-space:nowrap;">${escapeHtml(ex.label || MONITORING_EXCEPTION_LABEL[ex.code] || ex.code)}</span>`;
  }).join('<br>');
  const cell = `<td valign="top" style="${FONT}padding:10px 12px;border-bottom:1px solid #DCE3EA;font-size:13px;line-height:18px;color:#0B2239;">`;
  const withIcon = (icon, html) => `<img src="cid:tylo-${icon}" width="13" height="13" alt="" style="border:0;vertical-align:-2px;"> ${html}`;
  return [
    '<tr class="camp">',
    cell, `<b>${escapeHtml(row.campId || '—')}</b><br><span style="${MUTED}">${escapeHtml(row.scheduledStartTime || row.startTime || '—')} – ${escapeHtml(row.city || '—')}</span></td>`,
    cell, `<b>${escapeHtml(row.clientName || '—')}</b><br><span style="${MUTED}">${escapeHtml(programme || '—')}</span></td>`,
    cell, withIcon('person', `<b>${escapeHtml(row.hcwName || 'Unassigned')}</b>`),
    timing ? `<br>${withIcon('clock', `<span style="${MUTED}">${escapeHtml(timing)}</span>`)}` : '', '</td>',
    cell, labels || `<span style="${MUTED}">None</span>`, '</td>',
    '</tr>',
  ].join('');
}

const CAMP_COLUMNS = [['Camp', '20%'], ['Client', '33%'], ['HCW / Timing', '27%'], ['Exception(s)', '20%']];

function campTableHtml(title, total, rowsHtml, columns = CAMP_COLUMNS) {
  const heading = `<h2 style="${FONT}margin:24px 0 10px;font-size:19px;line-height:24px;font-weight:700;color:#0B2239;">${title} (${total})</h2>`;
  if (!total) return `${heading}<p style="${FONT}margin:0;font-size:14px;color:#3D5166;">None.</p>`;
  const head = columns
    .map(([name, width]) => `<th align="left" width="${width}" bgcolor="#27455F" style="${FONT}padding:10px 12px;background:#27455F;font-size:13px;color:#FFFFFF;">${name}</th>`)
    .join('');
  return [
    heading,
    '<table class="camps" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #DCE3EA;border-bottom:0;border-radius:8px;overflow:hidden;">',
    `<thead><tr>${head}</tr></thead><tbody>${rowsHtml.join('')}</tbody></table>`,
  ].join('');
}

function buttonHtml(label, path) {
  const origin = String(primaryClientOrigin() || '').replace(/\/$/, '');
  if (!origin) return '';
  return [
    '<table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:24px;"><tr>',
    '<td bgcolor="#0B625C" style="background:#0B625C;border-radius:10px;">',
    `<a href="${escapeHtml(`${origin}${path}`)}" style="${FONT}display:inline-block;padding:13px 24px;font-size:15px;font-weight:700;color:#FFFFFF;text-decoration:none;">${label} &rarr;</a>`,
    '</td></tr></table>',
  ].join('');
}

/** Pure HTML/text body for the digest (injected into the camp-monitoring-digest template). */
export function renderMonitoringDigestBody(payload = {}) {
  const date = payload.date || istTodayIso();
  const summary = payload.summary || {};
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  const analysis = buildAnalysisLines(summary);
  const attentionRows = rows.filter((row) => row.attentionRequired);
  const clearRows = rows.filter((row) => !row.attentionRequired);

  let digestHtml;
  if (!rows.length) {
    digestHtml = `<p style="${FONT}margin:0;font-size:15px;line-height:22px;color:#0B2239;">${escapeHtml(analysis[0])}</p>`;
  } else {
    const top = [
      summaryCardsHtml(summary),
      exceptionMixHtml(summary),
      campTableHtml('Needs Attention', attentionRows.length, attentionRows.map(campRowHtml)),
    ].join('');
    const listed = [];
    let size = Buffer.byteLength(top);
    for (const row of clearRows.slice(0, ON_TRACK_LIMIT)) {
      const html = campRowHtml(row);
      size += Buffer.byteLength(html);
      if (size > DIGEST_BODY_LIMIT) break;
      listed.push(html);
    }
    const more = `<p style="${FONT}margin:8px 0 0;${MUTED}">Showing ${listed.length} of ${clearRows.length} on-track camps. Open the full report to see the rest.</p>`;
    digestHtml = [
      top,
      listed.length || !clearRows.length ? campTableHtml('On Track', clearRows.length, listed) : '',
      listed.length < clearRows.length ? more : '',
      buttonHtml('View Full Report', `/sab-theek?date=${encodeURIComponent(date)}`),
    ].join('');
  }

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

/** Body of the Admin email: camps in nobody's digest, grouped by the Client Master programme to fix. */
export function renderUnassignedCampsBody(camps = [], { now = new Date() } = {}) {
  const date = istTodayIso(now);
  const byId = new Map(camps.map((camp) => [String(camp._id), camp]));
  const groups = new Map();
  for (const row of buildMonitoringPayload(camps, { now }).rows) {
    const camp = byId.get(String(row._id)) || {};
    const client = trim(row.clientName) || 'Client not set';
    const programme = [trim(camp.campaignType) || 'Division not set', trim(camp.campaignName) || 'Camp type not set'].join(' · ');
    const key = `${client}\0${programme}`.toLowerCase();
    if (!groups.has(key)) groups.set(key, { client, programme, camps: [] });
    groups.get(key).camps.push({
      id: trim(row.campId) || '—',
      details: [
        `${row.scheduledStartTime || '—'} – ${row.city || '—'}`,
        row.hcwName,
        formatExceptionList(row.exceptions),
      ].filter((part) => part && part !== '—').join(' · '),
    });
  }
  const total = [...groups.values()].reduce((sum, group) => sum + group.camps.length, 0);
  const cell = `<td valign="top" style="${FONT}padding:10px 12px;border-bottom:1px solid #DCE3EA;font-size:13px;line-height:18px;color:#0B2239;">`;

  const rowsHtml = [];
  let size = 0;
  let listed = 0;
  for (const group of groups.values()) {
    const lines = [];
    for (const camp of group.camps) {
      const line = `<div style="margin:0 0 6px;"><b>${escapeHtml(camp.id)}</b><br><span style="${MUTED}">${escapeHtml(camp.details)}</span></div>`;
      size += Buffer.byteLength(line);
      if (size > DIGEST_BODY_LIMIT) break;
      lines.push(line);
    }
    if (!lines.length) break;
    listed += lines.length;
    const row = `<tr class="camp">${cell}<b>${escapeHtml(group.client)}</b><br><span style="${MUTED}">${escapeHtml(group.programme)}</span></td>${cell}${lines.join('')}</td></tr>`;
    size += Buffer.byteLength(row) - Buffer.byteLength(lines.join(''));
    rowsHtml.push(row);
  }

  const subject = `${total} camp${total === 1 ? '' : 's'} with no assigned user — ${date}`;
  return {
    date,
    total,
    subject,
    title: 'Camps nobody is assigned to',
    periodLabel: date,
    digestHtml: [
      campTableHtml('Camps', total, rowsHtml, [['Client Master programme', '45%'], ['Camps', '55%']]),
      listed < total
        ? `<p style="${FONT}margin:8px 0 0;${MUTED}">Showing ${listed} of ${total} camps. Open Sab Theek to see the rest.</p>`
        : '',
      buttonHtml('Open Client Master', '/camps/client-masters'),
    ].join(''),
    digestText: [
      subject,
      'These camps were in nobody’s Camp Monitoring email, because no active user is assigned to their programme.',
      'To fix this, add an Assigned User to each programme in Client Master, and check its division and camp type are filled in.',
      ...[...groups.values()].flatMap((group) => [
        '',
        `${group.client} | ${group.programme}`,
        ...group.camps.map((camp) => `- ${camp.id} | ${camp.details}`),
      ]),
    ].join('\n'),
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

/**
 * Who gets the digest, each with only the camps they may see:
 * - Client Master assigned users: camps of their own programmes.
 * - Their reporting managers: their own camps plus those of everyone reporting to them, at any level.
 * People with no camps today are left out. `unassigned` is the camps nobody gets; `admins` are told about them.
 */
export async function resolveDigestAudience(camps = []) {
  if (!camps.length) return { recipients: [], unassigned: [], admins: [] };
  const [masters, users] = await Promise.all([
    CampOpsClientMaster.find({ isDeleted: false }),
    User.find({ isDeleted: false, isActive: true }),
  ]);
  const emailOf = (user) => trim(user.email).toLowerCase();
  const assignedEmails = new Set(masters.flatMap((master) => parseAssignedUserEmails(master.assignedUserEmails)));
  const coordinators = users.filter((user) => assignedEmails.has(emailOf(user)));
  const managerIds = new Set(coordinators.map((user) => user.reportingManagerId).filter(Boolean).map(String));

  const recipients = [];
  const covered = new Set();
  for (const user of users) {
    const email = emailOf(user);
    const isManager = managerIds.has(String(user._id));
    if (!email || !(isManager || assignedEmails.has(email))) continue;
    const emails = isManager ? [email, ...(await resolveTeamMemberEmails(user._id))] : [email];
    const { assignments } = collectAssignmentsForEmails(masters, emails);
    const own = filterRowsByCampClientScope(camps, assignments, { camp: true });
    if (!own.length) continue;
    own.forEach((camp) => covered.add(camp));
    recipients.push({ email, name: trim(user.name || user.fullName) || email, camps: own });
  }
  return {
    recipients,
    unassigned: camps.filter((camp) => !covered.has(camp)),
    // Team Leaders are Admins too, but the app limits them to their own team's camps.
    admins: users
      .filter((user) => emailOf(user) && isCampAdmin(user) && !requiresTeamDataScope(user))
      .map((user) => ({ email: emailOf(user), name: trim(user.name || user.fullName) || emailOf(user) })),
  };
}

/**
 * Build today's monitoring payload + analysis (no send).
 * `assignments` limits it to those programmes; null means every camp.
 */
export async function buildCampMonitoringDigest({ now = new Date(), assignments = null } = {}) {
  const camps = filterRowsByCampClientScope(await loadTodayMonitoringCamps(now), assignments, { camp: true });
  const payload = buildMonitoringPayload(camps, { now });
  return {
    ...renderMonitoringDigestBody(payload),
    payload,
    clientIds: [...new Set(payload.rows.map((row) => trim(row.clientId)).filter(Boolean))],
  };
}

/** Tell Admins about today's camps that nobody received. One email per Admin per IST date. */
async function queueUnassignedCampsEmail({ camps, admins, now, actor }) {
  if (!camps.length || !admins.length || !(await isEmailRuleOn(UNASSIGNED_CAMPS_TRIGGER))) return 0;
  const { date, total, ...body } = renderUnassignedCampsBody(camps, { now });
  let queued = 0;
  for (const admin of admins) {
    try {
      const result = await queueEmail({
        triggerCode: UNASSIGNED_CAMPS_TRIGGER,
        templateCode: 'camp-monitoring-unassigned',
        to: [admin.email],
        payload: { ...body, recipientName: admin.name },
        dedupeKey: `camp-monitoring-unassigned:${date}:${admin.email}`,
        priority: 'important',
        meta: { kind: 'camp_monitoring_unassigned', date, total },
        actor,
      });
      if (result.queued) queued += 1;
    } catch (err) {
      console.error('[camp-monitoring-digest] admin list failed:', err.message);
    }
  }
  return queued;
}

/**
 * Queue the daily camp monitoring digest: each coordinator and manager gets only their own camps.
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

  // Only camps the report itself counts, so nobody is sent an empty report.
  const camps = (await loadTodayMonitoringCamps(now)).filter((camp) => isMonitoringCohortCamp(camp, now));
  const digest = renderMonitoringDigestBody(buildMonitoringPayload(camps, { now }));
  const { recipients, unassigned, admins } = await resolveDigestAudience(camps);
  const adminsQueued = await queueUnassignedCampsEmail({ camps: unassigned, admins, now, actor });

  if (!recipients.length) {
    return {
      sent: false,
      skipped: true,
      reason: 'no_recipients',
      date: digest.date,
      total: digest.total,
      attentionCount: digest.attentionCount,
      unassigned: unassigned.length,
      adminsQueued,
    };
  }

  let queued = 0;
  let duplicates = 0;
  let failed = 0;
  for (const recipient of recipients) {
    try {
      const own = renderMonitoringDigestBody(buildMonitoringPayload(recipient.camps, { now }));
      const result = await queueEmail({
        triggerCode: MONITORING_DIGEST_TRIGGER,
        templateCode: 'camp-monitoring-digest',
        to: [recipient.email],
        payload: {
          subject: own.subject,
          title: own.title,
          periodLabel: own.periodLabel,
          recipientName: recipient.name,
          digestHtml: own.digestHtml,
          digestText: own.digestText,
        },
        dedupeKey: `camp-monitoring-daily:${digest.date}:${recipient.email}`,
        priority: 'important',
        meta: {
          kind: 'camp_monitoring_daily',
          date: digest.date,
          total: own.total,
          attentionCount: own.attentionCount,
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
    unassigned: unassigned.length,
    adminsQueued,
    queued,
    duplicates,
    failed,
    analysis: digest.analysis,
  };
}
