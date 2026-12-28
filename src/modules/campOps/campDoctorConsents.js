/**
 * Register of doctors who gave camp consent: name, contact number, state and date of consent.
 * One row for each time a doctor agreed; camps that reused a yearly consent are only counted.
 * Shows full phone numbers, so Admin and Super Admin only (see the routes).
 */
import { MAX_EXPORT_ROWS } from '../../utils/spreadsheetLimits.js';
import { AppError } from '../../utils/helpers.js';
import { formatDate } from '../../utils/dateFormat.js';
import { unsealExecutionToken } from './campExecute.service.js';
import { CONSENT_STATUS } from './campConsent.constants.js';
import { CampOpsCamp, CampOpsConsent } from './campOps.model.js';

const HEADERS = ['Doctor Name', 'Contact Number', 'State', 'Date of Consent', 'Client', 'Division', 'Method', 'Camp ID', 'How', 'Status', 'Valid Till', 'Later Camps Covered'];
const STATUS_TEXT = { active: 'Active', expired: 'Expired', stopped: 'Stopped', one_camp: 'One camp only' };

function statusOf(row, now) {
  if (row.status === CONSENT_STATUS.PAPER || !row.validUntil) return 'one_camp';
  if (row.withdrawnAt) return 'stopped';
  return row.validUntil > now ? 'active' : 'expired';
}

/** Newest first. `maySee(camp)` limits it to some camps; null means every camp. */
export async function doctorConsentList(maySee = null) {
  const all = await CampOpsConsent.find({
    role: 'doctor', status: { $in: [CONSENT_STATUS.VERIFIED, CONSENT_STATUS.PAPER, CONSENT_STATUS.ON_RECORD] },
  });
  const reused = new Map();
  for (const row of all) if (row.reusedFromId) reused.set(row.reusedFromId, (reused.get(row.reusedFromId) || 0) + 1);
  const given = all.filter((row) => !row.reusedFromId);
  // Never show or hand over a list that silently misses doctors.
  if (given.length > MAX_EXPORT_ROWS) throw new AppError(`More than ${MAX_EXPORT_ROWS.toLocaleString('en-IN')} consents. Ask for this list to be split by date.`, 400, 'TOO_MANY');
  const camps = await CampOpsCamp.find({ _id: { $in: [...new Set(given.map((row) => row.campRefId))] } }).select('_id clientId clientName campaignType campaignName');
  const campOf = new Map(camps.map((camp) => [String(camp._id), camp]));
  const now = new Date().toISOString();
  const givenAt = (row) => row.agreedAt || row.completedAt || '';
  return given
    .filter((row) => !maySee || maySee(campOf.get(String(row.campRefId))))
    .sort((a, b) => String(givenAt(b)).localeCompare(String(givenAt(a))))
    .map((row) => ({
      id: String(row._id),
      doctorName: row.name || '',
      mobile: String(unsealExecutionToken(row.mobileSealed) || '').replace(/\D/g, '').slice(-10),
      state: row.state || '',
      consentDate: formatDate(givenAt(row)),
      clientName: campOf.get(String(row.campRefId))?.clientName || '',
      // Camps keep Division / Therapy and Method under these older names.
      division: campOf.get(String(row.campRefId))?.campaignType || '',
      method: campOf.get(String(row.campRefId))?.campaignName || '',
      campId: row.campId || '',
      how: row.status === CONSENT_STATUS.PAPER ? 'Signed paper form' : 'By code',
      status: statusOf(row, now),
      validTill: row.validUntil ? formatDate(row.validUntil) : '',
      laterCamps: reused.get(String(row._id)) || 0,
    }));
}

/** `ids` keeps only those consents. */
export async function doctorConsentExport(ids = null, maySee = null) {
  const rows = (await doctorConsentList(maySee)).filter((row) => !ids || ids.includes(row.id));
  if (!rows.length) throw new AppError(ids ? 'These consents are no longer in the list. Refresh the page.' : 'No doctor consents yet', 404, 'NOT_FOUND');
  return {
    headers: HEADERS,
    rows: rows.map((row) => [
      row.doctorName, row.mobile, row.state, row.consentDate, row.clientName, row.division, row.method, row.campId, row.how, STATUS_TEXT[row.status], row.validTill, row.laterCamps,
    ]),
  };
}
