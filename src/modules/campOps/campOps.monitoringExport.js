/** Excel columns of the Sab Theek export, one row per camp. */

import { formatDate, formatDateTime, formatTime } from '../../utils/dateFormat.js';

const SELFIE_LABEL = { uploaded: 'Uploaded', awaiting: 'Awaiting', missing: 'Missing' };
const LOCATION_LABEL = {
  matched: 'Matched',
  mismatch: 'Mismatch',
  unavailable: 'GPS unavailable',
  no_selfie_gps: 'No GPS on selfie',
  pending: 'Awaiting selfie',
};

const COLUMNS = [
  ['Camp Date', (row) => (row.campDate ? formatDate(row.campDate) : '')],
  ['Camp ID', (row) => row.campId],
  ['Client Name', (row) => row.clientName],
  ['Client Code', (row) => row.clientCode],
  ['Division / Therapy', (row) => row.division],
  ['Method', (row) => row.campName],
  ['HCW Name', (row) => row.hcwName],
  ['HCW Category', (row) => row.hcwCategory],
  ['Doctor Name', (row) => row.doctorName],
  ['City', (row) => row.city],
  ['State', (row) => row.state],
  ['Scheduled Time', (row) => formatTime(row.scheduledStartTime) || row.scheduledStartTime],
  ['Selfie Status', (row) => SELFIE_LABEL[row.selfieStatus]],
  ['Selfie Uploaded At', (row) => (row.selfieUploadedAt ? formatDateTime(row.selfieUploadedAt) : '')],
  ['Location', (row) => LOCATION_LABEL[row.locationStatus]],
  ['Distance From Clinic (m)', (row) => row.distanceMeters],
  ['Attendance', (row) => row.attendanceLabel],
  ['Punctuality', (row) => (row.selfieStatus === 'uploaded' ? row.punctuality : '')],
  ['Alerts', (row) => (row.exceptions || []).map((e) => e.label).join(', ')],
];

export const MONITORING_EXPORT_HEADERS = COLUMNS.map(([header]) => header);

/** @param {object} row from buildMonitoringPayload */
export function monitoringExportRow(row) {
  return COLUMNS.map(([, value]) => value(row) ?? '');
}
