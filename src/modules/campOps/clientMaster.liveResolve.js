/**
 * Centralised Client Master resolution — permanent clientId is source of truth.
 *
 * Display / ops surfaces overlay live CampOpsClient.name when clientId is present.
 * Denormalized clientName fields remain as searchable cache and for legacy rows.
 * Signed/legal documents must NOT be rewritten by rename propagation.
 */
import { normalizeEntityId } from '../../utils/entityIds.js';
import { CampOpsCamp, CampOpsCampaign, CampOpsClient, CampOpsClientMaster } from './campOps.model.js';

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

export function normalizeClientId(value) {
  return normalizeEntityId(value) || String(value || '').trim() || '';
}

export function normalizeClientNameKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** Build Map clientId → live name from client docs. */
export function buildLiveClientNameById(clients = []) {
  const map = new Map();
  for (const client of clients) {
    const id = normalizeClientId(client?._id || client?.id);
    const name = String(client?.name || '').trim();
    if (id && name) map.set(id, name);
  }
  return map;
}

/** Load live names for a set of clientIds (skips empty). */
export async function loadLiveClientNameById(clientIds = [], ClientModel = CampOpsClient) {
  const ids = [...new Set((clientIds || []).map(normalizeClientId).filter(Boolean))];
  if (!ids.length) return new Map();
  const clients = await ClientModel.find({ _id: { $in: ids }, isDeleted: false });
  return buildLiveClientNameById(clients);
}

/**
 * Overlay live client name onto a row when clientId resolves.
 * Leaves name-only legacy rows unchanged (no clientId).
 */
export function applyLiveClientName(row, nameById, {
  clientIdField = 'clientId',
  nameField = 'clientName',
} = {}) {
  if (!row || !nameById) return row;
  const id = normalizeClientId(row[clientIdField]);
  if (!id) return row;
  const live = nameById.get(id);
  if (!live) return row;
  if (String(row[nameField] || '').trim() === live) return row;
  row[nameField] = live;
  return row;
}

/** Batch overlay for camps / masters / payouts / exports. */
export function applyLiveClientNamesToRows(rows = [], nameById, options = {}) {
  if (!Array.isArray(rows) || !rows.length || !nameById?.size) return rows;
  for (const row of rows) applyLiveClientName(row, nameById, options);
  return rows;
}

/** Collect clientIds from rows for a batched live-name load. */
export function collectClientIdsFromRows(rows = [], clientIdField = 'clientId') {
  return [...new Set(
    (rows || []).map((row) => normalizeClientId(row?.[clientIdField])).filter(Boolean),
  )];
}

/**
 * Resolve a legacy name-only row to a clientId when the name uniquely matches
 * an active Client (or a previous name in nameHistory). Returns null if ambiguous/missing.
 */
export function resolveClientIdFromLegacyName(clientName, clients = []) {
  const key = normalizeClientNameKey(clientName);
  if (!key) return null;
  const matches = [];
  for (const client of clients) {
    if (client?.isDeleted) continue;
    const names = [
      client.name,
      ...((Array.isArray(client.nameHistory) ? client.nameHistory : []).map((entry) => entry?.name)),
    ];
    if (names.some((name) => normalizeClientNameKey(name) === key)) {
      matches.push(client);
    }
  }
  if (matches.length !== 1) return null;
  return normalizeClientId(matches[0]._id || matches[0].id) || null;
}

/**
 * Append rename history on the Client document (old name, new name, actor, timestamp).
 * Never invents history when names are unchanged.
 */
export function appendClientNameHistory(client, {
  previousName,
  nextName,
  actorId = null,
  actorEmail = '',
  at = null,
} = {}) {
  const from = String(previousName || '').trim();
  const to = String(nextName || '').trim();
  if (!client || !from || !to || from === to) return false;
  if (!Array.isArray(client.nameHistory)) client.nameHistory = [];
  client.nameHistory.push({
    name: from,
    renamedTo: to,
    renamedAt: at || new Date().toISOString(),
    renamedById: actorId || null,
    renamedByEmail: normalizeEmail(actorEmail),
  });
  // Cap history length to keep documents bounded.
  if (client.nameHistory.length > 50) {
    client.nameHistory = client.nameHistory.slice(-50);
  }
  return true;
}

/**
 * Propagate a Client rename into denormalized operational caches.
 * Does NOT touch signed agreements, issued finance recipient/org snapshots, or PDF bodies.
 *
 * Updates:
 * - CampOpsClientMaster.clientName
 * - CampOpsCamp.clientName
 * - CampOpsCampaign.clientName
 * - ClientOneAccess.clientName (when model available)
 * - LogisticsUsageEntry.clientName (name-only cache; optional clientId when present)
 * - Asset request clientName when model has clientId
 */
export async function propagateClientRename({
  clientId,
  previousName,
  nextName,
  models = {},
} = {}) {
  const id = normalizeClientId(clientId);
  const from = String(previousName || '').trim();
  const to = String(nextName || '').trim();
  const counts = {
    clientMasters: 0,
    camps: 0,
    campaigns: 0,
    clientOneAccess: 0,
    logisticsUsage: 0,
    assetRequests: 0,
  };
  if (!id || !to) return counts;

  const ClientMaster = models.CampOpsClientMaster || CampOpsClientMaster;
  const Camp = models.CampOpsCamp || CampOpsCamp;
  const Campaign = models.CampOpsCampaign || CampOpsCampaign;

  const masters = await ClientMaster.find({ clientId: id, isDeleted: false });
  for (const row of masters) {
    if (String(row.clientName || '').trim() === to) continue;
    row.clientName = to;
    await row.save();
    counts.clientMasters += 1;
  }

  const camps = await Camp.find({ clientId: id });
  for (const row of camps) {
    if (String(row.clientName || '').trim() === to) continue;
    row.clientName = to;
    await row.save();
    counts.camps += 1;
  }

  if (Campaign?.find) {
    const campaigns = await Campaign.find({ clientId: id, isDeleted: false });
    for (const row of campaigns) {
      if (String(row.clientName || '').trim() === to) continue;
      row.clientName = to;
      await row.save();
      counts.campaigns += 1;
    }
  }

  // Optional cross-module caches — soft-import so missing modules do not break rename.
  try {
    const { ClientOneAccess } = models.ClientOneAccess
      ? { ClientOneAccess: models.ClientOneAccess }
      : await import('../clientOne/clientOne.model.js');
    if (ClientOneAccess?.find) {
      const accessRows = await ClientOneAccess.find({ clientId: id });
      for (const row of accessRows) {
        if (String(row.clientName || '').trim() === to) continue;
        row.clientName = to;
        await row.save();
        counts.clientOneAccess += 1;
      }
    }
  } catch {
    // Client One optional at boot.
  }

  try {
    const { LogisticsUsageEntry } = models.LogisticsUsageEntry
      ? { LogisticsUsageEntry: models.LogisticsUsageEntry }
      : await import('../logistics/logistics.model.js');
    if (LogisticsUsageEntry?.find && from) {
      // Usage entries historically store name only — update matching text for this client rename.
      const usageRows = await LogisticsUsageEntry.find({ clientName: from });
      for (const row of usageRows) {
        row.clientName = to;
        if (!row.clientId) row.clientId = id;
        await row.save();
        counts.logisticsUsage += 1;
      }
    }
  } catch {
    // Logistics optional.
  }

  try {
    const assetMod = models.AssetRequest
      ? { AssetRequest: models.AssetRequest }
      : await import('../assetRequests/assetRequest.model.js').catch(() => null);
    const AssetRequest = assetMod?.AssetRequest || assetMod?.default;
    if (AssetRequest?.find) {
      const requests = await AssetRequest.find({ clientId: id, isDeleted: false });
      for (const row of requests) {
        if (String(row.clientName || '').trim() === to) continue;
        row.clientName = to;
        await row.save();
        counts.assetRequests += 1;
      }
    }
  } catch {
    // Asset requests optional / schema may differ.
  }

  return counts;
}

/**
 * Enrich rows for API/export display with live Client names (batched).
 */
export async function enrichRowsWithLiveClientNames(rows = [], options = {}) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const ids = collectClientIdsFromRows(rows, options.clientIdField || 'clientId');
  if (!ids.length) return rows;
  const nameById = await loadLiveClientNameById(ids, options.ClientModel);
  return applyLiveClientNamesToRows(rows, nameById, options);
}

/**
 * Attach clientId onto a legacy name-only camp when uniquely resolvable.
 * Does not change ownership or create clients.
 */
export async function attachClientIdIfLegacyNameOnly(camp, {
  clients = null,
  ClientModel = CampOpsClient,
} = {}) {
  if (!camp) return { attached: false, clientId: null };
  if (normalizeClientId(camp.clientId)) {
    return { attached: false, clientId: normalizeClientId(camp.clientId) };
  }
  const name = String(camp.clientName || '').trim();
  if (!name) return { attached: false, clientId: null };
  const list = clients || await ClientModel.find({ isDeleted: false });
  const resolved = resolveClientIdFromLegacyName(name, list);
  if (!resolved) return { attached: false, clientId: null };
  camp.clientId = resolved;
  return { attached: true, clientId: resolved };
}
