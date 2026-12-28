/**
 * Payment history (finance_payments): one row per payment made from Finance One or
 * Request One. The payee and PAN are copied onto the row when it is paid, so later
 * Contact Directory changes never move money between payees.
 *
 * Source records keep a running paid total, so each row is the change in that total.
 * A lower total is stored as a negative correction, never by deleting history.
 */
import { readFields } from '../../store/readFields.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { AssetRequest } from '../assetRequests/assetRequest.model.js';
import { Contact } from '../contacts/contact.model.js';
import { enrichCampPayoutsWithPayee } from '../contacts/campPayoutPayee.js';
import { LogisticsSupplier } from '../logistics/logistics.model.js';
import { User } from '../users/user.model.js';
import { FinanceInvoice, FinancePayment } from './finance.model.js';
import { toPaymentDay } from './paymentDate.js';
import { normalizeVendorBillStatus } from './vendorBill.constants.js';

export const PAYMENT_SOURCE_LABELS = Object.freeze({
  camp: 'Camp',
  vendor_bill: 'Vendor Bill',
  reimbursement: 'Reimbursement',
});

const PAN_FORMAT = /^[A-Z]{5}\d{4}[A-Z]$/;

const str = (value) => (value == null ? '' : String(value).trim());
const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;
const plain = (doc) => (doc?.toObject ? doc.toObject() : { ...doc });

export function normalizePan(value) {
  return str(value).toUpperCase().replace(/[\s-]+/g, '');
}

export function isValidPan(pan) {
  return PAN_FORMAT.test(pan);
}

/** XXXXXX234F: enough to recognise a PAN without exposing it. */
export function maskPan(pan) {
  return pan ? `${'X'.repeat(Math.max(0, pan.length - 4))}${pan.slice(-4)}` : '';
}

/** Indian financial year, April to March: 2026-12-18 → 2026-27. */
export function financialYearOf(day) {
  const match = /^(\d{4})-(\d{2})/.exec(str(day));
  if (!match) return '';
  const start = Number(match[2]) >= 4 ? Number(match[1]) : Number(match[1]) - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

export function currentFinancialYear(now = new Date()) {
  return financialYearOf(toPaymentDay(now.toISOString()));
}

/** Money paid so far according to the source record. */
export function paidTotalOf(sourceType, doc = {}) {
  if (sourceType === 'reimbursement') {
    return doc.status === 'COMPLETED' ? round2(doc.processAmount) : 0;
  }
  const paid = round2(doc.paidAmount);
  if (paid > 0) return paid;
  // Older records were marked paid without typing an amount: the full amount was paid.
  if (sourceType === 'vendor_bill') {
    return normalizeVendorBillStatus(doc.status) === 'paid' ? round2(doc.totalAmount) : 0;
  }
  return str(doc.financePaymentStatus).toLowerCase() === 'paid' ? round2(doc.totalPayout) : 0;
}

function paymentDetails(sourceType, doc) {
  const raw = {
    camp: () => ({
      sourceRef: doc.campId,
      description: [doc.clientName, doc.campaignName].map(str).filter(Boolean).join(' · '),
      paidOn: doc.financeProcessedAt,
      transactionId: doc.transactionId,
      paymentMode: 'Bank transfer',
      remark: doc.paymentRemark,
    }),
    vendor_bill: () => ({
      sourceRef: doc.billNumber || doc.invoiceNumber || doc.invoiceKey,
      description: [doc.expenseCategory, doc.expenseSubCategory].map(str).filter(Boolean).join(' · '),
      paidOn: doc.paidAt,
      transactionId: doc.transactionId,
      paymentMode: doc.paymentMode,
      remark: doc.paymentRemark,
    }),
    reimbursement: () => ({
      sourceRef: doc.requestNumber,
      description: [doc.expenseCategory, doc.expenseSubCategory].map(str).filter(Boolean).join(' · '),
      paidOn: doc.processPaidOn || doc.completedAt,
      transactionId: doc.processReference,
      paymentMode: 'Bank transfer',
      remark: doc.processRemark,
    }),
  }[sourceType]();
  const paidOn = toPaymentDay(raw.paidOn) || toPaymentDay(doc.updatedAt || doc.createdAt);
  return {
    sourceRef: str(raw.sourceRef),
    description: str(raw.description),
    paidOn,
    financialYear: financialYearOf(paidOn),
    transactionId: str(raw.transactionId),
    paymentMode: str(raw.paymentMode),
    remark: str(raw.remark),
  };
}

/** With `fields`, only those are read and the rows cannot be saved. */
export async function loadByIds(model, ids, fields = '') {
  const unique = [...new Set(ids.map(str).filter(Boolean))];
  if (!unique.length) return new Map();
  const filter = { _id: { $in: unique } };
  const rows = fields ? await readFields(model, filter, fields) : await model.find(filter);
  return new Map(rows.map((row) => [String(row._id), row]));
}

/** Who was paid, for many source records at once. Deleted contacts still resolve. */
async function resolvePayees(items) {
  const camps = items.filter((item) => item.sourceType === 'camp');
  const campPayees = await enrichCampPayoutsWithPayee(
    camps.map(({ doc }) => ({ hcwContactId: doc.hcwContactId, hcwName: doc.hcwName })),
  );
  const payeeByItem = new Map(camps.map((item, i) => [item, campPayees[i]]));

  const refs = items.map((item) => {
    const { sourceType, doc } = item;
    if (sourceType === 'camp') {
      const payee = payeeByItem.get(item);
      return { contactId: str(payee.payeeContactId), name: str(payee.payeeName) };
    }
    if (sourceType === 'vendor_bill') {
      return { contactId: str(doc.contactId), supplierId: str(doc.vendorMasterId), name: str(doc.vendorName) };
    }
    const forOther = doc.raisedFor === 'OTHER';
    return {
      contactId: forOther ? str(doc.raisedForContactId) : '',
      userId: forOther ? '' : str(doc.requestorId?._id || doc.requestorId),
      name: str(doc.payeeName) === 'Self' ? '' : str(doc.payeeName),
    };
  });

  const [contacts, suppliers, users] = await Promise.all([
    loadByIds(Contact, refs.map((ref) => ref.contactId)),
    loadByIds(LogisticsSupplier, refs.map((ref) => ref.supplierId)),
    loadByIds(User, refs.map((ref) => ref.userId)),
  ]);

  return refs.map((ref) => {
    const contact = contacts.get(ref.contactId);
    const supplier = suppliers.get(ref.supplierId);
    const user = users.get(ref.userId);
    return {
      payeeName: ref.name || str(contact?.name) || str(supplier?.name) || str(user?.fullName) || str(user?.email),
      payeeContactId: ref.contactId,
      payeeSupplierId: ref.supplierId || '',
      payeeUserId: ref.userId || '',
      pan: normalizePan(contact?.panNumber) || normalizePan(supplier?.panCard),
    };
  });
}

function snapshotOf(entry) {
  const { payeeName, payeeContactId, payeeSupplierId, payeeUserId, pan } = entry;
  return { payeeName, payeeContactId, payeeSupplierId, payeeUserId, pan };
}

function newestFirst(a, b) {
  return String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    || (Number(b.sequence) || 0) - (Number(a.sequence) || 0);
}

/**
 * Rows needed to take a source from `recorded` to `target`.
 * A reduction reverses the payee and year of the latest payment it corrects.
 */
function buildEntry({ sourceType, doc, amount, payee, latest, origin, actor, sequence }) {
  const details = paymentDetails(sourceType, doc);
  const correction = amount < 0;
  return {
    sourceType,
    sourceId: String(doc._id),
    ...details,
    ...(correction && latest ? { paidOn: latest.paidOn, financialYear: latest.financialYear } : {}),
    ...(correction && latest ? snapshotOf(latest) : payee),
    amount: round2(amount),
    kind: correction ? 'correction' : 'payment',
    origin,
    sequence,
    recordedById: actor?._id || null,
    recordedByEmail: str(actor?.email),
    isDeleted: false,
  };
}

let chain = Promise.resolve();
/** One ledger write at a time, so two saves cannot both fill the same gap. */
function serialized(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

async function writeSourcePayment({ sourceType, before, after, actor, correcting = false }) {
  const beforeDoc = { ...plain(before), _id: after._id };
  const afterDoc = plain(after);
  const entries = (await FinancePayment.find({ sourceType, sourceId: String(after._id) })).sort(newestFirst);
  const recorded = round2(entries.reduce((sum, row) => sum + (Number(row.amount) || 0), 0));
  const paidBefore = paidTotalOf(sourceType, beforeDoc);
  const paidAfter = paidTotalOf(sourceType, afterDoc);
  const catchUp = round2(paidBefore - recorded);
  const change = round2(paidAfter - paidBefore);

  // An Admin correcting a finished payment also fixes the date, UTR and remark of the row it corrects
  if (paidAfter > 0 && !catchUp && (!change || correcting)) {
    const latest = entries.find((row) => row.kind === 'payment');
    const details = paymentDetails(sourceType, afterDoc);
    const edited = latest && ['paidOn', 'transactionId', 'remark']
      .some((key) => (details[key] || correcting) && details[key] !== str(latest[key]));
    if (edited) {
      Object.assign(latest, details);
      await latest.save(correcting ? { clearKeys: ['remark'] } : undefined);
    }
  }
  if (!catchUp && !change) return [];

  const [payee] = await resolvePayees([{ sourceType, doc: afterDoc }]);
  const rows = [];
  let latest = entries.find((row) => row.kind === 'payment') || null;
  let sequence = entries.length;
  for (const [amount, doc, origin] of [[catchUp, beforeDoc, 'import'], [change, afterDoc, 'live']]) {
    if (!amount) continue;
    sequence += 1;
    const row = buildEntry({ sourceType, doc, amount, payee, latest, origin, actor, sequence });
    rows.push(row);
    if (row.kind === 'payment') latest = row;
  }
  return FinancePayment.insertMany(rows);
}

/**
 * Call after the source record is saved. Never throws: the payment is already stored,
 * and an error here would invite the user to pay again. A missed row stays visible as
 * "not in the ledger yet" and is added by syncPaymentLedger.
 */
export async function recordSourcePayment(params) {
  try {
    return await serialized(() => writeSourcePayment(params));
  } catch (err) {
    console.error('[finance] payment history not written:', params?.sourceType, String(params?.after?._id || ''), err?.message);
    return [];
  }
}

/** `amountFields`: what paidTotalOf reads for that type. */
const SOURCES = [
  {
    sourceType: 'camp',
    model: CampOpsCamp,
    filter: { isDeleted: false, submittedToFinanceAt: { $ne: null } },
    fields: 'campId clientName campaignName hcwContactId hcwName paidAmount totalPayout financePaymentStatus financeProcessedAt transactionId paymentRemark createdAt updatedAt',
    amountFields: 'paidAmount totalPayout financePaymentStatus',
  },
  {
    sourceType: 'vendor_bill',
    model: FinanceInvoice,
    filter: { isDeleted: false },
    amountFields: 'paidAmount totalAmount status',
  },
  {
    sourceType: 'reimbursement',
    model: AssetRequest,
    filter: { isDeleted: false, requestType: 'REIMBURSEMENT', status: 'COMPLETED' },
    amountFields: 'processAmount status',
  },
];

function loadSourceDocs({ model, filter, fields, amountFields }, amountsOnly) {
  if (amountsOnly) return readFields(model, filter, amountFields);
  return fields ? model.find(filter).select(fields) : model.find(filter);
}

/** Source records whose paid total differs from the ledger. `amountsOnly` is enough to count them, not to add them. */
async function findGaps({ amountsOnly = false } = {}) {
  const entries = amountsOnly
    ? await readFields(FinancePayment, {}, 'sourceType sourceId amount payeeContactId payeeSupplierId pan')
    : await FinancePayment.find({}).select(
      'sourceType sourceId amount sequence kind createdAt paidOn financialYear payeeName payeeContactId payeeSupplierId payeeUserId pan',
    );
  const bySource = new Map();
  for (const entry of entries) {
    const key = `${entry.sourceType}:${entry.sourceId}`;
    const bucket = bySource.get(key) || { total: 0, rows: [] };
    bucket.total = round2(bucket.total + (Number(entry.amount) || 0));
    bucket.rows.push(entry);
    bySource.set(key, bucket);
  }
  const gaps = [];
  for (const source of SOURCES) {
    const { sourceType } = source;
    for (const doc of await loadSourceDocs(source, amountsOnly)) {
      const bucket = bySource.get(`${sourceType}:${doc._id}`) || { total: 0, rows: [] };
      const amount = round2(paidTotalOf(sourceType, doc) - bucket.total);
      if (amount) gaps.push({ sourceType, doc, amount, rows: bucket.rows });
    }
  }
  return { gaps, entries };
}

async function findFillablePans(entries) {
  const missing = entries.filter((row) => !row.pan && (row.payeeContactId || row.payeeSupplierId));
  const [contacts, suppliers] = await Promise.all([
    loadByIds(Contact, missing.map((row) => row.payeeContactId), 'panNumber'),
    loadByIds(LogisticsSupplier, missing.map((row) => row.payeeSupplierId), 'panCard'),
  ]);
  return missing
    .map((row) => ({
      id: row._id,
      pan: normalizePan(contacts.get(str(row.payeeContactId))?.panNumber)
        || normalizePan(suppliers.get(str(row.payeeSupplierId))?.panCard),
    }))
    .filter((row) => row.pan);
}

export async function pendingLedgerWork() {
  const { gaps, entries } = await findGaps({ amountsOnly: true });
  const pans = await findFillablePans(entries);
  return {
    payments: gaps.length,
    amount: round2(gaps.reduce((sum, gap) => sum + gap.amount, 0)),
    pans: pans.length,
  };
}

const PENDING_TTL_MS = 5 * 60 * 1000;
let pendingCache = { at: 0, value: null };

/** Recent answer for pages that only show a reminder: the full check reads every paid record. */
export async function recentPendingLedgerWork(now = Date.now()) {
  if (!pendingCache.value || now - pendingCache.at > PENDING_TTL_MS) {
    pendingCache = { at: now, value: await pendingLedgerWork() };
  }
  return pendingCache.value;
}

/** Bring in payments made before the ledger existed and PANs added since. Safe to repeat. */
export function syncPaymentLedger(actor) {
  return serialized(async () => {
    const { gaps, entries } = await findGaps();
    const payees = await resolvePayees(gaps);
    const rows = gaps.map((gap, i) => buildEntry({
      ...gap,
      payee: payees[i],
      latest: [...gap.rows].sort(newestFirst).find((row) => row.kind === 'payment') || null,
      origin: 'import',
      actor,
      sequence: gap.rows.length + 1,
    }));
    await FinancePayment.insertMany(rows);

    const pans = await findFillablePans(entries);
    for (const { id, pan } of pans) {
      await FinancePayment.updateOne({ _id: id }, { $set: { pan } });
    }
    pendingCache = { at: 0, value: null };
    return {
      payments: rows.length,
      amount: round2(rows.reduce((sum, row) => sum + row.amount, 0)),
      pans: pans.length,
    };
  });
}

/** Payments grouped by PAN; payees without a PAN stay separate and are listed first. */
export function groupPaymentsByPan(rows = [], { showPan = true } = {}) {
  const groups = new Map();
  for (const row of [...rows].sort((a, b) =>
    String(b.paidOn || '').localeCompare(String(a.paidOn || '')) || newestFirst(a, b))) {
    const owner = row.payeeContactId || row.payeeSupplierId || row.payeeUserId || str(row.payeeName).toLowerCase();
    const key = row.pan ? `pan:${row.pan}` : `payee:${owner}`;
    if (!groups.has(key)) {
      groups.set(key, {
        payeeName: row.payeeName || 'Unknown payee',
        otherNames: [],
        pan: showPan ? row.pan : maskPan(row.pan),
        panMissing: !row.pan,
        panInvalid: Boolean(row.pan) && !isValidPan(row.pan),
        total: 0,
        byType: { camp: 0, vendor_bill: 0, reimbursement: 0 },
        lastPaidOn: row.paidOn || '',
        payments: [],
      });
    }
    const group = groups.get(key);
    const name = row.payeeName;
    if (name && name !== group.payeeName && !group.otherNames.includes(name)) group.otherNames.push(name);
    group.total = round2(group.total + row.amount);
    group.byType[row.sourceType] = round2((group.byType[row.sourceType] || 0) + row.amount);
    group.payments.push({
      _id: row._id,
      paidOn: row.paidOn,
      amount: row.amount,
      sourceType: row.sourceType,
      sourceLabel: PAYMENT_SOURCE_LABELS[row.sourceType] || row.sourceType,
      sourceId: row.sourceId,
      sourceRef: row.sourceRef,
      description: row.description,
      payeeName: row.payeeName,
      transactionId: row.transactionId,
      paymentMode: row.paymentMode,
      remark: row.remark,
      kind: row.kind,
      imported: row.origin === 'import',
      recordedByEmail: row.recordedByEmail,
    });
  }
  return [...groups.values()]
    .map((group, i) => ({ key: String(i), ...group }))
    .sort((a, b) => Number(b.panMissing) - Number(a.panMissing) || b.total - a.total);
}

/** @param {string} year '2026-27', or 'all' */
export async function loadLedger(year, options) {
  const financialYear = year || currentFinancialYear();
  const rows = await FinancePayment.find(
    financialYear === 'all' ? { isDeleted: false } : { isDeleted: false, financialYear },
  );
  const yearRows = await FinancePayment.find({ isDeleted: false }).select('financialYear');
  const years = [...new Set([currentFinancialYear(), ...yearRows.map((row) => row.financialYear)].filter(Boolean))]
    .sort()
    .reverse();
  const payees = groupPaymentsByPan(rows, options);
  const sum = (pick) => round2(payees.reduce((total, payee) => total + pick(payee), 0));
  return {
    financialYear,
    years,
    payees,
    totals: {
      payees: payees.length,
      paid: sum((payee) => payee.total),
      camp: sum((payee) => payee.byType.camp),
      vendor_bill: sum((payee) => payee.byType.vendor_bill),
      reimbursement: sum((payee) => payee.byType.reimbursement),
      panMissing: payees.filter((payee) => payee.panMissing).length,
    },
  };
}

/** This year's paid total for the PAN behind each payee (payees sharing a PAN share a total). */
export async function payeeTotals({ contactIds = [], supplierIds = [] } = {}, { showPan = true } = {}) {
  const [contacts, suppliers] = await Promise.all([
    loadByIds(Contact, contactIds),
    loadByIds(LogisticsSupplier, supplierIds),
  ]);
  const financialYear = currentFinancialYear();
  const byPan = new Map();
  for (const [id, payee] of [...contacts, ...suppliers]) {
    const pan = normalizePan(payee.panNumber || payee.panCard);
    const key = pan || id;
    const group = byPan.get(key) || { pan, ids: new Set(), payeeName: str(payee.name) };
    group.ids.add(id);
    byPan.set(key, group);
  }
  const payees = [];
  for (const { pan, ids, payeeName } of byPan.values()) {
    const rows = new Map();
    const unlabelled = await FinancePayment.find({
      isDeleted: false,
      financialYear,
      pan: '',
      $or: [{ payeeContactId: { $in: [...ids] } }, { payeeSupplierId: { $in: [...ids] } }],
    });
    const labelled = pan ? await FinancePayment.find({ isDeleted: false, financialYear, pan }) : [];
    for (const row of [...unlabelled, ...labelled]) rows.set(String(row._id), row);
    payees.push({
      payeeName,
      pan: showPan ? pan : maskPan(pan),
      panMissing: !pan,
      total: round2([...rows.values()].reduce((sum, row) => sum + row.amount, 0)),
    });
  }
  return { financialYear, payees };
}
