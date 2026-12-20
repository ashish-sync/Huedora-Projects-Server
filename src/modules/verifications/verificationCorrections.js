/**
 * Correcting and deleting a saved verification (Verification One → Edit / Delete).
 *
 * Edit changes what a person typed or judged. The evidence — photos, GPS, date and who verified —
 * never changes; a round with wrong evidence is deleted and done again.
 * Delete removes completed rounds, so they are due again. The device itself is never touched beyond
 * its "last verified" details, and the full record is kept in the deletion history.
 */
import { AppError } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { PHYSICAL_CHECK, FUNCTIONALITY_CHECK } from '../../config/constants.js';
import { Asset } from '../assets/asset.model.js';
import { commitUserSoftDeletion } from '../deletion/deletionRemark.js';
import { VerificationRecord, VerificationInvite, VerificationActivity } from './verification.model.js';
import { logVerificationActivity } from './verification.service.js';

const TEXT_FIELDS = { custodianName: 200, custodianContact: 200, currentLocation: 200, zone: 200, callRemark: 1000 };
const ROUND_KEYS = ['round1', 'round2'];
const isDone = (round) => Boolean(round?.verifiedOn);
const roundNumber = (key) => (key === 'round1' ? 1 : 2);

function trail(record, { round = null, action, actor, message, meta }) {
  return logVerificationActivity({
    recordId: record._id,
    assetId: record.assetId,
    campaignId: record.campaignId,
    periodKey: record.periodKey,
    round,
    action,
    actor,
    message,
    meta,
  });
}

/** "Last verified" must not point at a round that was deleted. */
async function refreshLastVerified(assetId, removedDates) {
  const asset = assetId ? await Asset.findOne({ _id: assetId, isDeleted: false }) : null;
  if (!asset || !removedDates.includes(asset.lastVerifiedAt)) return;
  const records = await VerificationRecord.find({ assetId, isDeleted: false });
  const left = records
    .flatMap((r) => ROUND_KEYS.filter((key) => isDone(r[key])).map((key) => ({ at: r[key].verifiedOn, period: r.periodKey })))
    .sort((a, b) => new Date(b.at) - new Date(a.at));
  asset.lastVerifiedAt = left[0]?.at || null;
  asset.lastVerifiedPeriod = left[0]?.period || null;
  // Blank values are ignored on save unless they are named.
  await asset.save({ clearKeys: ['lastVerifiedAt', 'lastVerifiedPeriod'] });
}

export async function editVerification({ record, body = {}, actor, requestId }) {
  if (!ROUND_KEYS.some((key) => isDone(record[key]))) {
    throw new AppError('Nothing has been verified yet, so there is nothing to edit', 400, 'NOT_VERIFIED');
  }
  const before = {};
  const after = {};
  const patch = {};

  for (const [field, max] of Object.entries(TEXT_FIELDS)) {
    if (body[field] === undefined) continue;
    const value = String(body[field] ?? '').trim();
    if (value.length > max) throw new AppError(`${field} must be at most ${max} characters`, 400, 'VALIDATION_ERROR');
    if (value === String(record[field] || '')) continue;
    before[field] = record[field] || '';
    after[field] = value;
    patch[field] = value;
  }

  for (const key of ROUND_KEYS) {
    const change = body[key];
    if (change === undefined || change === null) continue;
    if (!isDone(record[key])) throw new AppError(`Round ${roundNumber(key)} is not complete`, 400, 'NOT_VERIFIED');
    const physical = change.physical ?? record[key].physical;
    const functionality = change.functionality ?? record[key].functionality;
    if (!PHYSICAL_CHECK.includes(physical) || !FUNCTIONALITY_CHECK.includes(functionality)) {
      throw new AppError('Invalid physical/functionality value', 400, 'VALIDATION_ERROR');
    }
    if (physical === record[key].physical && functionality === record[key].functionality) continue;
    before[key] = { physical: record[key].physical, functionality: record[key].functionality };
    after[key] = { physical, functionality };
    patch[key] = { ...record[key], physical, functionality };
  }

  if (!Object.keys(patch).length) return record;

  Object.assign(record, patch, { updatedBy: actor?._id || record.updatedBy });
  await record.save({ clearKeys: Object.keys(patch).filter((key) => patch[key] === '') });

  const labels = {
    custodianName: 'custodian name',
    custodianContact: 'custodian contact',
    currentLocation: 'location',
    zone: 'zone',
    callRemark: 'remarks',
    round1: 'round 1 condition',
    round2: 'round 2 condition',
  };
  await trail(record, {
    action: 'EDITED',
    actor,
    message: `Changed ${Object.keys(after).map((key) => labels[key]).join(', ')}`,
    meta: { before, after },
  });
  await writeAudit({
    actorId: actor?._id || null,
    actorEmail: actor?.email || null,
    action: 'VERIFICATION.EDIT',
    entityType: 'VerificationRecord',
    entityId: record._id,
    before,
    after,
    requestId,
  });
  return record;
}

/** @param {'latest'|'all'} scope the last completed round, or every round of the month */
export async function deleteVerification({ req, record, scope = 'latest' }) {
  if (!['latest', 'all'].includes(scope)) throw new AppError('scope must be latest or all', 400, 'VALIDATION_ERROR');
  const done = ROUND_KEYS.filter((key) => isDone(record[key]));
  if (!done.length) throw new AppError('Nothing has been verified yet, so there is nothing to delete', 400, 'NOT_VERIFIED');
  const removed = scope === 'all' ? done : done.slice(-1);
  const removedDates = removed.map((key) => record[key].verifiedOn);
  const actor = req.user;

  // The month's record stays, so its call logs and trail are kept; only the rounds are emptied.
  const { deletionReason } = await commitUserSoftDeletion({
    req,
    collection: 'verification_records',
    doc: record,
    before: record.toObject ? record.toObject() : { ...record },
    module: 'verifications',
    entityType: 'VerificationRecord',
    action: 'VERIFICATION.DELETE',
    mutate: (doc) => {
      doc.isDeleted = false;
      doc.deletedAt = null;
      doc.deletedBy = null;
      doc.deletionReason = null;
      for (const key of removed) doc[key] = {};
      doc.status = 'IN_PROGRESS';
      doc.finalStatus = null;
      if (removed.length === done.length) {
        for (const field of Object.keys(TEXT_FIELDS)) doc[field] = '';
      }
    },
  });

  const invites = await VerificationInvite.find({ recordId: record._id, status: 'PENDING', isDeleted: false });
  for (const invite of invites) {
    invite.status = 'CANCELLED';
    await invite.save();
  }

  // Deleted checks stay in the trail but no longer count in the board's totals.
  const checks = await VerificationActivity.find({ recordId: record._id, action: { $in: ['MANUAL_VERIFY', 'SELF_VERIFY'] } });
  for (const check of checks) {
    if (check.voided || !removed.some((key) => roundNumber(key) === Number(check.round))) continue;
    check.voided = true;
    await check.save();
  }

  await refreshLastVerified(record.assetId, removedDates);

  const names = removed.map((key) => `Round ${roundNumber(key)}`).join(' and ');
  await trail(record, {
    round: removed.length === 1 ? roundNumber(removed[0]) : null,
    action: 'DELETED',
    actor,
    message: `${names} deleted: ${deletionReason}`,
    meta: { removed, deletionReason },
  });
  return { record, removed: removed.map(roundNumber) };
}
