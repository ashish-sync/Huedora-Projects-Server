/**
 * Contact Directory shows one row per person. Healthcare workers who work through a Service
 * Provider are stored inside the provider's record (`providerEmployees`); this file lists them
 * as people and changes one of them without touching the others.
 *
 * A worker's row id is `spe:<providerId>:<workerId>`, the same id camps and payouts store.
 */
import { randomUUID } from 'node:crypto';
import { Contact } from './contact.model.js';
import { isServiceProviderContact } from './contact.constants.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { Asset } from '../assets/asset.model.js';
import { compareNames } from '../../utils/compareNames.js';
import { Agreement } from '../agreements/agreement.model.js';
import { embeddedServiceProviderEmployeeId, embeddedServiceProviderId } from './campPayoutPayee.js';
import { DeletionHistory } from '../deletion/deletionHistory.model.js';
import { campHasUnpaidPayout, campIsUpcoming } from './contactDeletionGuard.js';
import { istTodayIso } from '../campOps/istTime.js';
import { AppError } from '../../utils/helpers.js';
import { cleanPhone, isMobileNumber, normalizePhone } from '../../utils/identityNormalize.js';
import { PERSONAL_DETAIL_KEYS, readPersonalDetails } from '../common/personalDetails.js';
import { formatTextValue } from '../../utils/textFormat.js';

const text = (value) => String(value ?? '').trim();
const plain = (row) => (row?.toObject ? row.toObject() : row || {});
const rosterOf = (provider) => (Array.isArray(provider?.providerEmployees) ? provider.providerEmployees : []);
/** Optional details of a person's own; older people may have none. */
const LOCATION_FIELDS = ['pinCode', 'city', 'state'];
const PERSONAL_FIELDS = [...LOCATION_FIELDS, ...PERSONAL_DETAIL_KEYS];
const isProviderStaffLink = (contact) => Boolean(text(contact.serviceProviderContactId));

/** Workers saved long ago may have no id: camps then use `<name>:<mobile>`. */
export function workerIdOf(employee) {
  return text(employee?.id) || `${text(employee?.name)}:${text(employee?.mobile || employee?.contact)}`;
}

/** When this person was added. Excel imports made before `addedAt` was kept have the time in the id. */
export function workerAddedAt(employee) {
  if (text(employee?.addedAt)) return employee.addedAt;
  const stamp = /^emp_([a-z0-9]{8})_/.exec(text(employee?.id));
  const at = stamp ? parseInt(stamp[1], 36) : 0;
  return at > Date.UTC(2026, 0, 1) && at <= Date.now() ? new Date(at).toISOString() : '';
}

export function workerRowId(providerId, employee) {
  return `spe:${providerId}:${workerIdOf(employee)}`;
}

/** One row per person: every contact, then each provider's workers as people of their own. */
export function buildDirectoryRows(contacts = []) {
  const list = contacts.map(plain);
  const providers = new Map(list.filter(isServiceProviderContact).map((p) => [String(p._id), p]));
  const linked = new Map();
  for (const contact of list) {
    const providerId = text(contact.serviceProviderContactId);
    if (!providerId) continue;
    if (!linked.has(providerId)) linked.set(providerId, []);
    linked.get(providerId).push(contact);
  }

  const rows = [];
  for (const contact of list) {
    const provider = isProviderStaffLink(contact) ? providers.get(text(contact.serviceProviderContactId)) : null;
    if (!isServiceProviderContact(contact)) {
      rows.push({ ...contact, rowType: 'contact', serviceProviderName: provider?.name || '' });
      continue;
    }
    const id = String(contact._id);
    const linkedStaff = linked.get(id) || [];
    const linkedPhones = new Set(linkedStaff.map((c) => normalizePhone(c.contact || c.mobile)).filter(Boolean));
    // The same person may also have a contact of their own under this provider: show them once.
    const staff = rosterOf(contact).filter((emp) => {
      if (!text(emp?.name) && !text(emp?.mobile || emp?.contact)) return false;
      const phone = normalizePhone(emp?.mobile || emp?.contact);
      return !phone || !linkedPhones.has(phone);
    });
    rows.push({ ...contact, rowType: 'provider', serviceProviderName: '', staffCount: staff.length + linkedStaff.length });
    for (const emp of staff) {
      const mobile = cleanPhone(emp.mobile || emp.contact);
      rows.push({
        _id: workerRowId(id, emp),
        rowType: 'worker',
        workerId: workerIdOf(emp),
        serviceProviderContactId: id,
        serviceProviderName: contact.name || '',
        name: text(emp.name),
        contact: mobile,
        mobile,
        profession: text(emp.profession),
        contactCategory: 'Healthcare Worker',
        resourceType: '',
        // Until their own city is filled in, the provider's stands in for it.
        city: emp.city || contact.city || contact.district || '',
        state: emp.city ? emp.state || '' : contact.state || '',
        locationFromProvider: !emp.city,
        pinCode: emp.pinCode || '',
        dateOfBirth: emp.dateOfBirth || '',
        whatsappGreetings: Boolean(emp.whatsappGreetings),
        greetingsPaused: emp.greetingsPaused || '',
        educationalQualificationUrl: emp.educationalQualificationUrl || '',
        educationalQie: emp.educationalQie || null,
        tyloCertified: Boolean(emp.tyloCertified),
        createdAt: workerAddedAt(emp),
      });
    }
  }
  return rows;
}

/** Directory row of one provider worker by its `spe:…` id, or null. */
export async function findWorkerRow(rowId) {
  const provider = await Contact.findOne({ _id: embeddedServiceProviderId(rowId), isDeleted: false });
  if (!provider || !isServiceProviderContact(provider)) return null;
  return buildDirectoryRows([provider]).find((row) => row._id === String(rowId)) || null;
}

/** Anyone a form can pick: a contact of their own, or a worker inside a Service Provider's record. */
export async function findPerson(id) {
  const key = text(id?._id || id);
  if (!key) return null;
  return key.startsWith('spe:') ? findWorkerRow(key) : Contact.findOne({ _id: key, isDeleted: false });
}

const PICKER_FIELDS = [
  '_id', 'rowType', 'name', 'contact', 'mobile', 'email', 'employeeId', 'contactCategory', 'resourceType', 'organization',
  'supplyCategory', 'profession', 'address', 'pinCode', 'city', 'state', 'serviceProviderContactId', 'serviceProviderName',
];

/** Everyone in Contact Directory for the "choose a person" lists: only what those forms fill in. */
export function buildPickerPeople(contacts = []) {
  const addresses = new Map(contacts.map(plain).map((c) => [String(c._id), c]));
  return sortDirectoryRows(buildDirectoryRows(contacts)).map((row) => {
    const person = Object.fromEntries(PICKER_FIELDS.filter((key) => text(row[key])).map((key) => [key, row[key]]));
    if (row.rowType === 'worker' && row.locationFromProvider) {
      // The city is the provider's, so the rest of the address is too: never half of each.
      const provider = addresses.get(row.serviceProviderContactId) || {};
      person.address = text(provider.address);
      person.pinCode = text(provider.pinCode);
    }
    return person;
  });
}

const SEARCH_FIELDS = [
  'name', 'email', 'resourceType', 'contactCategory', 'organization', 'supplyCategory', 'profession',
  'panNumber', 'bankName', 'ifscCode', 'city', 'state', 'pinCode', 'address', 'serviceProviderName',
];

export function filterDirectoryRows(rows, { textPattern = null, phonePattern = null, category = '', providers = false, providerId = '' } = {}) {
  return rows.filter((row) => {
    if (providerId && String(row.serviceProviderContactId || '') !== String(providerId)) return false;
    if (providers && row.rowType !== 'provider') return false;
    // The Healthcare Workers list holds the people who run camps, not the agencies.
    if (category && (row.contactCategory !== category || row.rowType === 'provider')) return false;
    if (!textPattern) return true;
    return SEARCH_FIELDS.some((key) => textPattern.test(text(row[key])))
      || phonePattern.test(text(row.contact))
      || phonePattern.test(text(row.mobile));
  });
}

/** People A to Z, then the Service Providers A to Z, so companies never sit between names. */
export function sortDirectoryRows(rows) {
  return [...rows].sort((a, b) =>
    Number(a.rowType === 'provider') - Number(b.rowType === 'provider')
    || compareNames(text(a.name), text(b.name))
    || String(a._id).localeCompare(String(b._id)));
}

const locks = new Map();
/** Changes to one provider's workers run one after another, so none overwrites another. */
export async function withProviderLock(providerId, work) {
  const key = String(providerId);
  const run = (locks.get(key) || Promise.resolve()).catch(() => {}).then(work);
  locks.set(key, run);
  try {
    return await run;
  } finally {
    if (locks.get(key) === run) locks.delete(key);
  }
}

async function loadProvider(providerId) {
  const provider = await Contact.findOne({ _id: providerId, isDeleted: false });
  if (!provider || !isServiceProviderContact(provider)) {
    throw new AppError('Service provider not found', 404, 'NOT_FOUND');
  }
  return provider;
}

export function workerIndex(provider, workerId) {
  return rosterOf(provider).findIndex((emp) => workerIdOf(emp) === text(workerId));
}

function requireWorkerIndex(provider, workerId) {
  const index = workerIndex(provider, workerId);
  if (index < 0) throw new AppError('This person is no longer listed under the provider', 404, 'NOT_FOUND');
  return index;
}

function readWorkerInput(body = {}) {
  const worker = {
    name: formatTextValue(text(body.name), 'name'),
    mobile: cleanPhone(body.mobile),
    profession: text(body.profession),
    ...readPersonalDetails(body),
  };
  // Left out means unchanged; sent empty means cleared.
  for (const key of LOCATION_FIELDS) {
    if (body[key] !== undefined) worker[key] = text(body[key]);
  }
  if (!worker.name) throw new AppError('Full Name is required', 400, 'VALIDATION_ERROR');
  if (!isMobileNumber(worker.mobile)) {
    throw new AppError('Contact Number must be 10 digits starting with 6, 7, 8 or 9', 400, 'VALIDATION_ERROR');
  }
  if (worker.pinCode && !/^[1-9]\d{5}$/.test(worker.pinCode)) {
    throw new AppError('PIN Code must be 6 digits', 400, 'VALIDATION_ERROR');
  }
  return worker;
}

function assertMobileFree(provider, mobile, exceptIndex = -1) {
  const clash = rosterOf(provider).find((emp, i) =>
    i !== exceptIndex && normalizePhone(emp?.mobile || emp?.contact) === normalizePhone(mobile));
  if (clash) {
    throw new AppError(`${clash.name || 'Someone'} already has this number under ${provider.name}`, 409, 'DUPLICATE_WORKER');
  }
}

export function addWorker(providerId, body, actorId) {
  return withProviderLock(providerId, async () => {
    const provider = await loadProvider(providerId);
    const input = readWorkerInput(body);
    assertMobileFree(provider, input.mobile);
    // Someone removed earlier gets their old id and certificate back, so past camps stay linked.
    const removed = Array.isArray(provider.removedProviderEmployees) ? provider.removedProviderEmployees : [];
    const earlier = removed.find((emp) =>
      normalizePhone(emp.mobile) === normalizePhone(input.mobile)
      && text(emp.name).toLowerCase() === input.name.toLowerCase());
    const { removedAt: _at, removedBy: _by, ...previous } = earlier || {};
    const worker = {
      id: randomUUID(),
      campAmount: 0,
      educationalQualificationUrl: '',
      addedAt: new Date().toISOString(),
      ...previous,
      ...input,
    };
    provider.providerEmployees = [...rosterOf(provider), worker];
    provider.removedProviderEmployees = removed.filter((emp) => emp !== earlier);
    provider.updatedBy = actorId;
    await provider.save({ clearKeys: ['removedProviderEmployees'] });
    return { provider, worker, restored: Boolean(earlier) };
  });
}

export function updateWorker(providerId, workerId, body, actorId) {
  return withProviderLock(providerId, async () => {
    const provider = await loadProvider(providerId);
    const index = requireWorkerIndex(provider, workerId);
    const before = { ...rosterOf(provider)[index] };
    const expected = body.expected;
    if (expected && ['name', 'mobile', 'profession', ...PERSONAL_FIELDS].some((key) => {
      if (expected[key] === undefined) return false;
      if (key === 'whatsappGreetings') return Boolean(expected[key]) !== Boolean(before[key]);
      const saved = key === 'mobile' ? cleanPhone(before.mobile || before.contact) : text(before[key]);
      return text(expected[key]) !== saved;
    })) {
      throw new AppError(
        'Someone else changed this person after you opened them. Close and open them again to see the latest details.',
        409,
        'STALE_UPDATE',
      );
    }
    const input = readWorkerInput(body);
    if (normalizePhone(input.mobile) !== normalizePhone(before.mobile || before.contact)) {
      assertMobileFree(provider, input.mobile, index);
    }
    // Keep the id camps already store, also for old workers saved without one.
    const worker = { ...before, ...input, id: workerIdOf(before) };
    provider.providerEmployees = rosterOf(provider).map((emp, i) => (i === index ? worker : emp));
    provider.updatedBy = actorId;
    await provider.save();
    return { provider, worker, before };
  });
}

/** Double tick for one worker, once their TYLO Training Certificate is completed. */
export function certifyWorker(rowId, { certifiedAt, agreementId }) {
  const providerId = embeddedServiceProviderId(rowId);
  return withProviderLock(providerId, async () => {
    const provider = await Contact.findOne({ _id: providerId, isDeleted: false });
    const index = provider ? workerIndex(provider, embeddedServiceProviderEmployeeId(rowId)) : -1;
    if (index < 0) return null;
    const worker = {
      ...rosterOf(provider)[index],
      tyloCertified: true,
      tyloCertifiedAt: certifiedAt,
      tyloCertificateAgreementId: agreementId,
    };
    provider.providerEmployees = rosterOf(provider).map((emp, i) => (i === index ? worker : emp));
    await provider.save();
    return worker;
  });
}

/** A whole list sent at once can't change anyone's TYLO certification, personal details or added date. */
export function keepWorkerRecord(employees, savedEmployees) {
  const saved = new Map((savedEmployees || []).map((emp) => [workerIdOf(emp), emp]));
  return employees.map((emp) => {
    const before = saved.get(workerIdOf(emp));
    if (!before) return emp; // new: normalizeProviderEmployees has dated it
    const kept = { ...emp };
    delete kept.addedAt;
    for (const key of ['addedAt', 'tyloCertified', 'tyloCertifiedAt', 'tyloCertificateAgreementId', 'greetingsPaused', ...PERSONAL_FIELDS]) {
      if (before[key]) kept[key] = before[key];
    }
    return kept;
  });
}

function impact(code, label, rows, toLabel) {
  if (!rows.length) return null;
  return { code, label, count: rows.length, items: rows.slice(0, 10).map((r) => ({ id: String(r._id), label: toLabel(r) })) };
}

async function workerBlockers(providerId, employee, now = new Date()) {
  const rowId = workerRowId(providerId, employee);
  const today = istTodayIso(now);
  const [camps, assets, agreements] = await Promise.all([
    CampOpsCamp.find({ isDeleted: false, hcwContactId: rowId }),
    Asset.find({ isDeleted: false, contactId: rowId }),
    Agreement.find({ isDeleted: false, contactId: rowId }),
  ]);
  const rows = camps.map(plain);
  const campLabel = (c) => [c.campId || String(c._id), c.campDate, c.clientName].filter(Boolean).join(' · ');
  return [
    impact('UPCOMING_CAMPS', 'Upcoming camps still assigned', rows.filter((c) => campIsUpcoming(c, today)), campLabel),
    impact('UNPAID_PAYOUTS', 'Camp payouts not yet paid', rows.filter(campHasUnpaidPayout), campLabel),
    impact(
      'DEVICES_IN_CUSTODY',
      'Devices still in their custody',
      assets.map(plain).filter((a) => !['Retired', 'Disposed', 'Scrapped', 'Lost'].includes(text(a.status))),
      (a) => a.assetTag || a.serialNumber || a.name || String(a._id),
    ),
    impact(
      'OPEN_AGREEMENTS',
      'Documents not yet completed',
      agreements.map(plain).filter((a) => ['DRAFT', 'SENT', 'PENDING', 'PARTIALLY_SIGNED'].includes(text(a.status).toUpperCase())),
      (a) => [a.agreementNumber, a.title].filter(Boolean).join(' · ') || String(a._id),
    ),
  ].filter(Boolean);
}

export async function workerDeletionCheck(providerId, workerId) {
  const provider = await loadProvider(providerId);
  const employee = rosterOf(provider)[requireWorkerIndex(provider, workerId)];
  const blockers = await workerBlockers(providerId, employee);
  return { blockers, warnings: [], canDelete: !blockers.length, needsConfirmation: false };
}

export function removeWorker(providerId, workerId, { actor, reason, requestId }) {
  return withProviderLock(providerId, async () => {
    const provider = await loadProvider(providerId);
    const index = requireWorkerIndex(provider, workerId);
    const employee = { ...rosterOf(provider)[index] };
    const blockers = await workerBlockers(providerId, employee);
    if (blockers.length) {
      throw new AppError(
        `This person can't be removed yet: ${blockers.map((g) => `${g.label} (${g.count})`).join('; ')}. Settle these first.`,
        409,
        'CONTACT_DELETE_BLOCKED',
        { blockers, warnings: [] },
      );
    }
    const at = new Date().toISOString();
    await DeletionHistory.create({
      at,
      userId: String(actor._id),
      userEmail: actor.email || null,
      module: 'contacts',
      entityType: 'ContactWorker',
      entityId: workerRowId(providerId, employee),
      action: 'CONTACT.WORKER_REMOVE',
      deletionReason: reason,
      deletionKind: 'soft',
      requestId: requestId || null,
      source: 'UI',
      beforeSnapshot: { ...employee, serviceProviderContactId: String(providerId), serviceProviderName: provider.name || '' },
    });
    provider.providerEmployees = rosterOf(provider).filter((_, i) => i !== index);
    // Kept with the provider, so the certificate file and the id camps use are never lost.
    provider.removedProviderEmployees = [
      ...(Array.isArray(provider.removedProviderEmployees) ? provider.removedProviderEmployees : []),
      { ...employee, id: workerIdOf(employee), removedAt: at, removedBy: String(actor._id) },
    ];
    provider.updatedBy = actor._id;
    await provider.save({ clearKeys: ['providerEmployees'] });
    return { provider, employee };
  });
}
