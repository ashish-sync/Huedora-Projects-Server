import { AppError } from '../../utils/helpers.js';
import { idsEqual } from '../../utils/entityIds.js';
import { DeviceMaster } from '../devices/device.model.js';
import { LogisticsProduct } from '../logistics/logistics.model.js';
import { CampOpsClient } from '../campOps/campOps.model.js';
import {
  ClientDeviceGeoGrant,
  DeviceEntitlement,
  DeviceProgrammeRequirement,
} from './deviceSchedule.model.js';
import { assertOperationalHqCityPair } from './hqCityAssert.js';
import { writeAudit } from '../../utils/audit.js';
import { randomBytes } from 'crypto';
import {
  canonicalizeClientMasterServiceModel,
  campRequiresDeviceAllocation,
  DEVICE_SERVICE_MODELS,
} from './serviceModel.js';

function oid() {
  return randomBytes(12).toString('hex');
}

function trimStr(v) {
  return v == null ? '' : String(v).trim();
}

function plain(doc) {
  if (!doc) return null;
  if (typeof doc.toObject === 'function') return doc.toObject();
  return { ...doc };
}

/**
 * Program Config Device type options — one row per Product Master code/name.
 * DeviceMaster rows are serial units; do not list duplicate product names.
 */
export async function listDeviceTypeOptions() {
  const rows = await DeviceMaster.find({ isDeleted: false, isActive: true }).sort('name').limit(2000);
  const productIds = [
    ...new Set(
      (rows || [])
        .map((row) => trimStr(row.productId))
        .filter(Boolean),
    ),
  ];
  const products = productIds.length
    ? await LogisticsProduct.find({ _id: { $in: productIds }, isDeleted: false })
    : [];
  const productById = new Map((products || []).map((p) => [String(p._id), p]));

  const byKey = new Map();
  for (const row of rows || []) {
    const productId = trimStr(row.productId);
    const key = productId
      ? `product:${productId}`
      : `name:${trimStr(row.name).toLowerCase()}`;
    if (!key || key === 'name:' || byKey.has(key)) continue;

    const product = productId ? productById.get(productId) : null;
    const name = trimStr(product?.name) || trimStr(row.name) || String(row._id);
    const code = trimStr(product?.code);
    byKey.set(key, {
      _id: row._id,
      name,
      code,
      label: code ? `${name} (${code})` : name,
      productId: productId || null,
      assetType: row.assetType || null,
    });
  }

  return [...byKey.values()].sort((a, b) => String(a.label).localeCompare(String(b.label)));
}

/**
 * All DeviceMaster ids that share the same product (or same name when productId missing).
 * Used so qty allocation can pick any serial of that product type.
 */
export async function listDeviceMasterIdsForType(deviceMasterId) {
  const id = trimStr(deviceMasterId);
  if (!id) return [];
  const master = await DeviceMaster.findOne({ _id: id, isDeleted: false });
  if (!master) return [id];

  const productId = trimStr(master.productId);
  if (productId) {
    const siblings = await DeviceMaster.find({ productId, isDeleted: false });
    const ids = (siblings || []).map((row) => String(row._id)).filter(Boolean);
    return ids.length ? ids : [id];
  }

  const name = trimStr(master.name);
  if (!name) return [id];
  const siblings = await DeviceMaster.find({ name, isDeleted: false });
  const ids = (siblings || []).map((row) => String(row._id)).filter(Boolean);
  return ids.length ? ids : [id];
}

async function assertClient(clientId) {
  const id = trimStr(clientId);
  if (!id) throw new AppError('clientId is required', 400, 'VALIDATION_ERROR');
  const client = await CampOpsClient.findOne({ _id: id, isDeleted: false });
  if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
  return client;
}

export async function listClientDeviceGeoGrants(clientId) {
  await assertClient(clientId);
  return ClientDeviceGeoGrant.find({
    clientId,
    isDeleted: false,
    isActive: true,
  });
}

export async function replaceClientDeviceGeoGrants({
  clientId,
  grants = [],
  actor,
  requestId,
}) {
  await assertClient(clientId);
  const nowIso = new Date().toISOString();
  const nextDocs = [];
  const seen = new Set();

  for (const raw of grants || []) {
    const geo = await assertOperationalHqCityPair({
      hqId: raw.hqId,
      cityId: raw.cityId,
      requireBoth: true,
    });
    const key = `${geo.hqId}:${geo.cityId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cityName = trimStr(raw.cityName)
      || (geo.hq?.cityNames || [])[(geo.hq?.cityIds || []).findIndex((id) => idsEqual(id, geo.cityId))]
      || '';
    nextDocs.push({
      _id: oid(),
      clientId,
      hqId: geo.hqId,
      cityId: geo.cityId,
      hqName: trimStr(geo.hq?.name) || trimStr(geo.hq?.code),
      cityName,
      isActive: true,
      isDeleted: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      createdBy: actor?._id || null,
      updatedBy: actor?._id || null,
    });
  }

  const existing = await ClientDeviceGeoGrant.find({ clientId, isDeleted: false });
  const retireDocs = (existing || []).map((row) => {
    const doc = plain(row);
    doc.isDeleted = true;
    doc.isActive = false;
    doc.updatedAt = nowIso;
    doc.updatedBy = actor?._id || null;
    return doc;
  });

  const { runSchedulingAtomic } = await import('./schedulingTx.js');
  await runSchedulingAtomic(async () => ({
    upserts: [
      { collection: 'client_device_geo_grants', docs: [...retireDocs, ...nextDocs], replace: true },
    ],
    result: true,
  }));

  await writeAudit({
    actorId: actor?._id,
    actorEmail: actor?.email,
    action: 'DEVICE_SCHEDULE.CLIENT_GEO_REPLACE',
    entityType: 'CampOpsClient',
    entityId: clientId,
    after: { count: nextDocs.length },
    requestId,
  });

  return nextDocs;
}

export async function listClientDeviceEntitlements(clientId) {
  await assertClient(clientId);
  return DeviceEntitlement.find({
    clientId,
    isDeleted: false,
    isActive: true,
  });
}

export async function replaceClientDeviceEntitlements({
  clientId,
  deviceMasterIds = [],
  actor,
  requestId,
}) {
  await assertClient(clientId);
  const nowIso = new Date().toISOString();
  const unique = [];
  const seen = new Set();
  for (const raw of deviceMasterIds || []) {
    const id = trimStr(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }

  for (const id of unique) {
    const master = await DeviceMaster.findOne({ _id: id, isDeleted: false });
    if (!master) throw new AppError(`Device type not found: ${id}`, 404, 'NOT_FOUND');
  }

  const nextDocs = unique.map((deviceMasterId) => ({
    _id: oid(),
    clientId,
    deviceMasterId,
    isActive: true,
    isDeleted: false,
    createdAt: nowIso,
    updatedAt: nowIso,
    createdBy: actor?._id || null,
    updatedBy: actor?._id || null,
  }));

  const existing = await DeviceEntitlement.find({ clientId, isDeleted: false });
  const retireDocs = (existing || []).map((row) => {
    const doc = plain(row);
    doc.isDeleted = true;
    doc.isActive = false;
    doc.updatedAt = nowIso;
    doc.updatedBy = actor?._id || null;
    return doc;
  });

  // Soft-guard: programme requirements must remain ⊆ entitlements.
  const requirements = await DeviceProgrammeRequirement.find({
    clientId,
    isDeleted: false,
    isActive: true,
  });
  for (const req of requirements || []) {
    if (!seen.has(String(req.deviceMasterId))) {
      throw new AppError(
        'Cannot remove a device type that is still required by a programme',
        409,
        'ENTITLEMENT_IN_USE',
      );
    }
  }

  const { runSchedulingAtomic } = await import('./schedulingTx.js');
  await runSchedulingAtomic(async () => ({
    upserts: [
      { collection: 'device_entitlements', docs: [...retireDocs, ...nextDocs], replace: true },
    ],
    result: true,
  }));

  await writeAudit({
    actorId: actor?._id,
    actorEmail: actor?.email,
    action: 'DEVICE_SCHEDULE.CLIENT_ENTITLEMENT_REPLACE',
    entityType: 'CampOpsClient',
    entityId: clientId,
    after: { count: nextDocs.length },
    requestId,
  });

  return nextDocs;
}

export async function assertClientAllowsDeviceType(clientId, deviceMasterId) {
  if (!clientId || !deviceMasterId) {
    return { allowed: true, reason: 'NOT_APPLICABLE' };
  }
  const rows = await DeviceEntitlement.find({
    clientId,
    isDeleted: false,
    isActive: true,
  });
  // No entitlements configured → do not block legacy camps/clients (need-basis).
  if (!rows?.length) return { allowed: true, reason: 'NO_ENTITLEMENTS_CONFIGURED' };
  const ok = rows.some((row) => idsEqual(row.deviceMasterId, deviceMasterId));
  return {
    allowed: ok,
    reason: ok ? 'ENTITLED' : 'DEVICE_TYPE_NOT_ENTITLED',
  };
}

export async function assertClientAllowsHqCity(clientId, hqId, cityId) {
  if (!clientId || !hqId || !cityId) {
    return { allowed: true, reason: 'NOT_APPLICABLE' };
  }
  const rows = await ClientDeviceGeoGrant.find({
    clientId,
    isDeleted: false,
    isActive: true,
  });
  // No geo grants → do not block legacy clients (need-basis).
  if (!rows?.length) return { allowed: true, reason: 'NO_GEO_GRANTS_CONFIGURED' };
  const ok = rows.some(
    (row) => idsEqual(row.hqId, hqId) && idsEqual(row.cityId, cityId),
  );
  return {
    allowed: ok,
    reason: ok ? 'GEO_ALLOWED' : 'HQ_CITY_NOT_AUTHORISED',
  };
}

export async function listProgrammeDeviceRequirements(clientMasterId) {
  const id = trimStr(clientMasterId);
  if (!id) throw new AppError('clientMasterId is required', 400, 'VALIDATION_ERROR');
  const rows = await DeviceProgrammeRequirement.find({
    clientMasterId: id,
    isDeleted: false,
    isActive: true,
  });

  // Normalize serial-level deviceMasterIds up to unique Product type options.
  const options = await listDeviceTypeOptions();
  const optionById = new Map((options || []).map((opt) => [String(opt._id), opt]));
  const masterToOption = new Map();
  for (const opt of options || []) {
    masterToOption.set(String(opt._id), opt);
  }
  const allMasters = await DeviceMaster.find({ isDeleted: false }).limit(2000);
  const optionByProductId = new Map(
    (options || [])
      .filter((opt) => trimStr(opt.productId))
      .map((opt) => [String(opt.productId), opt]),
  );
  const optionByName = new Map(
    (options || [])
      .filter((opt) => !trimStr(opt.productId))
      .map((opt) => [`name:${trimStr(opt.name).toLowerCase()}`, opt]),
  );
  for (const master of allMasters || []) {
    const productId = trimStr(master.productId);
    const opt = productId
      ? optionByProductId.get(productId)
      : optionByName.get(`name:${trimStr(master.name).toLowerCase()}`);
    if (opt) masterToOption.set(String(master._id), opt);
  }

  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    const rawId = String(row.deviceMasterId || '');
    const opt = masterToOption.get(rawId) || optionById.get(rawId);
    const canonicalId = opt ? String(opt._id) : rawId;
    if (!canonicalId || seen.has(canonicalId)) continue;
    seen.add(canonicalId);
    const doc = plain(row) || {};
    out.push({
      ...doc,
      deviceMasterId: canonicalId,
      deviceMasterName: opt?.label || opt?.name || doc.deviceMasterName || canonicalId,
      code: opt?.code || '',
      productId: opt?.productId || null,
    });
  }
  return out;
}

/**
 * Programmes that selected this Product Master device type in Program Config.
 * Any serial DeviceMaster / Asset of the same product (MD**** / NMD****) resolves
 * the same programme list — Tiger Pharma on Glucometer SN-1 also appears on SN-2.
 * Labels lead with client name; booking still authorises by clientId.
 */
export async function listBookableClientsForDeviceType(deviceMasterId) {
  const typeId = trimStr(deviceMasterId);
  if (!typeId) throw new AppError('deviceMasterId is required', 400, 'VALIDATION_ERROR');

  const seed = await DeviceMaster.findOne({ _id: typeId, isDeleted: false });
  const productId = trimStr(seed?.productId);
  const seedName = trimStr(seed?.name).toLowerCase();
  const familyIds = new Set(
    (await listDeviceMasterIdsForType(typeId)).map((id) => String(id)),
  );

  const allRequirements = await DeviceProgrammeRequirement.find({
    isDeleted: false,
    isActive: true,
  });
  if (!allRequirements?.length) return [];

  const reqMasterIds = [
    ...new Set(
      (allRequirements || [])
        .map((row) => trimStr(row.deviceMasterId))
        .filter(Boolean),
    ),
  ];
  const reqMasters = reqMasterIds.length
    ? await DeviceMaster.find({ _id: { $in: reqMasterIds }, isDeleted: false })
    : [];
  const reqMasterById = new Map(
    (reqMasters || []).map((row) => [String(row._id), row]),
  );

  const requirements = (allRequirements || []).filter((req) => {
    const mid = trimStr(req.deviceMasterId);
    if (!mid) return false;
    if (familyIds.has(mid)) return true;
    const master = reqMasterById.get(mid);
    if (!master) return false;
    if (productId && trimStr(master.productId) === productId) return true;
    if (!productId && seedName && trimStr(master.name).toLowerCase() === seedName) {
      return true;
    }
    return false;
  });
  if (!requirements.length) return [];

  const { CampOpsClientMaster } = await import('../campOps/campOps.model.js');
  const byMaster = new Map();

  for (const req of requirements) {
    const clientId = trimStr(req.clientId);
    const masterId = trimStr(req.clientMasterId);
    if (!clientId || !masterId || byMaster.has(masterId)) continue;

    const master = await CampOpsClientMaster.findOne({ _id: masterId, isDeleted: false });
    const client = await CampOpsClient.findOne({ _id: clientId, isDeleted: false });
    const clientName = trimStr(client?.name) || trimStr(master?.clientName) || '';
    const programName = trimStr(master?.programName) || '';
    const campName = trimStr(master?.campName) || '';
    const label = [clientName, programName, campName].filter(Boolean).join(' · ')
      || masterId;

    byMaster.set(masterId, {
      clientMasterId: masterId,
      clientId,
      clientName,
      programName,
      campName,
      qty: Math.max(1, Number(req.qty) || 1),
      label,
    });
  }

  const out = [...byMaster.values()];
  out.sort((a, b) => String(a.label).localeCompare(String(b.label)));
  return out;
}

export async function replaceProgrammeDeviceRequirements({
  clientMasterId,
  clientId,
  requirements = [],
  actor,
  requestId,
}) {
  const masterId = trimStr(clientMasterId);
  if (!masterId) throw new AppError('clientMasterId is required', 400, 'VALIDATION_ERROR');
  const companyId = trimStr(clientId);
  if (!companyId) throw new AppError('clientId is required', 400, 'VALIDATION_ERROR');
  await assertClient(companyId);

  // HQ-pool model: programme type+qty is the need signal; entitlements are not a write gate.
  const nowIso = new Date().toISOString();
  const nextDocs = [];
  const seen = new Set();
  for (const raw of requirements || []) {
    const deviceMasterId = trimStr(raw.deviceMasterId);
    if (!deviceMasterId || seen.has(deviceMasterId)) continue;
    seen.add(deviceMasterId);
    const master = await DeviceMaster.findOne({ _id: deviceMasterId, isDeleted: false });
    if (!master) throw new AppError(`Device type not found: ${deviceMasterId}`, 404, 'NOT_FOUND');
    const qty = Math.max(1, Number(raw.qty) || 1);
    nextDocs.push({
      _id: oid(),
      clientMasterId: masterId,
      clientId: companyId,
      deviceMasterId,
      deviceMasterName: master.name || '',
      qty,
      mandatory: raw.mandatory !== false,
      isActive: true,
      isDeleted: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      createdBy: actor?._id || null,
      updatedBy: actor?._id || null,
    });
  }

  const existing = await DeviceProgrammeRequirement.find({
    clientMasterId: masterId,
    isDeleted: false,
  });
  const retireDocs = (existing || []).map((row) => {
    const doc = plain(row);
    doc.isDeleted = true;
    doc.isActive = false;
    doc.updatedAt = nowIso;
    doc.updatedBy = actor?._id || null;
    return doc;
  });

  const { runSchedulingAtomic } = await import('./schedulingTx.js');
  await runSchedulingAtomic(async () => ({
    upserts: [
      {
        collection: 'device_programme_requirements',
        docs: [...retireDocs, ...nextDocs],
        replace: true,
      },
    ],
    result: true,
  }), { allowFallback: true }); // A list of names, not a booking: it must also save on a single MongoDB server.

  await writeAudit({
    actorId: actor?._id,
    actorEmail: actor?.email,
    action: 'DEVICE_SCHEDULE.PROGRAMME_REQUIREMENTS_REPLACE',
    entityType: 'CampOpsClientMaster',
    entityId: masterId,
    after: { count: nextDocs.length },
    requestId,
  });

  return nextDocs;
}

/**
 * Need-basis snapshot: drive camp device fields from programme requirements only when
 * Client Master Service Model is HCW + Device (Light/Heavy).
 * Entitlements / geo grants are not allocate gates (HQ-pool model).
 * HCW Only / Rented → not_required (never treat as a device camp).
 */
export async function syncCampDeviceRequirementSnapshot(camp) {
  if (!camp || camp.isDeleted) return camp;
  const clientId = trimStr(camp.clientId);
  const clientName = trimStr(camp.clientName);
  if (!clientId && !clientName) return camp;

  const { CampOpsClientMaster } = await import('../campOps/campOps.model.js');
  const { resolveClientMasterPricingFromRecords } = await import(
    '../campOps/campOps.clientMasterPricing.js'
  );
  let masters = clientId
    ? await CampOpsClientMaster.find({
      clientId,
      isDeleted: false,
    })
    : [];
  // Legacy camps may only carry clientName — resolve Client Master the same way pricing does.
  if (!masters?.length && clientName) {
    const all = await CampOpsClientMaster.find({ isDeleted: false });
    const needle = clientName.toLowerCase();
    masters = (all || []).filter(
      (row) => trimStr(row.clientName).toLowerCase() === needle,
    );
  }
  const pricing = resolveClientMasterPricingFromRecords(masters || [], {
    campaignType: camp.campaignType || camp.campType,
    campaignName: camp.campaignName || camp.programName,
  });
  const clientMasterId = pricing?.clientMasterId || null;
  const matchedMaster = clientMasterId
    ? (masters || []).find((row) => String(row._id) === String(clientMasterId))
    : null;

  // Prefer Client Master Service Model; keep Client One device_only if already set
  // and no programme master Service Model is available.
  const fromMaster = canonicalizeClientMasterServiceModel(matchedMaster?.campType);
  if (fromMaster) {
    camp.serviceModelCanonical = fromMaster;
  } else if (!trimStr(camp.serviceModelCanonical)) {
    camp.serviceModelCanonical = DEVICE_SERVICE_MODELS.NEITHER;
  }

  // Non-device Service Models never require Tylo device allocation on Camp One.
  if (!campRequiresDeviceAllocation(camp)) {
    camp.deviceRequirementsSnapshot = [];
    camp.serviceModelMappingStatus = 'mapped';
    camp.deviceAllocationStatus = 'not_required';
    return camp;
  }

  let requirements = [];
  if (clientMasterId) {
    requirements = await DeviceProgrammeRequirement.find({
      clientMasterId,
      isDeleted: false,
      isActive: true,
    });
  }

  const existingSnapshot = Array.isArray(camp.deviceRequirementsSnapshot)
    ? camp.deviceRequirementsSnapshot
    : [];

  // Nothing configured → do not disturb existing camp fields (still a device model).
  if (!requirements?.length && !existingSnapshot.length) {
    camp.serviceModelMappingStatus = camp.serviceModelMappingStatus || 'mapped';
    const { computeDeviceAllocationStatus, listConfirmedReservationsForCamp } = await import(
      './reservationLedger.js'
    );
    const reservations = await listConfirmedReservationsForCamp(camp._id);
    camp.deviceAllocationStatus = computeDeviceAllocationStatus(camp, reservations);
    return camp;
  }

  // Keep an explicit camp snapshot when programme master cannot be resolved yet.
  if (!requirements?.length && existingSnapshot.length) {
    camp.serviceModelMappingStatus = camp.serviceModelMappingStatus || 'mapped';
    const { computeDeviceAllocationStatus, listConfirmedReservationsForCamp } = await import(
      './reservationLedger.js'
    );
    const reservations = await listConfirmedReservationsForCamp(camp._id);
    camp.deviceAllocationStatus = computeDeviceAllocationStatus(camp, reservations);
    return camp;
  }

  const snapshot = (requirements || []).map((row) => ({
    deviceMasterId: row.deviceMasterId,
    deviceMasterName: row.deviceMasterName || '',
    qty: Math.max(1, Number(row.qty) || 1),
    mandatory: row.mandatory !== false,
  }));

  camp.deviceRequirementsSnapshot = snapshot;
  camp.serviceModelMappingStatus = 'mapped';
  const { computeDeviceAllocationStatus, listConfirmedReservationsForCamp } = await import(
    './reservationLedger.js'
  );
  const reservations = await listConfirmedReservationsForCamp(camp._id);
  camp.deviceAllocationStatus = computeDeviceAllocationStatus(camp, reservations);
  return camp;
}
