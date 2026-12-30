/**
 * "Fix old records" for one client: preview counts, then apply.
 *
 * 1. Records linked to the client by id whose copied name is out of date.
 * 2. Records holding only a name that is (or was) this client's — matched ignoring capital
 *    letters and spaces, and only when no other client has or had that name. They also get a
 *    permanent link to the client.
 * 3. Camps whose division / method copy no longer matches their programme's spelling.
 * 4. Other copies of the same client (names equal ignoring capital letters / spaces), which
 *    can be joined into this one: their records move here and the empty copy is archived.
 * 5. Camps that match no programme (misspelled, or names in the wrong fields): a person picks the
 *    programme for each group (campRemap.js).
 *
 * Protected records (finance documents, payments, agreements, verifications, emails, audit)
 * are never moved or renamed.
 */
import { AppError } from '../../utils/helpers.js';
import { getRegisteredCollections, queryCollection, setFieldsByIds } from '../../store/persistence.js';
import { invalidateIdIndex } from '../../store/filedb.js';
import { writeAudit } from '../../utils/audit.js';
import { normalizeEntityId } from '../../utils/entityIds.js';
import { CampOpsClient } from './campOps.model.js';
import { normalizeCampName } from './campOps.constants.js';
import { buildCampDuplicateKey } from './campDuplicate.js';
import { buildClientMasterBusinessKeyFilter } from './clientMaster.businessKey.js';
import { nameKey, runMasterRename } from '../masters/masterRename.js';
import { applyCampRemap, describeUnmappedCamps, findUnmappedCamps, planCampRemap } from './campRemap.js';

const trim = (value) => String(value ?? '').trim();
const methodKey = (value) => nameKey(normalizeCampName(trim(value)) || value);
const ids = (id) => [...new Set([trim(id), normalizeEntityId(id)].filter(Boolean))];

/** Collections whose records keep the client they were issued to, even when two copies are joined. */
const KEEP_WITH_ORIGINAL_CLIENT = new Set([
  'camp_ops_clients',
  'finance_commercial_documents',
  'finance_invoices',
  'finance_payments',
  'finance_expenses',
  'agreements',
  'agreement_assets',
  'agreement_documents',
  'audit_logs',
  'deletion_history',
  'client_mis_runs',
  'email_deliveries',
  'notifications',
  'verification_records',
  'verification_invites',
  'camp_ops_parser_audit',
  'master_rename_jobs',
]);

/** Camps under a programme (client + division + method), for "may this programme move?" */
export async function programRenameCampCount(program) {
  const { data } = await queryCollection('camp_ops_camps', {
    count: false,
    filter: { clientId: { $in: ids(program.clientId) }, isDeleted: false },
    projection: { _id: 1, campaignType: 1, campaignName: 1 },
  });
  const division = nameKey(program.programName || program.drugTherapyName);
  const method = methodKey(program.campName);
  return data.filter((c) => nameKey(c.campaignType) === division
    && (!trim(c.campaignName) || methodKey(c.campaignName) === method)).length;
}

async function loadClientOrThrow(clientId) {
  const client = await CampOpsClient.findOne({ _id: clientId, isDeleted: false });
  if (!client) throw new AppError('Client not found', 404, 'NOT_FOUND');
  return client;
}

/** Other live clients whose name equals this one ignoring capital letters and spaces. */
async function findClientCopies(client) {
  const all = await CampOpsClient.find({ isDeleted: false }).select('name code nameHistory');
  const want = nameKey(client.name);
  return all.filter((c) => String(c._id) !== String(client._id) && nameKey(c.name) === want);
}

/** Programmes of the client and their division / method spelling, for camp alignment. */
async function programDivisionFixes(client, { dryRun }) {
  const { data: programs } = await queryCollection('camp_ops_client_masters', {
    count: false,
    filter: { clientId: { $in: ids(client._id) }, isDeleted: false },
    projection: { _id: 1, clientId: 1, programName: 1, campName: 1 },
  });
  const totals = { total: 0, failed: [] };
  for (const program of programs) {
    // from = to: aligns camps whose copy differs only by capital letters / spaces.
    const result = await runMasterRename('program', {
      programId: String(program._id),
      clientId: String(client._id),
      fromDivision: trim(program.programName),
      toDivision: trim(program.programName),
      fromMethod: normalizeCampName(trim(program.campName)),
      toMethod: normalizeCampName(trim(program.campName)),
    }, { dryRun });
    totals.total += result.total;
    totals.failed.push(...result.failed);
  }
  return totals;
}

/** Every record pointing at `fromClientId`, per collection (protected ones listed separately). */
async function recordsOfClient(fromClientId) {
  const moving = [];
  const staying = [];
  for (const name of getRegisteredCollections()) {
    if (name === 'camp_ops_clients') continue;
    let rows = [];
    try {
      ({ data: rows } = await queryCollection(name, {
        count: false,
        filter: { $or: [{ clientId: { $in: ids(fromClientId) } }, { bookingClientIds: { $in: ids(fromClientId) } }] },
      }));
    } catch {
      continue;
    }
    if (!rows.length) continue;
    (KEEP_WITH_ORIGINAL_CLIENT.has(name) ? staying : moving).push({ collection: name, rows });
  }
  return { moving, staying };
}

const COLLECTION_LABELS = {
  camp_ops_camps: 'Camps',
  camp_ops_client_masters: 'Programmes',
  camp_ops_campaigns: 'Campaigns',
  client_one_access: 'Client One access',
  client_one_members: 'Client One users',
  client_mis_schedules: 'Client MIS setups',
  logistics_usage_entries: 'Usage entries',
  asset_requests: 'Requests',
  assets: 'Assets (booking clients)',
  finance_commercial_documents: 'Finance documents',
  finance_invoices: 'Vendor bills',
};

const labelOf = (collection) => COLLECTION_LABELS[collection] || collection.replace(/_/g, ' ');

/** Patch that moves one record from the copy to the kept client. */
function movePatch(row, collection, fromIds, keep) {
  const set = {};
  if (fromIds.includes(trim(row.clientId)) || fromIds.includes(normalizeEntityId(row.clientId))) {
    set.clientId = normalizeEntityId(keep._id) || String(keep._id);
    if (typeof row.clientName === 'string') set.clientName = trim(keep.name);
  }
  if (Array.isArray(row.bookingClientIds)) {
    const keepId = normalizeEntityId(keep._id) || String(keep._id);
    const next = [...new Set(row.bookingClientIds.map((id) => (fromIds.includes(trim(id)) || fromIds.includes(normalizeEntityId(id)) ? keepId : id)))];
    if (JSON.stringify(next) !== JSON.stringify(row.bookingClientIds)) set.bookingClientIds = next;
  }
  if (collection === 'camp_ops_camps' && set.clientId) {
    const nextKey = buildCampDuplicateKey({ ...row, ...set });
    if (nextKey && nextKey !== trim(row.duplicateKey)) set.duplicateKey = nextKey;
  }
  return Object.keys(set).length ? set : null;
}

/** Problems that stop two copies being joined (would create duplicate programmes or camps). */
async function joinConflicts(moving, keep) {
  const problems = [];
  const programs = moving.find((m) => m.collection === 'camp_ops_client_masters')?.rows || [];
  for (const program of programs.filter((p) => !p.isDeleted)) {
    const { data: clash } = await queryCollection('camp_ops_client_masters', {
      count: false,
      limit: 1,
      filter: buildClientMasterBusinessKeyFilter({
        clientId: String(keep._id),
        billingGstin: program.billingGstin,
        programName: program.programName,
        campName: program.campName,
      }),
    });
    if (clash.length) {
      problems.push(`Programme "${[program.programName, program.campName].filter(Boolean).join(' – ')}" exists in both. Archive one of them first.`);
    }
  }
  const camps = (moving.find((m) => m.collection === 'camp_ops_camps')?.rows || []).filter((c) => !c.isDeleted);
  const keys = camps.map((c) => buildCampDuplicateKey({ ...c, clientId: String(keep._id) })).filter(Boolean);
  if (keys.length) {
    const { data: existing } = await queryCollection('camp_ops_camps', {
      count: false,
      filter: { duplicateKey: { $in: [...new Set(keys)] }, isDeleted: false, clientId: { $in: ids(keep._id) } },
      projection: { campId: 1 },
    });
    if (existing.length) {
      problems.push(`${existing.length} camp${existing.length === 1 ? '' : 's'} would become duplicates (same doctor, division, method, date and time), e.g. ${existing.slice(0, 3).map((c) => c.campId).join(', ')}.`);
    }
  }
  return problems;
}

/**
 * Preview (dryRun) or apply the fix for one client.
 * @param {{ joinClientIds?: string[], mappings?: { key, programId }[], canMoveClients?: boolean, dryRun?: boolean, req?, actor? }} options
 */
export async function repairClientRecords(clientId, { joinClientIds = [], mappings = [], canMoveClients = false, dryRun = true, req = null, actor = {} } = {}) {
  const client = await loadClientOrThrow(clientId);
  const copies = await findClientCopies(client);
  const copyIds = new Set(copies.map((c) => String(c._id)));
  const joining = (joinClientIds || []).map(String).filter((id) => copyIds.has(id));
  if ((joinClientIds || []).length !== joining.length) {
    throw new AppError('Only another copy of this same client (same name ignoring capital letters and spaces) can be joined into it.', 400, 'VALIDATION_ERROR');
  }

  // Camps matching no programme are read before anything below renames them.
  const unmapped = await findUnmappedCamps(client, { user: req?.user || null });
  const remapPlan = dryRun ? [] : planCampRemap(unmapped, mappings, { canMoveClients });

  // Joins first, so moved records are then aligned by the steps below.
  const joins = [];
  for (const copy of copies) {
    const { moving, staying } = await recordsOfClient(copy._id);
    const conflicts = await joinConflicts(moving, client);
    const entry = {
      clientId: String(copy._id),
      name: copy.name,
      code: copy.code,
      moves: moving.map((m) => ({ label: labelOf(m.collection), count: m.rows.length })),
      stays: staying.map((m) => ({ label: labelOf(m.collection), count: m.rows.length })),
      total: moving.reduce((n, m) => n + m.rows.length, 0),
      conflicts,
      joined: false,
    };
    if (!dryRun && joining.includes(entry.clientId)) {
      if (conflicts.length) throw new AppError(`Cannot join "${copy.name}": ${conflicts.join(' ')}`, 409, 'JOIN_CONFLICT');
      const fromIds = ids(copy._id);
      for (const m of moving) {
        const updates = m.rows.map((row) => ({ id: row._id, set: movePatch(row, m.collection, fromIds, client) })).filter((u) => u.set);
        await setFieldsByIds(m.collection, updates);
        invalidateIdIndex(m.collection);
      }
      // Keep the copy's name as history so old name-only records still resolve to this client.
      if (!Array.isArray(client.nameHistory)) client.nameHistory = [];
      if (copy.name !== client.name) {
        client.nameHistory.push({ name: copy.name, renamedTo: client.name, renamedAt: new Date().toISOString(), renamedById: actor.id || null, renamedByEmail: actor.email || '', joinedFromClientId: String(copy._id) });
      }
      await client.save();
      const copyDoc = await CampOpsClient.findOne({ _id: copy._id, isDeleted: false });
      if (copyDoc) {
        copyDoc.isDeleted = true;
        copyDoc.isActive = false;
        copyDoc.deletedAt = new Date().toISOString();
        copyDoc.deletedBy = actor.id ? String(actor.id) : null;
        copyDoc.deletionReason = `Joined into client "${client.name}" by Fix old records`;
        copyDoc.mergedIntoClientId = String(client._id);
        await copyDoc.save();
      }
      entry.joined = true;
    }
    joins.push(entry);
  }

  const history = (client.nameHistory || []).map((h) => h?.name).filter(Boolean);
  const names = await runMasterRename('client', {
    id: String(client._id),
    from: client.name,
    to: client.name,
    fallbackNames: [client.name, ...history],
    caseInsensitive: true,
  }, { dryRun });
  const divisions = await programDivisionFixes(client, { dryRun });
  const remap = await applyCampRemap(client, remapPlan);

  const summary = {
    clientId: String(client._id),
    name: client.name,
    dryRun,
    nameFixes: { total: names.total, areas: names.areas },
    divisionFixes: { total: divisions.total },
    unmapped: describeUnmappedCamps(unmapped),
    remapped: remap.total,
    remapFailed: remap.failed,
    copies: joins,
    joined: joins.filter((j) => j.joined).map((j) => j.name),
    failed: [...names.failed, ...divisions.failed, ...remap.failed].length,
    skippedNames: [],
    total: names.total + divisions.total + remap.total + joins.filter((j) => j.joined).reduce((n, j) => n + j.total, 0),
  };

  if (!dryRun) {
    await writeAudit({
      actorId: actor.id || req?.user?._id || null,
      actorEmail: actor.email || req?.user?.email || null,
      action: 'MASTER_RENAME.CLIENT_REPAIR',
      entityType: 'Client',
      entityId: String(client._id),
      after: {
        name: client.name,
        linkedRecordsUpdated: summary.total,
        nameFixes: names.counts,
        divisionFixes: divisions.total,
        campsRemapped: remap.moved,
        joined: joins.filter((j) => j.joined).map((j) => ({ clientId: j.clientId, name: j.name, moved: j.total })),
        failed: summary.failed,
      },
      requestId: req?.requestId || req?.id || null,
      source: 'UI',
      module: 'masters',
    }).catch(() => {});
  }
  return summary;
}
