/**
 * Camps whose client / division / method text matches no programme: misspelled, typed in the
 * wrong fields, or left behind when the programme was corrected. "Fix old records" lists them in
 * groups, suggests the programme, and moves a whole group once a person confirms it.
 *
 * Only the three names, the client link and the duplicate key change. Amounts, finance
 * documents and everything else on the camp stay.
 */
import { AppError } from '../../utils/helpers.js';
import { normalizeEntityId } from '../../utils/entityIds.js';
import { invalidateIdIndex } from '../../store/filedb.js';
import { queryCollection, setFieldsByIds } from '../../store/persistence.js';
import { nameKey } from '../masters/masterRename.js';
import { campDuplicateConflicts } from '../masters/masterRename.targets.js';
import { isClientMasterInScope, resolveCampClientScope } from './campOps.clientAccess.js';
import { normalizeCampName } from './campOps.constants.js';
import { buildCampDuplicateKey } from './campDuplicate.js';

const trim = (value) => String(value ?? '').trim();
const idKey = (id) => trim(normalizeEntityId(id) || id).toLowerCase();
const methodKey = (value) => nameKey(normalizeCampName(trim(value)) || value);
const words = (value) => nameKey(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(' ');
const digits = (value) => trim(value).replace(/\D/g, '');

/** Letters added, dropped, changed or swapped between two short names. */
function typos(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/**
 * The same name with a slip in it. Short names must be equal (ECG and EEG are different tests),
 * and so must numbers (Phase 1 and Phase 2 are different programmes).
 */
export function looksSame(a, b) {
  const x = words(a);
  const y = words(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const shortest = Math.min(x.length, y.length);
  if (shortest < 5 || digits(a) !== digits(b)) return false;
  return typos(x, y) <= (shortest < 10 ? 1 : 2);
}

const sameMethod = (a, b) => looksSame(a, b) || (trim(a) && methodKey(a) === methodKey(b));

/** Names this client and its programmes had before, from the client's history and the Activity Log. */
async function pastNames(client, programs) {
  const { data: logs } = await queryCollection('audit_logs', {
    count: false,
    filter: {
      action: { $in: ['camp_ops.client_update', 'camp_ops.client_master_update'] },
      entityId: { $in: [client, ...programs].flatMap((row) => [String(row._id), normalizeEntityId(row._id)]).filter(Boolean) },
    },
    projection: { _id: 1, entityId: 1, before: 1 },
  });
  const beforeOf = (row) => logs.filter((log) => idKey(log.entityId) === idKey(row._id)).map((log) => log.before || {});
  return {
    client: [...(client.nameHistory || []), ...beforeOf(client)].map((entry) => trim(entry?.name)).filter(Boolean),
    program: new Map(programs.map((p) => [String(p._id), beforeOf(p).map((b) => ({
      division: trim(b.programName || b.drugTherapyName), method: trim(b.campName),
    }))])),
  };
}

const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

/** The one programme these three names clearly mean, or null. */
function suggest(group, { clientNames, programs, past, linked }) {
  const text = [group.clientName, group.division, group.method];
  const isClient = (value) => clientNames.some((name) => looksSame(name, value));
  const former = programs.filter((p) => (linked || isClient(group.clientName))
    && past.program.get(String(p._id)).some((n) => nameKey(n.division) === nameKey(group.division) && methodKey(n.method) === methodKey(group.method)));
  if (former.length === 1) return { programId: String(former[0]._id), reason: 'former' };
  if (former.length) return null;
  const hits = new Map();
  for (const p of programs) {
    // In the right fields first; then the same names in another order.
    const order = ORDERS.find(([c, d, m]) => (isClient(text[c]) || (linked && c === 0))
      && looksSame(text[d], p.programName) && sameMethod(text[m], p.campName));
    if (order) hits.set(String(p._id), order[0] === 0 && order[1] === 1 ? 'spelling' : 'order');
  }
  if (hits.size !== 1) return null;
  const [[programId, reason]] = hits;
  return { programId, reason };
}

/**
 * Groups of camps to connect. Camps outside this client are listed only to people who see
 * every client, and only when one of the three names looks like this client.
 */
export async function findUnmappedCamps(client, { user = null } = {}) {
  const scope = user ? await resolveCampClientScope(user) : null;
  const [{ data: allClients }, { data: allPrograms }] = await Promise.all([
    queryCollection('camp_ops_clients', { count: false, filter: { isDeleted: false }, projection: { _id: 1, name: 1, nameHistory: 1 } }),
    queryCollection('camp_ops_client_masters', { count: false, filter: { isDeleted: false }, projection: { _id: 1, clientId: 1, programName: 1, drugTherapyName: 1, campName: 1 } }),
  ]);
  const self = idKey(client._id);
  const clients = new Map(allClients.map((c) => [idKey(c._id), c]));
  const byClient = new Map();
  for (const p of allPrograms) {
    p.programName = trim(p.programName || p.drugTherapyName);
    const id = idKey(p.clientId);
    byClient.set(id, [...(byClient.get(id) || []), p]);
  }
  const programs = byClient.get(self) || [];
  const past = await pastNames(client, programs);
  const clientNames = [client.name, ...past.client];
  // A name that is also another client's says nothing about whose camp it is.
  const others = new Set(allClients.filter((c) => idKey(c._id) !== self)
    .flatMap((c) => [c.name, ...(c.nameHistory || []).map((h) => h?.name)]).map(nameKey));
  const ownNames = new Set(clientNames.map(nameKey).filter((name) => name && !others.has(name)));

  const fits = (camp, list = []) => {
    const sameDivision = list.filter((p) => nameKey(p.programName) === nameKey(camp.campaignType));
    return trim(camp.campaignName)
      ? sameDivision.some((p) => methodKey(p.campName) === methodKey(camp.campaignName))
      : sameDivision.length === 1;
  };

  const { data: camps } = await queryCollection('camp_ops_camps', {
    count: false,
    filter: { isDeleted: false },
    projection: {
      _id: 1, campId: 1, clientId: 1, clientName: 1, campaignType: 1, campaignName: 1,
      doctorName: 1, campDate: 1, startTime: 1, duplicateKey: 1, isDeleted: 1,
    },
  });
  const groups = new Map();
  for (const camp of camps) {
    const owner = clients.get(idKey(camp.clientId)) || null;
    const linked = owner ? idKey(owner._id) === self : ownNames.has(nameKey(camp.clientName));
    let otherClient = '';
    if (linked) {
      if (fits(camp, programs)) continue;
    } else {
      if (scope) continue;
      const text = [camp.clientName, camp.campaignType, camp.campaignName];
      if (owner) {
        // Another client's camp: only if that client is this one misspelled, or the names are in the wrong fields.
        const misspelledCopy = looksSame(owner.name, client.name);
        if (!misspelledCopy && (fits(camp, byClient.get(idKey(owner._id))) || !text.slice(1).some((v) => looksSame(v, client.name)))) continue;
        otherClient = owner.name;
      } else if (!text.some((value) => clientNames.some((name) => looksSame(name, value)))) continue;
    }
    const key = [owner ? idKey(owner._id) : '', ...[camp.clientName, camp.campaignType, camp.campaignName].map(nameKey)].join('|');
    if (!groups.has(key)) {
      groups.set(key, {
        key, clientName: trim(owner?.name || camp.clientName), division: trim(camp.campaignType), method: trim(camp.campaignName), otherClient, linked, camps: [],
      });
    }
    groups.get(key).camps.push(camp);
  }
  const choices = programs.filter((p) => isClientMasterInScope(scope, p));
  const list = [...groups.values()].sort((a, b) => b.camps.length - a.camps.length);
  for (const group of list) group.suggestion = suggest(group, { clientNames, programs: choices, past, linked: group.linked });
  return { groups: list, programs: choices };
}

/** What the screen needs, without the camp records. */
export function describeUnmappedCamps({ groups, programs }) {
  return {
    total: groups.reduce((n, g) => n + g.camps.length, 0),
    groups: groups.map(({ camps, linked, ...group }) => ({
      ...group,
      count: camps.length,
      campIds: camps.slice(0, 3).map((c) => c.campId),
    })),
    programs: programs.map((p) => ({ id: String(p._id), division: p.programName, method: normalizeCampName(trim(p.campName)) })),
  };
}

/** Check the choices against what is there now, before anything is changed. */
export function planCampRemap({ groups, programs }, mappings = [], { canMoveClients = false } = {}) {
  const plan = new Map();
  for (const mapping of mappings) {
    const group = groups.find((g) => g.key === mapping?.key);
    const program = programs.find((p) => String(p._id) === String(mapping?.programId));
    if (!group || !program) {
      throw new AppError('These camps or programmes changed since you opened this window. Close it and open it again.', 409, 'CONFLICT');
    }
    if (group.otherClient && !canMoveClients) {
      throw new AppError('Only users who can archive records may move camps from another client', 403, 'FORBIDDEN');
    }
    plan.set(group.key, { group, program });
  }
  return [...plan.values()];
}

/** Connect each planned group to its programme. */
export async function applyCampRemap(client, plan) {
  const result = { total: 0, failed: [], moved: [] };
  for (const { group, program } of plan) {
    const names = {
      clientId: normalizeEntityId(client._id) || String(client._id),
      clientName: trim(client.name),
      campaignType: program.programName,
      campaignName: normalizeCampName(trim(program.campName)) || group.method,
    };
    const updates = group.camps.map((doc) => {
      const duplicateKey = buildCampDuplicateKey({ ...doc, ...names });
      return { id: doc._id, doc, set: { ...names, ...(duplicateKey ? { duplicateKey } : {}) }, unset: duplicateKey ? [] : ['duplicateKey'] };
    });
    const blocked = await campDuplicateConflicts(updates);
    const blockedIds = new Set(blocked.map((b) => String(b.id)));
    const free = updates.filter((u) => !blockedIds.has(String(u.id)));
    const written = free.length
      ? await setFieldsByIds('camp_ops_camps', free.map(({ id, set, unset }) => ({ id, set, unset })))
      : { failed: [] };
    invalidateIdIndex('camp_ops_camps');
    const failed = [...blocked, ...written.failed];
    const failedIds = new Set(failed.map((f) => String(f.id)));
    const campIdOf = (id) => updates.find((u) => String(u.id) === String(id))?.doc.campId || String(id);
    result.failed.push(...failed.map((f) => ({ campId: campIdOf(f.id), error: f.error })));
    const campIds = updates.filter((u) => !failedIds.has(String(u.id))).map((u) => u.doc.campId);
    result.total += campIds.length;
    result.moved.push({
      from: [group.clientName, group.division, group.method], to: [names.clientName, names.campaignType, names.campaignName], campIds,
    });
  }
  return result;
}
