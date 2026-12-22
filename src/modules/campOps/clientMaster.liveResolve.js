/**
 * Centralised Client Master resolution — permanent clientId is source of truth.
 *
 * Display / ops surfaces overlay live CampOpsClient.name when clientId is present.
 * Denormalized clientName fields remain as searchable cache and for legacy rows.
 * Signed/legal documents must NOT be rewritten by rename propagation.
 */
import { normalizeEntityId } from '../../utils/entityIds.js';
import { CampOpsClient } from './campOps.model.js';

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

// Client renames reach linked records through modules/masters/masterRename.js.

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
