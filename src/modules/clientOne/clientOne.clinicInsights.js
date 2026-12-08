/**
 * Client One — Clinic Insights (client-facing Sab Theek / Camp-wise Monitoring).
 * Reuses monitoring projection; scopes by programme + organogram raised-by rules.
 */

import { toSignedUploadUrl } from '../files/file.routes.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import {
  buildMonitoringPayload,
  isMonitoringCohortCamp,
} from '../campOps/campOps.monitoring.js';
import { istTodayIso } from '../campOps/istTime.js';
import { ClientOneMember } from './clientOne.model.js';
import { normalizeCampName } from '../campOps/campOps.constants.js';
import {
  actorCapabilities,
  collectDescendantIds,
  normalizeTier,
} from './clientOne.members.js';

function buildProgrammeCampFilter(access) {
  return {
    isDeleted: false,
    clientId: access.clientId,
    campaignType: String(access.programName || '').trim(),
    campaignName: normalizeCampName(access.campName || 'BMD'),
  };
}

const MEMBER_EMAIL_PREFIX = 'client-one-member:';

function trimStr(value) {
  return value == null ? '' : String(value).trim();
}

/** Resolve the Client One member who raised a camp (explicit field or createdByEmail). */
export function resolveCampRaisedByMemberId(camp = {}) {
  const explicit = trimStr(camp.clientOneRaisedByMemberId);
  if (explicit) return explicit;
  const email = trimStr(camp.createdByEmail);
  if (email.startsWith(MEMBER_EMAIL_PREFIX)) {
    return email.slice(MEMBER_EMAIL_PREFIX.length);
  }
  return '';
}

/**
 * SPOC / Zonal / HO / programme / preview → full programme cohort.
 * Regional / Area / Territory → camps raised by self + descendants only.
 */
export function resolveClinicInsightsScope(session = {}, members = []) {
  const caps = actorCapabilities(session);
  if (
    caps.role === 'preview'
    || caps.role === 'programme'
    || caps.role === 'ho'
    || caps.role === 'zonal'
  ) {
    return { mode: 'programme', memberIds: null };
  }

  const member = session.member;
  if (member?.source === 'client_master_spoc') {
    return { mode: 'programme', memberIds: null };
  }

  const tier = normalizeTier(member?.level || member?.designation);
  if (tier === 'zonal' || tier === 'ho') {
    return { mode: 'programme', memberIds: null };
  }

  const rootId = caps.actorMemberId || (member?._id ? String(member._id) : '');
  if (!rootId) {
    return { mode: 'raised_by', memberIds: [] };
  }

  const allowed = collectDescendantIds(members, rootId);
  allowed.add(rootId);
  return { mode: 'raised_by', memberIds: [...allowed] };
}

export function filterCampsForClinicInsights(camps = [], scope = { mode: 'programme' }) {
  const list = Array.isArray(camps) ? camps : [];
  if (scope.mode !== 'raised_by') return list;
  const allowed = new Set((scope.memberIds || []).map(String));
  if (!allowed.size) return [];
  return list.filter((camp) => {
    const raisedBy = resolveCampRaisedByMemberId(camp);
    return raisedBy && allowed.has(String(raisedBy));
  });
}

/** Strip internal ops fields; keep client-safe monitoring insights. */
export function toClinicInsightsRow(row = {}) {
  return {
    campId: row.campId || '',
    campDate: row.campDate || '',
    city: row.city || '',
    state: row.state || '',
    campName: row.campName || '',
    division: row.division || row.programName || '',
    hcwName: row.hcwName || '',
    hcwCategory: row.hcwCategory || '',
    scheduledStartTime: row.scheduledStartTime || '',
    inTime: row.inTime || '',
    punctuality: row.punctuality || '',
    selfieStatus: row.selfieStatus || '',
    selfieUploadedAt: row.selfieUploadedAt || '',
    inTimeSelfieUrl: row.inTimeSelfieUrl
      ? toSignedUploadUrl(row.inTimeSelfieUrl)
      : '',
    locationStatus: row.locationStatus || '',
    locationLabel: row.locationLabel || '',
    distanceMeters: row.distanceMeters,
    attendanceStatus: row.attendanceStatus || '',
    attendanceLabel: row.attendanceLabel || '',
    exceptions: Array.isArray(row.exceptions)
      ? row.exceptions.map((ex) => ({
        code: ex.code,
        label: ex.label,
        detail: ex.detail,
      }))
      : [],
    attentionRequired: row.attentionRequired === true,
  };
}

/**
 * Same-day Clinic Insights payload for the authenticated Client One session.
 */
export async function buildClientOneClinicInsights(session, { filters = {}, now = new Date() } = {}) {
  const access = session?.access;
  if (!access?.clientId) {
    return {
      date: istTodayIso(now),
      scope: { mode: 'programme' },
      summary: {
        total: 0,
        selfiesUploaded: 0,
        awaitingUpload: 0,
        attentionRequired: 0,
        byException: {},
      },
      rows: [],
    };
  }

  const today = istTodayIso(now);
  const filter = {
    ...buildProgrammeCampFilter(access),
    campDate: today,
  };

  const camps = await CampOpsCamp.find(filter)
    .select([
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
      'createdByEmail',
      'clientOneRaisedByMemberId',
    ].join(' '))
    .limit(2000);

  const raw = (camps || []).map((row) => (row?.toObject ? row.toObject() : row));
  const memberRows = access.clientMasterId
    ? await ClientOneMember.find({ clientMasterId: access.clientMasterId })
    : [];
  const members = Array.isArray(memberRows) ? memberRows : [];
  const scope = resolveClinicInsightsScope(session, members);
  const scopedCamps = filterCampsForClinicInsights(raw, scope);

  const payload = buildMonitoringPayload(scopedCamps, { now, filters });
  return {
    date: payload.date,
    scope: {
      mode: scope.mode,
      memberCount: scope.mode === 'raised_by' ? (scope.memberIds?.length || 0) : null,
    },
    summary: payload.summary,
    rows: payload.rows.map(toClinicInsightsRow),
  };
}

export { isMonitoringCohortCamp };
