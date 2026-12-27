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
import { ATTENTION, FONT, INK, ON_TRACK, RULE, buttonHtml as linkButtonHtml, escapeHtml } from '../emailCenter/emailLayout.js';
import { isEmailRuleOn, isEmailTransportConfigured, queueEmail } from '../emailCenter/emailCenter.service.js';

/** Send once after this hour IST (18:00). */
export const MONITORING_DIGEST_HOUR_IST = 18;

export const MONITORING_DIGEST_TRIGGER = 'camp-monitoring-daily-digest';
export const UNASSIGNED_CAMPS_TRIGGER = 'camp-monitoring-unassigned';

/** Gmail cuts off an email over about 102 KB. On-track camps stop being listed before that; attention camps never do. */
const DIGEST_BODY_LIMIT = 84_000;
const ON_TRACK_LIMIT = 40;

const MUTED = 'font-size:13px;color:#51647A;';
const ATTENTION_TEXT = '#9A4A00';

/** Exceptions in the order the email shows them. */
const EXCEPTION_LABEL = {
  [MONITORING_EXCEPTION.MISSING_IN_SELFIE]: 'Missing in selfie',
  [MONITORING_EXCEPTION.POOR_PUNCTUALITY]: 'Irregular punctuality',
  [MONITORING_EXCEPTION.GPS_MISMATCH]: 'GPS mismatch',
  [MONITORING_EXCEPTION.GPS_UNAVAILABLE]: 'GPS unavailable',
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

function trim(value) {
  return value == null ? '' : String(value).trim();
}

function formatExceptionList(exceptions = []) {
  if (!exceptions.length) return 'None';
  return exceptions.map((ex) => ex.label || MONITORING_EXCEPTION_LABEL[ex.code] || ex.code).join(', ');
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** 2026-12-26 → 26 December 2026 */
function longDate(iso) {
  const day = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(day.getTime())
    ? iso
    : day.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function exceptionCounts(byException = {}) {
  return Object.keys(EXCEPTION_LABEL)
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

const cellHtml = (html, style = '') => `<td valign="top" style="${FONT}padding:11px 12px 11px 0;border-bottom:1px solid ${RULE};font-size:14px;line-height:20px;color:${INK};${style}">${html}</td>`;
const mutedHtml = (text) => `<br><span style="${MUTED}">${escapeHtml(text)}</span>`;

/** The day in one bar: the amber share needs attention, the teal share is on track. */
function splitBarHtml(attention, total, selfies) {
  // One camp out of many still shows in the bar.
  const share = attention && attention < total
    ? Math.min(99, Math.max(1, Math.round((attention / total) * 100)))
    : (attention && 100);
  const part = (color, width) => (width
    ? `<td width="${width}%" bgcolor="${color}" style="background:${color};height:10px;font-size:0;line-height:0;">&nbsp;</td>`
    : '');
  const key = (color, text) => `<span style="white-space:nowrap;margin-right:22px;"><span style="color:${color};">&#9632;</span> ${text}</span> `;
  return [
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>',
    part(ATTENTION, share), part(ON_TRACK, 100 - share), '</tr></table>',
    `<p style="${FONT}margin:10px 0 0;font-size:14px;line-height:24px;color:${INK};">`,
    key(ATTENTION, `${attention} need${attention === 1 ? 's' : ''} attention`),
    key(ON_TRACK, `${total - attention} on track`),
    `<span style="white-space:nowrap;">Selfies uploaded: ${selfies} of ${total}</span></p>`,
  ].join('');
}

function exceptionFiguresHtml(byException = {}) {
  const cells = Object.entries(EXCEPTION_LABEL).map(([code, label], i) => {
    const count = Number(byException[code]) || 0;
    return [
      `<td class="fig" width="25%" valign="top" style="${FONT}padding:2px 8px 2px ${i ? 16 : 0}px;${i ? `border-left:1px solid ${RULE};` : ''}color:${count ? INK : '#51647A'};">`,
      `<div style="font-size:24px;line-height:30px;font-weight:600;">${count}</div>`,
      `<div style="font-size:13px;line-height:18px;">${label}</div></td>`,
    ].join('');
  });
  return `<table role="presentation" class="figs" width="100%" cellspacing="0" cellpadding="0" style="margin-top:22px;"><tr>${cells.join('')}</tr></table>`;
}

function campRowHtml(row) {
  const problems = (row.exceptions || [])
    .map((ex) => escapeHtml(EXCEPTION_LABEL[ex.code] || ex.label || ex.code))
    .join('<br>');
  const selfie = { uploaded: 'Uploaded', awaiting: 'Awaited', missing: 'Missing' }[row.selfieStatus] || '—';
  return [
    '<tr class="camp">',
    cellHtml(`<b>${escapeHtml(row.campId || '—')}</b>${mutedHtml(`${row.scheduledStartTime || row.startTime || '—'}, ${row.city || '—'}`)}`),
    cellHtml(`${escapeHtml(row.clientName || '—')}${mutedHtml(trim(row.division || row.programName || row.campaignType) || '—')}`),
    cellHtml(escapeHtml(row.hcwName || 'Unassigned')),
    problems
      ? cellHtml(problems, `font-weight:600;color:${ATTENTION_TEXT};`)
      : cellHtml(`<span class="lbl" style="display:none;">Selfie: </span>${selfie}`),
    '</tr>',
  ].join('');
}

const campColumns = (last) => [['Camp', '23%'], ['Client', '33%'], ['HCW', '22%'], [last, '22%']];

function campTableHtml(title, rowsHtml, columns) {
  const head = columns
    .map(([name, width]) => `<th align="left" width="${width}" style="${FONT}padding:0 12px 8px 0;border-bottom:2px solid ${INK};font-size:13px;line-height:18px;font-weight:600;color:#51647A;">${name}</th>`)
    .join('');
  return [
    `<h2 style="${FONT}margin:32px 0 12px;font-size:18px;line-height:24px;font-weight:600;color:${INK};">${title}</h2>`,
    '<table class="camps" width="100%" cellspacing="0" cellpadding="0">',
    `<thead><tr>${head}</tr></thead><tbody>${rowsHtml.join('')}</tbody></table>`,
  ].join('');
}

function buttonHtml(label, path) {
  const origin = String(primaryClientOrigin() || '').replace(/\/$/, '');
  return origin ? linkButtonHtml(label, escapeHtml(`${origin}${path}`)) : '';
}

/** Pure HTML/text body for the digest (injected into the camp-monitoring-digest template). */
export function renderMonitoringDigestBody(payload = {}) {
  const date = payload.date || istTodayIso();
  const summary = payload.summary || {};
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  const analysis = buildAnalysisLines(summary);
  const attentionRows = rows.filter((row) => row.attentionRequired);
  const clearRows = rows.filter((row) => !row.attentionRequired);

  const attention = attentionRows.length;
  let headline = `${attention} of ${plural(rows.length, 'camp')} need${attention === 1 ? 's' : ''} attention`;
  if (!attention) headline = { 1: 'Your camp is on track', 2: 'Both camps are on track' }[rows.length] || `All ${rows.length} camps are on track`;
  if (attention && rows.length === 1) headline = 'Your camp needs attention';
  if (!rows.length) headline = 'No camps to monitor today';

  let digestHtml;
  if (!rows.length) {
    digestHtml = `<p style="${FONT}margin:0;font-size:15px;line-height:22px;color:#0B2239;">${escapeHtml(analysis[0])}</p>`;
  } else {
    const top = [
      splitBarHtml(attention, rows.length, rows.filter((row) => row.selfieStatus === 'uploaded').length),
      attention ? exceptionFiguresHtml(summary.byException) : '',
      attention
        ? campTableHtml(`Needs attention (${attention})`, attentionRows.map(campRowHtml), campColumns('Problem'))
        : '',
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
      listed.length ? campTableHtml(`On track (${clearRows.length})`, listed, campColumns('Selfie')) : '',
      listed.length < clearRows.length ? more : '',
      buttonHtml('View full report', `/sab-theek?date=${encodeURIComponent(date)}`),
    ].join('');
  }

  const digestText = [
    `${headline}, ${longDate(date)}`,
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
    subject: `Camp monitoring, ${longDate(date)}: ${headline}`,
    title: headline,
    periodLabel: longDate(date),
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
    const programme = [trim(camp.campaignType) || 'Division not set', trim(camp.campaignName) || 'Camp type not set'].join(', ');
    const key = `${client}\0${programme}`.toLowerCase();
    if (!groups.has(key)) groups.set(key, { client, programme, camps: [] });
    groups.get(key).camps.push({
      id: trim(row.campId) || '—',
      details: [
        row.scheduledStartTime,
        row.city,
        row.hcwName,
      ].filter((part) => part && part !== '—').join(', '),
    });
  }
  const total = [...groups.values()].reduce((sum, group) => sum + group.camps.length, 0);
  const rowsHtml = [];
  let size = 0;
  let listed = 0;
  for (const group of groups.values()) {
    const lines = [];
    for (const camp of group.camps) {
      const line = `<div style="margin:0 0 6px;"><b>${escapeHtml(camp.id)}</b>${mutedHtml(camp.details)}</div>`;
      size += Buffer.byteLength(line);
      if (size > DIGEST_BODY_LIMIT) break;
      lines.push(line);
    }
    if (!lines.length) break;
    listed += lines.length;
    const row = `<tr class="camp">${cellHtml(`${escapeHtml(group.client)}${mutedHtml(group.programme)}`)}${cellHtml(lines.join(''))}</tr>`;
    size += Buffer.byteLength(row) - Buffer.byteLength(lines.join(''));
    rowsHtml.push(row);
  }

  const title = `${plural(total, 'camp')} ${total === 1 ? 'has' : 'have'} no assigned user`;
  const subject = `${title}, ${longDate(date)}`;
  return {
    date,
    total,
    subject,
    title,
    periodLabel: longDate(date),
    digestHtml: [
      campTableHtml('Programmes to fix', rowsHtml, [['Client and programme', '45%'], ['Camps', '55%']]),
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
