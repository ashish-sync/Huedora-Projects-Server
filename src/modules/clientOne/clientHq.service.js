import { AppError } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { CampOpsClient } from '../campOps/campOps.model.js';
import { ClientHq } from './clientHq.model.js';

function trimStr(value) {
  return value == null ? '' : String(value).trim();
}

function normalizeIdNameLists(ids = [], names = []) {
  const outIds = [];
  const outNames = [];
  const seen = new Set();
  const idList = Array.isArray(ids) ? ids : [];
  const nameList = Array.isArray(names) ? names : [];
  for (let i = 0; i < idList.length; i += 1) {
    const id = trimStr(idList[i]);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    outIds.push(id);
    outNames.push(trimStr(nameList[i]) || id);
  }
  return { ids: outIds, names: outNames };
}

function assertHasCoverage(districtIds, cityIds) {
  if (!(districtIds?.length || cityIds?.length)) {
    throw new AppError(
      'Add at least one covering district or city for this Client Territory',
      400,
      'VALIDATION_ERROR',
    );
  }
}

export function publicClientHqDto(row) {
  if (!row) return null;
  return {
    id: String(row._id),
    clientId: row.clientId ? String(row.clientId) : null,
    code: trimStr(row.code),
    name: trimStr(row.name),
    districtIds: Array.isArray(row.districtIds) ? row.districtIds.map(String) : [],
    districtNames: Array.isArray(row.districtNames) ? row.districtNames.map(String) : [],
    cityIds: Array.isArray(row.cityIds) ? row.cityIds.map(String) : [],
    cityNames: Array.isArray(row.cityNames) ? row.cityNames.map(String) : [],
    isActive: row.isActive !== false,
    createdAt: row.createdAt || null,
    updatedAt: row.updatedAt || null,
  };
}

export async function listClientHqs(clientId, { includeInactive = false } = {}) {
  const cid = trimStr(clientId);
  if (!cid) throw new AppError('clientId is required', 400, 'VALIDATION_ERROR');
  const filter = { clientId: cid, isDeleted: false };
  if (!includeInactive) filter.isActive = true;
  const rows = await ClientHq.find(filter);
  return (rows || [])
    .slice()
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))
    .map(publicClientHqDto);
}

export async function createClientHq({
  clientId,
  code,
  name,
  districtIds = [],
  districtNames = [],
  cityIds = [],
  cityNames = [],
  isActive = true,
  actor,
  requestId,
} = {}) {
  const cid = trimStr(clientId);
  if (!cid) throw new AppError('clientId is required', 400, 'VALIDATION_ERROR');
  const client = await CampOpsClient.findOne({ _id: cid, isDeleted: false });
  if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');

  const hqCode = trimStr(code).toUpperCase();
  const hqName = trimStr(name);
  if (!hqCode || !hqName) {
    throw new AppError('Client Territory code and name are required', 400, 'VALIDATION_ERROR');
  }
  const districts = normalizeIdNameLists(districtIds, districtNames);
  const cities = normalizeIdNameLists(cityIds, cityNames);
  assertHasCoverage(districts.ids, cities.ids);

  const duplicate = await ClientHq.findOne({
    clientId: cid,
    code: hqCode,
    isDeleted: false,
  });
  if (duplicate) {
    throw new AppError('A Client Territory with this code already exists for the client', 409, 'CONFLICT');
  }

  const row = await ClientHq.create({
    clientId: cid,
    code: hqCode,
    name: hqName,
    districtIds: districts.ids,
    districtNames: districts.names,
    cityIds: cities.ids,
    cityNames: cities.names,
    isActive: isActive !== false,
    createdBy: actor?._id || null,
    updatedBy: actor?._id || null,
  });

  await writeAudit({
    actorId: actor?._id,
    actorEmail: actor?.email,
    action: 'CLIENT_ONE.CLIENT_HQ_CREATE',
    entityType: 'ClientHq',
    entityId: row._id,
    after: publicClientHqDto(row),
    requestId,
  });

  return publicClientHqDto(row);
}

export async function updateClientHq(id, patch = {}, { actor, requestId } = {}) {
  const row = await ClientHq.findOne({ _id: id, isDeleted: false });
  if (!row) throw new AppError('Client Territory not found', 404, 'NOT_FOUND');
  const before = publicClientHqDto(row);

  if (patch.code != null) {
    const hqCode = trimStr(patch.code).toUpperCase();
    if (!hqCode) throw new AppError('Client Territory code is required', 400, 'VALIDATION_ERROR');
    const clash = await ClientHq.findOne({
      clientId: row.clientId,
      code: hqCode,
      isDeleted: false,
    });
    if (clash && String(clash._id) !== String(row._id)) {
      throw new AppError('A Client Territory with this code already exists for the client', 409, 'CONFLICT');
    }
    row.code = hqCode;
  }
  if (patch.name != null) {
    const hqName = trimStr(patch.name);
    if (!hqName) throw new AppError('Client Territory name is required', 400, 'VALIDATION_ERROR');
    row.name = hqName;
  }

  const touchingCoverage =
    patch.districtIds != null
    || patch.districtNames != null
    || patch.cityIds != null
    || patch.cityNames != null;

  if (touchingCoverage) {
    const districts = normalizeIdNameLists(
      patch.districtIds != null ? patch.districtIds : row.districtIds,
      patch.districtNames != null ? patch.districtNames : row.districtNames,
    );
    const cities = normalizeIdNameLists(
      patch.cityIds != null ? patch.cityIds : row.cityIds,
      patch.cityNames != null ? patch.cityNames : row.cityNames,
    );
    assertHasCoverage(districts.ids, cities.ids);
    row.districtIds = districts.ids;
    row.districtNames = districts.names;
    row.cityIds = cities.ids;
    row.cityNames = cities.names;
  }

  if (patch.isActive != null) row.isActive = patch.isActive !== false;
  row.updatedBy = actor?._id || null;
  await row.save();

  await writeAudit({
    actorId: actor?._id,
    actorEmail: actor?.email,
    action: 'CLIENT_ONE.CLIENT_HQ_UPDATE',
    entityType: 'ClientHq',
    entityId: row._id,
    before,
    after: publicClientHqDto(row),
    requestId,
  });

  return publicClientHqDto(row);
}
