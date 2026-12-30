/** What has been packed for a Goods Issuance Request. Request One and Movement One both ask here. */
import { AppError } from '../../utils/helpers.js';
import { AssetEvent } from '../assets/assetEvent.model.js';
import { Asset } from '../assets/asset.model.js';
import { findPerson } from '../contacts/contactWorkers.js';
import { LogisticsInOutEntry } from '../logistics/logistics.model.js';
import { AssetRequest, normalizeLogisticsKind } from './assetRequest.model.js';

const text = (value) => (value == null ? '' : String(value).trim());
const CLOSED = ['Delivered', 'RTO', 'Closed'];

export const lineIdOf = (line, index) => line?.lineId || `legacy-line-${index + 1}`;

/** Recalled goods come back into stock; everything else leaves it. */
export function entryTypeForRequest(request) {
  return normalizeLogisticsKind(request?.logisticsKind) === 'Recall / Pickup' ? 'Return' : 'Outward';
}

export function packedEntries(requestId) {
  return LogisticsInOutEntry.find({ assetRequestId: requestId, isDeleted: false });
}

/** Sent by courier and still without the AWB that Issue gives it. */
export function waitsForAwb(entry) {
  return (
    !text(entry.awbNumber) &&
    !CLOSED.includes(text(entry.dispatchStatus)) &&
    Boolean(text(entry.podBookedAt) || text(entry.deliveryMode) === 'Courier')
  );
}

/** Every product was marked "No stock", so nothing has left or come back. */
export function nothingPacked(lines) {
  return Boolean(lines?.length) && lines.every((line) => text(line?.packageStatus) === 'No stock');
}

/**
 * Recalls packed before 30 Dec 2026 were never ticked off on their request, so it could not be issued.
 * Returns the rows with those products ticked off.
 */
export async function withPackedRecalls(rows) {
  const open = rows.filter(
    (row) =>
      row.status === 'APPROVED' &&
      entryTypeForRequest(row) === 'Return' &&
      (row.logisticsProducts || []).some((line, i) => !(row.fulfilledLineIds || []).includes(lineIdOf(line, i)))
  );
  if (!open.length) return rows;
  const entries = await LogisticsInOutEntry.find({
    assetRequestId: { $in: open.map((row) => row._id) },
    entryType: 'Return',
    isDeleted: false,
  });
  if (!entries.length) return rows;
  const packed = new Map();
  for (const entry of entries) {
    const key = String(entry.assetRequestId);
    packed.set(key, [...(packed.get(key) || []), entry.assetRequestLineId]);
  }
  return rows.map((row) => {
    const pending = row.fulfillmentPendingLineIds || [];
    const found = (packed.get(String(row._id)) || []).filter((id) => id && !pending.includes(id));
    if (!found.length || !open.includes(row)) return row;
    return { ...row, fulfilledLineIds: [...new Set([...(row.fulfilledLineIds || []), ...found])] };
  });
}

/** Issue and Complete: everything is packed, something was in stock, and a courier parcel has its AWB. */
export async function assertReadyToIssue(row, { awbNumber = '' } = {}) {
  const lines = row.logisticsProducts || [];
  const [{ fulfilledLineIds = [] }] = await withPackedRecalls([row.toObject?.() || row]);
  const lineIds = lines.map(lineIdOf);
  const remainingLineIds = lineIds.filter((id) => !(fulfilledLineIds || []).includes(id));
  if (remainingLineIds.length) {
    throw new AppError('All goods issue product lines must be issued before completion', 409, 'FULFILLMENT_INCOMPLETE', {
      totalLines: lineIds.length,
      fulfilledLineIds,
      remainingLineIds,
      allProductLinesFulfilled: false,
    });
  }
  if (nothingPacked(lines)) {
    throw new AppError(
      'None of these products were in stock, so there is nothing to issue. Pack them when stock arrives, or cancel the request.',
      409,
      'NOTHING_PACKED'
    );
  }
  if (!text(awbNumber) && (await packedEntries(row._id)).some(waitsForAwb)) {
    throw new AppError(
      'This was packed for a courier. Click Issue in Request One and enter the AWB number.',
      409,
      'AWB_REQUIRED'
    );
  }
  return fulfilledLineIds;
}

/** An approved request cannot go away while its products are out: their stock would be lost. */
export async function assertNothingOut(row) {
  if (!['LOGISTICS', 'MOVEMENT'].includes(row.requestType) || row.status !== 'APPROVED') return;
  // What came back after an RTO is in stock again.
  if ((await packedEntries(row._id)).every((entry) => text(entry.rtoReceivedAt))) return;
  throw new AppError(
    'Products are already packed for this request. A Super Admin must first delete the package in Movement One, which puts the stock back.',
    409,
    'ALREADY_PACKED'
  );
}

/** The products can be packed again: their package was deleted, or stock has arrived. */
export async function reopenRequestLines(requestId, lineIds) {
  const request = await AssetRequest.findOne({ _id: requestId, isDeleted: false, status: 'APPROVED' });
  if (!request) return;
  const reopen = new Set(lineIds.map(String));
  await AssetRequest.findOneAndUpdate(
    { _id: request._id, isDeleted: false, status: 'APPROVED' },
    {
      $set: {
        fulfilledLineIds: (request.fulfilledLineIds || []).filter((id) => !reopen.has(String(id))),
        logisticsProducts: (request.logisticsProducts || []).map((line, index) =>
          reopen.has(String(lineIdOf(line, index)))
            ? { ...line, packageStatus: '', packageNote: '', packedQty: null, packagePreparedAt: '', fulfillmentStatus: '' }
            : line
        ),
      },
    }
  );
}

const idOf = (value) => String(value?._id || value || '');
const DEVICE_TYPES = ['Medical Device', 'Non-Medical Device'];

/** Where the linked device is now: 'tylo', or with the request's 'to' or 'from' person. */
export async function moveDevice(request, asset, place, actor, reason) {
  const at = new Date().toISOString();
  let patch;
  if (place === 'tylo') {
    patch = {
      contactId: null,
      status: 'Warehouse',
      custody: 'Tylo Office',
      custodianName: '',
      custodianContact: '',
      custodianCity: '',
      custodianState: '',
      location: { type: 'Warehouse', name: 'Warehouse' },
    };
  } else {
    const of = (key) => request[`${place}${key}`];
    const contactId = idOf(of('ContactId')) || null;
    const contact = await findPerson(contactId);
    const name = of('Name') || contact?.name || '';
    const city = of('City') || contact?.city || '';
    const state = of('State') || contact?.state || '';
    patch = {
      contactId,
      status: 'Assigned',
      custody: contact?.resourceType || (contact?.rowType === 'worker' ? 'Service Provider' : '') || of('Name') || asset.custody,
      custodianName: name,
      custodianContact: of('Number') || contact?.contact || contact?.mobile || '',
      custodianCity: city,
      custodianState: state,
      location: { type: 'Field', name, city, state },
    };
  }
  const updated = await Asset.findOneAndUpdate(
    { _id: asset._id },
    { $set: { openMovementId: null, hcwId: null, hcwBusinessId: null, ...patch } }
  );
  await AssetEvent.create({
    assetId: asset._id,
    eventType: 'CUSTODY_CHANGE',
    fromContactId: idOf(asset.contactId || asset.hcwId) || null,
    toContactId: updated?.contactId || null,
    fromLocation: asset.location || null,
    toLocation: updated?.location || null,
    fromStatus: asset.status,
    toStatus: updated?.status || patch.status,
    relatedEntityType: 'AssetRequest',
    relatedEntityId: request._id,
    actorId: actor._id,
    actorType: 'USER',
    at,
    reason: `${reason} ${request.requestNumber || request._id}`,
  });
}

/** Issue and Complete: the device goes where the goods go, unless the courier already turned them back. */
export async function moveDeviceOnIssue(request, asset, actor, reason) {
  const entries = await packedEntries(request._id);
  if (entries.length && entries.every((entry) => text(entry.dispatchStatus) === 'RTO')) {
    await Asset.findOneAndUpdate({ _id: asset._id, openMovementId: request._id }, { $set: { openMovementId: null } });
    return;
  }
  await moveDevice(request, asset, entryTypeForRequest(request) === 'Return' ? 'tylo' : 'to', actor, reason);
}

/**
 * The device travels back with an RTO: to Tylo, or to the person a recall was to be collected from.
 * Left alone when it has moved on since, or another request now holds it. Returns true when it moved.
 */
export async function moveDeviceAfterRto(entries, actor) {
  const requestId = entries[0]?.assetRequestId;
  const request = requestId && (await AssetRequest.findOne({ _id: requestId, isDeleted: false }));
  if (!request?.assetId || request.status !== 'COMPLETED') return false;
  const asset = await Asset.findOne({ _id: request.assetId, isDeleted: false });
  if (!asset || asset.openMovementId || asset.openRepairId || asset.openMaintenanceId) return false;

  const recall = entryTypeForRequest(request) === 'Return';
  const everyOne = (await packedEntries(request._id)).every((entry) => text(entry.dispatchStatus) === 'RTO');
  if (!everyOne && !entries.some((entry) => DEVICE_TYPES.includes(text(entry.productType)))) return false;
  const isWhereIssuePutIt = recall
    ? asset.status === 'Warehouse' && !asset.contactId
    : asset.status === 'Assigned' && idOf(asset.contactId) === idOf(request.toContactId);
  if (!isWhereIssuePutIt) return false;

  await moveDevice(request, asset, recall ? 'from' : 'tylo', actor, 'RTO');
  return true;
}
