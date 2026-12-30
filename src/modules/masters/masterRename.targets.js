/**
 * Which records keep a copy of each master's name, and how a correction reaches them.
 *
 * Each target: { key, label, collection, projection?, queries(ctx) → filters,
 *   patch(doc, ctx) → { set, unset } | null, protect?(doc) → true to leave alone,
 *   checkConflicts?(updates) → [{ id, error }] }.
 *
 * Kept out on purpose (they keep the name they were issued with): finance commercial
 * documents and their snapshots, submitted / paid vendor bills, payment ledger, agreements
 * and agreement asset snapshots, verification records and invites, location verifications,
 * sent emails and Client MIS runs, notifications, audit logs and deletion history.
 */
import { queryCollection } from '../../store/persistence.js';
import { normalizeEntityId } from '../../utils/entityIds.js';
import { normalizeCampName } from '../campOps/campOps.constants.js';
import { buildCampDuplicateKey } from '../campOps/campDuplicate.js';

export const MASTER_RENAME_LABELS = {
  client: 'Client',
  program: 'Client Master programme',
  contact: 'Contact',
  product: 'Product',
  supplier: 'Vendor / Supplier',
  hq: 'HQ',
  expenseCategory: 'Expense Category',
  expenseSubCategory: 'Expense Sub-Category',
};

const trim = (value) => String(value ?? '').trim();
const key = (value) => trim(value).toLowerCase().replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ');
const methodKey = (value) => key(normalizeCampName(trim(value)) || value);
const blankId = (value) => value == null || trim(value) === '' || trim(value) === 'null';
const ids = (id) => [...new Set([trim(id), normalizeEntityId(id)].filter(Boolean))];
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Set `field` to ctx.to when it differs (id-linked copies always follow the master). */
function follow(doc, field, to) {
  if (!trim(to) || trim(doc[field]) === trim(to)) return null;
  return { [field]: trim(to) };
}

/**
 * Set `field` only when it still holds the old name (any case / spacing) — for copies that a
 * person may have typed differently on purpose (e.g. a courier "to" name).
 */
function followIfCopy(doc, field, ctx) {
  const current = trim(doc[field]);
  if (!current || current === trim(ctx.to)) return null;
  if (key(current) !== key(ctx.from) && key(current) !== key(ctx.to)) return null;
  return { [field]: trim(ctx.to) };
}

function merge(...parts) {
  const set = Object.assign({}, ...parts.filter(Boolean));
  return Object.keys(set).length ? { set } : null;
}

/** Keep a camp's duplicate key in step when its client / division / method copy changes. */
function withCampDuplicateKey(doc, patch) {
  if (!patch) return null;
  const next = { ...doc, ...patch.set };
  const nextKey = buildCampDuplicateKey(next);
  const prevKey = trim(doc.duplicateKey);
  if (nextKey === prevKey) return patch;
  if (nextKey) return { set: { ...patch.set, duplicateKey: nextKey }, unset: patch.unset };
  return { set: patch.set, unset: [...(patch.unset || []), 'duplicateKey'] };
}

/** Never let a correction make two live camps share one duplicate key. */
export async function campDuplicateConflicts(updates) {
  const changing = updates.filter((u) => u.set.duplicateKey && !u.doc.isDeleted);
  if (!changing.length) return [];
  const blocked = [];
  const claimed = new Map();
  const keys = [...new Set(changing.map((u) => u.set.duplicateKey))];
  const { data } = await queryCollection('camp_ops_camps', {
    count: false,
    filter: { duplicateKey: { $in: keys }, isDeleted: false },
    projection: { _id: 1, duplicateKey: 1, campId: 1 },
  });
  const movingIds = new Set(changing.map((u) => String(u.id)));
  for (const row of data) {
    if (!movingIds.has(String(row._id))) claimed.set(row.duplicateKey, row.campId || String(row._id));
  }
  for (const u of changing) {
    const k = u.set.duplicateKey;
    if (claimed.has(k)) {
      blocked.push({ id: u.id, error: `Would duplicate camp ${claimed.get(k)}` });
      continue;
    }
    claimed.set(k, u.doc.campId || String(u.id));
  }
  return blocked;
}

const CAMP_PROJECTION = {
  _id: 1, campId: 1, clientId: 1, clientName: 1, doctorName: 1, campaignType: 1, campaignName: 1,
  campDate: 1, startTime: 1, duplicateKey: 1, isDeleted: 1, hcwContactId: 1, hcwName: 1,
  expenseSubCategoryId: 1, expenseSubCategory: 1, financeProcessedAt: 1, paymentConfirmedAt: 1,
};

/* ------------------------------------------------------------------ client */

/**
 * Client names usable for name-only records: not the current or past name of any other
 * client (compared ignoring case and spaces), so two different clients are never merged.
 */
async function prepareClient(ctx) {
  const { data: clients } = await queryCollection('camp_ops_clients', {
    count: false,
    filter: { isDeleted: false },
    projection: { _id: 1, name: 1, nameHistory: 1 },
  });
  const selfIds = new Set(ids(ctx.id));
  const taken = new Set();
  for (const client of clients) {
    if (selfIds.has(trim(client._id)) || selfIds.has(normalizeEntityId(client._id))) continue;
    taken.add(key(client.name));
    for (const h of client.nameHistory || []) taken.add(key(h?.name));
  }
  const wanted = [...new Set([ctx.from, ...(ctx.fallbackNames || [])].map(trim).filter(Boolean))];
  const fallbackNames = wanted.filter((name) => !taken.has(key(name)));
  return {
    fallbackNames,
    skippedNames: wanted.filter((name) => taken.has(key(name))),
    selfIds: [...selfIds],
  };
}

function clientNameFilter(field, ctx) {
  if (!ctx.fallbackNames?.length) return null;
  if (ctx.caseInsensitive) {
    return { $or: ctx.fallbackNames.map((name) => ({ [field]: new RegExp(`^\\s*${escapeRegex(name).replace(/\s+/g, '\\s+')}\\s*$`, 'i') })) };
  }
  return { [field]: { $in: ctx.fallbackNames } };
}

function isNameOnlyMatch(doc, idField, textField, ctx) {
  if (!blankId(doc[idField])) return false;
  const k = key(doc[textField]);
  return ctx.fallbackNames.some((name) => (ctx.caseInsensitive ? key(name) === k : trim(name) === trim(doc[textField])));
}

/** Client copy: id-linked rows always; name-only rows get the name and a permanent link. */
function clientTarget({ keyName, label, collection, idField = 'clientId', textField = 'clientName', nameOnly = false, projection = null, camps = false }) {
  return {
    key: keyName,
    label,
    collection,
    projection,
    queries: (ctx) => [
      { [idField]: { $in: ctx.selfIds } },
      nameOnly ? clientNameFilter(textField, ctx) : null,
    ],
    patch: (doc, ctx) => {
      const linked = ctx.selfIds.includes(trim(doc[idField])) || ctx.selfIds.includes(normalizeEntityId(doc[idField]));
      let patch = null;
      if (linked) patch = merge(follow(doc, textField, ctx.to));
      else if (nameOnly && isNameOnlyMatch(doc, idField, textField, ctx)) {
        patch = merge(follow(doc, textField, ctx.to), ctx.attachId === false ? null : { [idField]: normalizeEntityId(ctx.id) || trim(ctx.id) });
      }
      return camps ? withCampDuplicateKey(doc, patch) : patch;
    },
    checkConflicts: camps ? campDuplicateConflicts : undefined,
  };
}

const CLIENT_TARGETS = {
  prepare: prepareClient,
  list: [
    clientTarget({ keyName: 'programs', label: 'Programmes', collection: 'camp_ops_client_masters' }),
    clientTarget({ keyName: 'camps', label: 'Camps', collection: 'camp_ops_camps', nameOnly: true, projection: CAMP_PROJECTION, camps: true }),
    clientTarget({ keyName: 'campaigns', label: 'Campaigns', collection: 'camp_ops_campaigns', nameOnly: true }),
    clientTarget({ keyName: 'clientOne', label: 'Client One access', collection: 'client_one_access' }),
    clientTarget({ keyName: 'clientMis', label: 'Client MIS setups', collection: 'client_mis_schedules' }),
    clientTarget({ keyName: 'usage', label: 'Usage entries', collection: 'logistics_usage_entries', nameOnly: true }),
    clientTarget({ keyName: 'requests', label: 'Requests', collection: 'asset_requests', nameOnly: true }),
  ],
};

/* ------------------------------------------------- programme: division + method */

/**
 * Camps link to a programme by client + division + method text. A camp is moved with the
 * programme only when no other programme of the same client could also own it.
 */
async function prepareProgram(ctx) {
  const { data: programs } = await queryCollection('camp_ops_client_masters', {
    count: false,
    filter: { clientId: { $in: ids(ctx.clientId) }, isDeleted: false },
    projection: { _id: 1, programName: 1, campName: 1 },
  });
  const self = ids(ctx.programId);
  const others = programs.filter((p) => !self.includes(trim(p._id)) && !self.includes(normalizeEntityId(p._id)));
  const divisions = new Set([key(ctx.fromDivision), key(ctx.toDivision)].filter(Boolean));
  const methods = new Set([methodKey(ctx.fromMethod), methodKey(ctx.toMethod)].filter(Boolean));
  const ambiguous = others.some((p) => divisions.has(key(p.programName)) && methods.has(methodKey(p.campName)));
  const divisionShared = others.some((p) => divisions.has(key(p.programName)));
  return { divisions: [...divisions], methods: [...methods], ambiguous, divisionShared, clientIds: ids(ctx.clientId) };
}

const PROGRAM_TARGETS = {
  prepare: prepareProgram,
  list: [
    {
      key: 'camps',
      label: 'Camps',
      collection: 'camp_ops_camps',
      projection: CAMP_PROJECTION,
      queries: (ctx) => (ctx.ambiguous ? [] : [{ clientId: { $in: ctx.clientIds } }]),
      patch: (doc, ctx) => {
        if (!ctx.divisions.includes(key(doc.campaignType))) return null;
        const method = methodKey(doc.campaignName);
        const blankMethod = !trim(doc.campaignName);
        if (blankMethod ? ctx.divisionShared : !ctx.methods.includes(method)) return null;
        return withCampDuplicateKey(doc, merge(
          follow(doc, 'campaignType', ctx.toDivision),
          blankMethod ? null : follow(doc, 'campaignName', ctx.toMethod),
        ));
      },
      checkConflicts: campDuplicateConflicts,
    },
    {
      key: 'clientOne',
      label: 'Client One access',
      collection: 'client_one_access',
      queries: (ctx) => [{ clientMasterId: { $in: ids(ctx.programId) } }],
      patch: (doc, ctx) => merge(follow(doc, 'programName', ctx.toDivision), follow(doc, 'campName', ctx.toMethod)),
    },
    {
      key: 'requests',
      label: 'Requests',
      collection: 'asset_requests',
      queries: (ctx) => [{ clientMasterId: { $in: ids(ctx.programId) } }],
      patch: (doc, ctx) => merge(follow(doc, 'divisionTherapy', ctx.toDivision)),
    },
  ],
};

/* ----------------------------------------------------------------- contact */

/** Copy of a contact's name, by id; `copyOnly` fields change only while they hold the old name. */
function idCopyTarget({ keyName, label, collection, pairs, extraFilter = {}, protect }) {
  return {
    key: keyName,
    label,
    collection,
    protect,
    queries: (ctx) => pairs.map(([idField]) => ({ ...extraFilter, [idField]: { $in: ids(ctx.id) } })),
    patch: (doc, ctx) => {
      const self = ids(ctx.id);
      const parts = pairs.map(([idField, textField, copyOnly]) => {
        const linked = self.includes(trim(doc[idField])) || self.includes(normalizeEntityId(doc[idField]));
        if (!linked) return null;
        return copyOnly ? followIfCopy(doc, textField, ctx) : follow(doc, textField, ctx.to);
      });
      return merge(...parts);
    },
  };
}

/** Finance has taken over the camp: its payout record keeps the names it was paid with. */
const campInFinance = (doc) => Boolean(doc.financeProcessedAt || doc.paymentConfirmedAt);

const CONTACT_TARGETS = {
  list: [
    idCopyTarget({ keyName: 'camps', label: 'Camps (assigned HCW)', collection: 'camp_ops_camps', pairs: [['hcwContactId', 'hcwName']], protect: campInFinance }),
    idCopyTarget({ keyName: 'assets', label: 'Assets (custodian)', collection: 'assets', pairs: [['contactId', 'custodianName', true]] }),
    idCopyTarget({
      keyName: 'requests',
      label: 'Requests',
      collection: 'asset_requests',
      pairs: [
        ['traineeContactId', 'traineeName', true],
        ['preferredVendorContactId', 'preferredVendor', true],
        ['fromContactId', 'fromName', true],
        ['toContactId', 'toName', true],
      ],
    }),
    idCopyTarget({ keyName: 'vendors', label: 'Vendor / supplier contact', collection: 'logistics_suppliers', pairs: [['contactId', 'contactName', true]] }),
  ],
};

/* ----------------------------------------------------------------- product */

const PRODUCT_TARGETS = {
  list: [
    idCopyTarget({
      keyName: 'inventory',
      label: 'Inventory transactions',
      collection: 'logistics_in_out_entries',
      pairs: [['productId', 'productName', true], ['productId', 'deviceName', true]],
    }),
    idCopyTarget({ keyName: 'stock', label: 'Stock items', collection: 'logistics_stock_items', pairs: [['productId', 'name', true]] }),
    {
      key: 'requests',
      label: 'Request lines',
      collection: 'asset_requests',
      projection: { _id: 1, logisticsProducts: 1 },
      queries: () => [{ 'logisticsProducts.0': { $exists: true } }],
      patch: (doc, ctx) => {
        const self = ids(ctx.id);
        let changed = false;
        const lines = (doc.logisticsProducts || []).map((line) => {
          if (!line || !(self.includes(trim(line.productId)) || self.includes(normalizeEntityId(line.productId)))) return line;
          const next = followIfCopy(line, 'productName', ctx);
          if (!next) return line;
          changed = true;
          return { ...line, ...next };
        });
        return changed ? { set: { logisticsProducts: lines } } : null;
      },
    },
  ],
};

/* ------------------------------------------------------- vendor / supplier */

const SUPPLIER_TARGETS = {
  list: [
    // Draft bills only — submitted, approved and paid bills keep the vendor name they were raised with.
    idCopyTarget({ keyName: 'bills', label: 'Draft vendor bills', collection: 'finance_invoices', pairs: [['vendorMasterId', 'vendorName', true]], extraFilter: { status: 'draft', isDeleted: false } }),
    idCopyTarget({ keyName: 'inventory', label: 'Inventory transactions', collection: 'logistics_in_out_entries', pairs: [['supplierId', 'vendor', true]] }),
  ],
};

/* ---------------------------------------------------------------------- HQ */

const HQ_TARGETS = {
  list: [
    idCopyTarget({ keyName: 'geoGrants', label: 'Client HQ / City grants', collection: 'client_device_geo_grants', pairs: [['hqId', 'hqName']] }),
    {
      key: 'clientOne',
      label: 'Client One location limits',
      collection: 'client_one_access',
      projection: { _id: 1, deviceGeoGrants: 1 },
      queries: () => [{ 'deviceGeoGrants.0': { $exists: true } }],
      patch: (doc, ctx) => {
        const self = ids(ctx.id);
        let changed = false;
        const grants = (doc.deviceGeoGrants || []).map((g) => {
          if (!g || !(self.includes(trim(g.hqId)) || self.includes(normalizeEntityId(g.hqId)))) return g;
          if (trim(g.hqName) === trim(ctx.to)) return g;
          changed = true;
          return { ...g, hqName: trim(ctx.to) };
        });
        return changed ? { set: { deviceGeoGrants: grants } } : null;
      },
    },
  ],
};

/* --------------------------------------------------------- expense masters */

const EXPENSE_SUB_CATEGORY_TARGETS = {
  list: [
    idCopyTarget({ keyName: 'camps', label: 'Camps', collection: 'camp_ops_camps', pairs: [['expenseSubCategoryId', 'expenseSubCategory']], protect: campInFinance }),
    idCopyTarget({ keyName: 'bills', label: 'Draft vendor bills', collection: 'finance_invoices', pairs: [['expenseSubCategoryId', 'expenseSubCategory', true]], extraFilter: { status: 'draft', isDeleted: false } }),
  ],
};

const EXPENSE_CATEGORY_TARGETS = {
  list: [
    idCopyTarget({ keyName: 'subCategories', label: 'Expense sub-categories', collection: 'logistics_expense_sub_categories', pairs: [['categoryId', 'categoryName']] }),
  ],
};

export const MASTER_RENAME_TARGETS = {
  client: CLIENT_TARGETS,
  program: PROGRAM_TARGETS,
  contact: CONTACT_TARGETS,
  product: PRODUCT_TARGETS,
  supplier: SUPPLIER_TARGETS,
  hq: HQ_TARGETS,
  expenseCategory: EXPENSE_CATEGORY_TARGETS,
  expenseSubCategory: EXPENSE_SUB_CATEGORY_TARGETS,
};
