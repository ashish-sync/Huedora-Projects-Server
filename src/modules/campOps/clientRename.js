/**
 * Client Master corrections (client name, programme division / method) carried into
 * linked records through the shared master-rename engine.
 */
import { AppError } from '../../utils/helpers.js';
import { CampOpsClient } from './campOps.model.js';
import { appendClientNameHistory } from './clientMaster.liveResolve.js';
import {
  isRename,
  nameKey,
  renameMasterWithLinks,
  runMasterRename,
  renameSummary,
} from '../masters/masterRename.js';
import { normalizeCampName } from './campOps.constants.js';

const trim = (value) => String(value ?? '').trim();

/** Another live client whose name matches ignoring capital letters and spaces. */
export async function findClientNameClash(name, excludeId = null) {
  const wanted = nameKey(name);
  if (!wanted) return null;
  const clients = await CampOpsClient.find({ isDeleted: false }).select('name code');
  return clients.find((c) => nameKey(c.name) === wanted && String(c._id) !== String(excludeId || '')) || null;
}

export async function assertClientNameFree(name, excludeId = null) {
  const clash = await findClientNameClash(name, excludeId);
  if (clash) {
    throw new AppError(
      `Another client is already called "${clash.name}". Names that differ only in capital letters or spaces count as the same client: use that client, or correct its name.`,
      409,
      'CONFLICT',
    );
  }
}

/**
 * Save the client and carry a name correction into linked records.
 * Without a name change, still finishes any copies left behind (e.g. a save that stopped part-way).
 * @returns {Promise<object|null>} rename result (null when nothing was linked or changed)
 */
export async function saveClientWithLinks(client, { previousName, req = null, actor = {} } = {}) {
  const nextName = trim(client.name);
  const from = trim(previousName);
  const context = { id: String(client._id), from, to: nextName };
  if (isRename(from, nextName)) {
    appendClientNameHistory(client, { previousName: from, nextName, actorId: actor.id, actorEmail: actor.email });
    return renameMasterWithLinks({
      kind: 'client',
      masterId: client._id,
      context,
      actor,
      req,
      saveMaster: () => client.save(),
    });
  }
  await client.save();
  const result = await runMasterRename('client', context);
  return result.total ? result : null;
}

/** Division / method change on a programme → its camps, Client One access and requests. */
export function programRenameContext(before = {}, row = {}) {
  const fromDivision = trim(before.programName || before.drugTherapyName);
  const toDivision = trim(row.programName || row.drugTherapyName);
  const fromMethod = normalizeCampName(trim(before.campName));
  const toMethod = normalizeCampName(trim(row.campName));
  if (!isRename(fromDivision, toDivision) && !isRename(fromMethod, toMethod)) return null;
  return {
    programId: String(row._id),
    clientId: String(row.clientId || ''),
    fromDivision,
    toDivision,
    fromMethod,
    toMethod,
    from: [fromDivision, fromMethod].filter(Boolean).join(' – '),
    to: [toDivision, toMethod].filter(Boolean).join(' – '),
  };
}

/** clearKeys: fields this save empties on purpose (the model keeps old values for blanks otherwise). */
export async function saveProgramWithLinks(row, before, { req = null, actor = {}, clearKeys = [] } = {}) {
  const saveOptions = clearKeys.length ? { clearKeys } : undefined;
  const context = programRenameContext(before, row);
  if (!context) {
    await row.save(saveOptions);
    return null;
  }
  return renameMasterWithLinks({
    kind: 'program',
    masterId: row._id,
    context,
    actor,
    req,
    saveMaster: () => row.save(saveOptions),
  });
}

/**
 * A programme with camps must not silently move to another client — its camps would stay
 * behind. Two copies of one client are joined with "Fix old records" instead.
 */
export async function assertProgramMayChangeClient(row, nextClientId) {
  const from = trim(row?.clientId);
  const to = trim(nextClientId);
  if (!from || !to || from.toLowerCase() === to.toLowerCase()) return;
  const { programRenameCampCount } = await import('./clientRepair.js');
  const camps = await programRenameCampCount(row);
  if (camps > 0) {
    throw new AppError(
      `This programme already has ${camps} camp${camps === 1 ? '' : 's'} under its current client, so it cannot be moved to another client here. To correct the client's name, edit the name instead. To join two copies of the same client, use "Fix old records" in the Clients tab.`,
      409,
      'PROGRAM_HAS_CAMPS',
    );
  }
}

/** Combine rename results of one save into the response shape screens read. */
export function linkedUpdateSummary(...results) {
  const list = results.filter(Boolean);
  if (!list.length) return null;
  const merged = {
    total: list.reduce((n, r) => n + r.total, 0),
    areas: [],
    failed: list.reduce((n, r) => n + r.failed.length, 0),
  };
  const byLabel = new Map();
  for (const r of list) {
    for (const a of r.areas) byLabel.set(a.label, (byLabel.get(a.label) || 0) + a.count);
  }
  merged.areas = [...byLabel.entries()].map(([label, count]) => ({ label, count }));
  const one = renameSummary({ ...merged, failed: new Array(merged.failed).fill({}) });
  return { ...merged, message: one.message };
}

