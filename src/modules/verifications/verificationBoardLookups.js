/**
 * Batched lookups for GET /verifications/board.
 *
 * The board used to run three queries per device, one after another
 * (verification record, holder contact, pending invite). With ~1,000 devices
 * that was ~3,000 sequential round trips — on a remote Mongo (Atlas) that is
 * tens of seconds. These helpers fetch each kind once for all devices.
 *
 * Results match the old per-device queries: the first matching document in
 * natural order wins, and anything the batch did not find falls back to the
 * original single-document query (records are still created when missing).
 */
import { VerificationRecord, VerificationInvite } from './verification.model.js';
import { Contact } from '../contacts/contact.model.js';
import { matchDocument } from '../../store/filedb.js';

const key = (value) => String(value?._id ?? value ?? '');

function firstBy(rows, field) {
  const map = new Map();
  for (const row of rows) {
    const k = key(row[field]);
    if (k && !map.has(k)) map.set(k, row);
  }
  return map;
}

/**
 * Prefetch verification records and holder contacts for the board's devices.
 * @returns {Promise<{ recordByAsset: Map<string, object>, contactById: Map<string, object> }>}
 */
export async function prefetchBoardLookups(campaign, assets) {
  const assetIds = assets.map((a) => a._id).filter((id) => id != null);
  const contactIds = [...new Set(assets.map((a) => a.contactId).filter(Boolean))];
  const [records, contacts] = await Promise.all([
    assetIds.length
      ? VerificationRecord.find({ campaignId: campaign._id, assetId: { $in: assetIds }, isDeleted: false })
      : [],
    contactIds.length ? Contact.find({ _id: { $in: contactIds }, isDeleted: false }) : [],
  ]);
  return {
    recordByAsset: firstBy(records, 'assetId'),
    contactById: firstBy(contacts, '_id'),
  };
}

/** Pending invites for these records, grouped by record id (natural order kept). */
export async function prefetchPendingInvites(records) {
  const recordIds = records.map((r) => r._id).filter((id) => id != null);
  const byRecord = new Map();
  if (!recordIds.length) return byRecord;
  const invites = await VerificationInvite.find({
    recordId: { $in: recordIds },
    status: 'PENDING',
    isDeleted: false,
  });
  for (const invite of invites) {
    const k = key(invite.recordId);
    if (!byRecord.has(k)) byRecord.set(k, []);
    byRecord.get(k).push(invite);
  }
  return byRecord;
}

/** First pending invite for this record and round — same rule as the old find()[0]. */
export function pickPendingInvite(invitesByRecord, record, round) {
  const list = invitesByRecord.get(key(record._id)) || [];
  return list.find((invite) => matchDocument(invite, { round })) || null;
}

export { key as boardLookupKey };
