/**
 * Two or three demo rows in every module except Camp One, for trying the row
 * actions (view, edit, approve, refuse, download, delete) on a local copy.
 *
 *   node scripts/seed-action-button-demo.js            # add (replaces earlier demo rows)
 *   node scripts/seed-action-button-demo.js --remove   # remove all demo rows and files
 *
 * Every row has demoTag "action-button-demo" and a name starting with "Demo".
 * Rows are written directly, so nothing is emailed, sent on WhatsApp or added to
 * stock. Runs only on the local file store: never on QA or production.
 */
import fs from 'fs';
import path from 'path';
import { connectDb, disconnectDb, getDbInfo } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { uploadDir } from '../src/config/paths.js';
import { loadCollection, saveCollection } from '../src/store/persistence.js';
import { Agreement, AgreementActivity } from '../src/modules/agreements/agreement.model.js';
import { AssetRequest } from '../src/modules/assetRequests/assetRequest.model.js';
import { Asset } from '../src/modules/assets/asset.model.js';
import { AssetEvent } from '../src/modules/assets/assetEvent.model.js';
import { BuzzPost } from '../src/modules/buzz/buzz.model.js';
import { CalendarEvent } from '../src/modules/calendar/calendar.model.js';
import { CampOpsClient, CampOpsClientMaster } from '../src/modules/campOps/campOps.model.js';
import { ClientHq } from '../src/modules/clientOne/clientHq.model.js';
import { ClientMisSchedule } from '../src/modules/clientMis/clientMis.model.js';
import { Contact } from '../src/modules/contacts/contact.model.js';
import { HqMaster } from '../src/modules/deviceSchedule/hq.model.js';
import { DeviceMaster } from '../src/modules/devices/device.model.js';
import { EmailDelivery } from '../src/modules/emailCenter/emailCenter.model.js';
import { FinanceCommercialDocument, FinanceInvoice } from '../src/modules/finance/finance.model.js';
import { FormMaster, normalizeFormPayload } from '../src/modules/forms/form.model.js';
import { GeoCity } from '../src/modules/geo/geo.model.js';
import {
  LogisticsInOutEntry,
  LogisticsProduct,
  LogisticsSupplier,
  LogisticsUsageEntry,
  LogisticsWarehouse,
} from '../src/modules/logistics/logistics.model.js';
import { PicklistSuggestion } from '../src/modules/picklists/picklist.model.js';
import { RerouteRule, normalizeReroutePayload } from '../src/modules/rerouter/rerouter.model.js';
import { SignatureMaster } from '../src/modules/signatures/signature.model.js';
import { DocumentTemplate } from '../src/modules/templates/template.model.js';
import { User } from '../src/modules/users/user.model.js';
import { VerificationRecord } from '../src/modules/verifications/verification.model.js';
import { conversationIdFor } from '../src/modules/whatsapp/conversations.service.js';
import { WA_COLLECTIONS } from '../src/modules/whatsapp/whatsapp.constants.js';

const DEMO_TAG = 'action-button-demo';
const FILE_PREFIX = '20260101-de500001__demo-action-button-'; // the stored-name shape the app accepts
const MAIL = 'demo.invalid'; // reserved: can never receive email
const requestFiles = uploadDir('asset-requests');
const billFiles = uploadDir('finance-vendor-bills');

const MODELS = [
  Agreement, AgreementActivity, AssetRequest, Asset, AssetEvent, BuzzPost, CalendarEvent, CampOpsClientMaster,
  ClientHq, ClientMisSchedule, Contact, HqMaster, DeviceMaster, EmailDelivery, FinanceCommercialDocument,
  FinanceInvoice, FormMaster, LogisticsInOutEntry, LogisticsProduct, LogisticsSupplier, LogisticsUsageEntry,
  LogisticsWarehouse, PicklistSuggestion, RerouteRule, SignatureMaster, DocumentTemplate,
];
const WA_NAMES = [WA_COLLECTIONS.CONTACTS, WA_COLLECTIONS.CONVERSATIONS, WA_COLLECTIONS.MESSAGES];

const daysAgo = (n, hour = 5) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(hour, 15, 0, 0);
  return d.toISOString();
};
const day = (n) => daysAgo(n).slice(0, 10);

/** One-page PDF, so View and Download have something to open. */
function demoPdf(text) {
  const stream = `BT /F1 18 Tf 60 760 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`;
  return `${out}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

function writePdf(dir, name, text) {
  fs.mkdirSync(dir, { recursive: true });
  const filename = `${FILE_PREFIX}${name}.pdf`;
  fs.writeFileSync(path.join(dir, filename), demoPdf(text));
  return filename;
}

const requestFile = (name, text) => ({
  filename: writePdf(requestFiles, name, text),
  originalName: `${text}.pdf`,
  mimeType: 'application/pdf',
  uploadedAt: new Date().toISOString(),
});

async function removeDemoRows() {
  let removed = 0;
  for (const asset of await Asset.find({ demoTag: DEMO_TAG })) {
    // Verification One makes these itself when its screen opens
    for (const row of await VerificationRecord.find({ assetId: asset._id })) {
      await VerificationRecord.deleteOne({ _id: row._id });
    }
  }
  for (const model of MODELS) {
    for (const row of await model.find({ demoTag: DEMO_TAG })) {
      await model.deleteOne({ _id: row._id });
      removed += 1;
    }
  }
  for (const name of WA_NAMES) {
    const rows = await loadCollection(name);
    const keep = rows.filter((row) => row.demoTag !== DEMO_TAG);
    if (keep.length !== rows.length) await saveCollection(name, keep);
    removed += rows.length - keep.length;
  }
  for (const dir of [requestFiles, billFiles]) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (file.startsWith(FILE_PREFIX)) fs.unlinkSync(path.join(dir, file));
    }
  }
  return removed;
}

async function main() {
  await connectDb();
  if (env.isProd || getDbInfo().mode !== 'file') {
    throw new Error('Demo rows are only for the local file store.');
  }
  const removed = await removeDemoRows();
  if (process.argv.includes('--remove')) {
    console.log(`[action-button-demo] Removed ${removed} demo rows.`);
    return disconnectDb();
  }

  const admin = await User.findOne({ systemRole: 'Super Admin', isDeleted: false, isActive: true });
  const colleague = (await User.findOne({ email: 'manager@tylo.local', isDeleted: false })) || admin;
  const warehouse = await LogisticsWarehouse.findOne({ isDeleted: false });
  const client = await CampOpsClient.findOne({ isDeleted: false, name: 'CareWell Clinics' })
    || await CampOpsClient.findOne({ isDeleted: false });
  const cities = await GeoCity.find({ name: { $in: ['Pune', 'Nashik', 'Nagpur'] } });
  const by = { createdBy: admin._id, updatedBy: admin._id };
  const byId = { createdById: admin._id, createdByEmail: admin.email };
  const counts = {};
  const add = async (label, model, rows) => {
    const made = [];
    for (const row of rows) made.push(await model.create({ ...row, demoTag: DEMO_TAG }));
    counts[label] = (counts[label] || 0) + made.length;
    return made;
  };

  // ── Master One ──
  const products = await add('Master One: products', LogisticsProduct, [
    ['DEMO-BTN-P1', 'Demo BP Monitor', 'Medical Device', 'Serial', 1850],
    ['DEMO-BTN-P2', 'Demo Glucose Strips (50s)', 'Consumable', 'Batch', 420],
    ['DEMO-BTN-P3', 'Demo Carry Case', 'Accessory', 'None', 300],
  ].map(([code, name, productType, trackingKind, cost]) => ({
    code, sku: code, name, productType, trackingKind, standardCost: cost, lastPurchaseCost: cost,
    productClassification: productType === 'Consumable' ? 'Consumable' : 'Medical', isActive: true,
  })));
  await add('Master One: suppliers', LogisticsSupplier, [
    { code: 'DEMO-BTN-S1', name: 'Demo Medi Supplies', partyType: 'Supplier', city: 'Pune', state: 'Maharashtra' },
    { code: 'DEMO-BTN-V1', name: 'Demo Print Vendor', partyType: 'Vendor', city: 'Nashik', state: 'Maharashtra' },
  ]);
  await add('Master One: warehouses', LogisticsWarehouse, [
    { code: 'DEMO-BTN-W1', name: 'Demo Pune Store', city: 'Pune', state: 'Maharashtra' },
    { code: 'DEMO-BTN-W2', name: 'Demo Nagpur Store', city: 'Nagpur', state: 'Maharashtra' },
  ]);
  const places = cities.slice(0, 3);
  await add('Master One: device bases', HqMaster, places.slice(0, 2).map((city, i) => ({
    code: `DEMO-BASE-${i + 1}`, name: `Demo ${city.name} Base`, cityIds: [city._id], cityNames: [city.name], ...by,
  })));
  await add('Master One: form formats', FormMaster, ['Demo Visit Checklist', 'Demo Feedback Form'].map((name) => ({
    ...normalizeFormPayload({
      name, category: 'INTERNAL', description: 'Demo form for trying the row actions',
      fields: [{ label: 'Name', type: 'text', required: true }, { label: 'Remarks', type: 'textarea', width: 'full' }],
    }),
    ...by,
  })));
  await add('Master One: redirects', RerouteRule, ['one', 'two'].map((n, i) => {
    const { ok: _ok, destinationIsAbsolute: _abs, ...rule } = normalizeReroutePayload({
      sourceUrl: `/demo-old-link-${n}`, destinationUrl: '/support', reason: 'Demo redirect', isEnabled: i === 0,
    });
    return { ...rule, ...by };
  }));
  await add('Master One: dropdown values to approve', PicklistSuggestion, [['hiring.hcwType', 'Demo Optometrist'], ['contact.supplyCategory', 'Demo Stationery']].map(([picklistKey, value]) => ({
    picklistKey, value, normalizedValue: value.toLowerCase(), status: 'PENDING', source: 'demo', requestedBy: colleague._id, ...by,
  })));
  if (client) {
    await add('Master One: client programmes (also in Client One)', CampOpsClientMaster, ['Demo Wellness Programme', 'Demo Heart Check Programme'].map((name) => ({
      clientId: client._id, clientName: client.name, programName: name, displayName: `${client.name} - ${name}`,
      drugTherapyName: name, campName: 'BMD', createdById: admin._id,
    })));
    await add('Client One: territories', ClientHq, places.slice(0, 2).map((city, i) => ({
      clientId: client._id, code: `DEMO-T${i + 1}`, name: `Demo ${city.name} Territory`, cityIds: [city._id], cityNames: [city.name], ...by,
    })));
    await add('Email Centre: client MIS (paused)', ClientMisSchedule, ['09:00', '18:00'].map((sendTime, i) => ({
      clientId: client._id, clientName: client.name, frequency: i ? 'weekly' : 'weekdays', weekdays: i ? [1] : [1, 2, 3, 4, 5, 6],
      sendTime, useSpocEmails: false, extraTo: [`mis@${MAIL}`], subject: `Demo MIS ${i + 1}`, message: 'Demo MIS for trying the row actions.', ...by,
    })));
  }

  // ── Document One ──
  const contacts = await add('Document One: contacts', Contact, [
    ['Demo Anita Kulkarni', 'Phlebotomist', 'Pune'], ['Demo Rahul Patil', 'Technician', 'Nashik'], ['Demo Meera Joshi', 'Dietician', 'Nagpur'],
  ].map(([name, profession, city], i) => ({
    name, profession, city, state: 'Maharashtra', contactCategory: 'Healthcare Worker', resourceType: 'Freelancer',
    email: `contact${i + 1}@${MAIL}`, campAmount: 1000, notes: 'Demo contact',
  })));
  const signer = (name, email, role, order, signedAt) => ({
    id: `${DEMO_TAG}-${role}-${order}`, name, email, mobile: '', role, partySide: role, order,
    status: signedAt ? 'SIGNED' : 'PENDING', signedAt: signedAt || null, acknowledgedAt: null,
    signatureType: signedAt ? 'TYPED' : null, signatureData: signedAt ? name : null, ip: null,
  });
  const agreements = await add('Document One: documents', Agreement, [['DRAFT', 1], ['SENT', 2], ['COMPLETED', 6]].map(([status, ago], i) => {
    const done = status === 'COMPLETED' ? daysAgo(ago - 1) : null;
    return {
      status, title: `Demo Document ${i + 1}`, type: 'LEASE', agreementNumber: `DEMO-DOC-${i + 1}`,
      partyName: contacts[i].name, partyEmail: contacts[i].email, partyCity: contacts[i].city, partyState: 'Maharashtra', contactId: contacts[i]._id,
      bodyHtml: 'DEMO DOCUMENT\n\nThis is demo text for trying the row actions.', termsSummary: 'Demo', startDate: day(ago),
      deliveryChannels: { email: false, sms: false }, sentAt: status === 'DRAFT' ? null : daysAgo(ago), completedAt: done,
      signers: [signer(admin.fullName, admin.email, 'SENDER', 1, done), signer(contacts[i].name, contacts[i].email, 'RECEIVER', 2, done)],
      createdAt: daysAgo(ago), ...by,
    };
  }));
  await add('Document One: history', AgreementActivity, agreements.map((row) => ({
    agreementId: row._id, at: row.createdAt, actorId: admin._id, actorName: admin.fullName, actorEmail: admin.email, action: 'CREATED', message: 'Demo document created',
  })));
  await add('Document One: signatures', SignatureMaster, [['Demo HR Signatory', 'HR'], ['Demo Operations Signatory', 'Operations']].map(([name, roleLabel]) => ({
    name, roleLabel, signatureType: 'TYPED', signatureData: name, email: `sign@${MAIL}`, notes: 'Demo signature', ...by,
  })));
  await add('Document One: templates', DocumentTemplate, ['Demo Letter', 'Demo Handover Note'].map((name) => ({
    name, documentType: 'LETTER', category: 'LETTER', signingType: 'NON_SIGNING', description: 'Demo template', bodyHtml: 'DEMO LETTER\n\nThis is demo text.', ...by,
  })));

  // ── Asset One (Verification One lists the same devices) ──
  const assets = [];
  for (let i = 0; i < 3; i += 1) {
    const serialNumber = `DEMO-BTN-SN-${i + 1}`;
    const status = ['Available', 'In Use', 'Under Repair'][i];
    const shared = { agreementStatus: 'Agreement Signed', custody: i ? 'Healthcare Worker' : 'Tylo Office', assetType: 'Tylo Owned', custodianName: contacts[i].name, serialNumber };
    const [device] = await add('Asset One: device details', DeviceMaster, [{
      ...shared, name: `Demo BP Monitor ${i + 1}`, productId: products[0]._id, cost: 1850, purchaseMonth: '12/2026', quantity: 1,
      custodianCity: contacts[i].city, custodianState: 'Maharashtra', description: 'Demo device',
    }]);
    const [asset] = await add('Asset One: assets', Asset, [{
      ...shared, ...by, deviceMasterId: device._id, deviceNameSnapshot: device.name, status, deviceValue: 1850, purchaseDate: day(10),
      addedMonth: '12/2026', remarks: 'Demo asset', contactId: contacts[i]._id, location: { city: contacts[i].city, state: 'Maharashtra' },
      assetTag: `DEMO-AST-${i + 1}`, qrCode: `DEMO-QR-${i + 1}`,
    }]);
    await add('Asset One: history', AssetEvent, [{
      assetId: asset._id, at: daysAgo(10), eventType: 'ASSET_CREATED', reason: 'Demo asset registered', actorId: admin._id, actorName: admin.fullName, actorEmail: admin.email,
    }]);
    assets.push(asset);
  }

  // ── Request One: a row for each set of buttons ──
  const ownAsset = (a, i) => ({ assetId: a._id, assetTag: a.assetTag, serialNumber: a.serialNumber, assetName: a.deviceNameSnapshot, custodianName: contacts[i].name, custodianCity: contacts[i].city, custodianState: 'Maharashtra', contactId: contacts[i]._id });
  await add('Request One', AssetRequest, [
    { requestType: 'REPAIR', status: 'REQUESTED', ...ownAsset(assets[0], 0), reason: 'Demo: display not working' },
    { requestType: 'REPAIR', status: 'APPROVED', ...ownAsset(assets[1], 1), reason: 'Demo: cuff is leaking', approvedById: admin._id, approvedAt: daysAgo(1) },
    { requestType: 'HIRING', status: 'REQUESTED', hiringType: 'Freelancer', hcwType: 'Phlebotomist', campType: 'No Device', hiringMethod: 'Diagnostics', hiringCity: 'Pune', hiringState: 'Maharashtra', reason: 'Demo: one phlebotomist needed', jdAttachment: requestFile('jd', 'Demo JD') },
    { requestType: 'HIRING', status: 'REQUESTED', hiringType: 'Full Timer', hcwType: 'Technician', campType: 'Light Device (1-5 KG)', hiringMethod: 'BMD', hiringCity: 'Nagpur', hiringState: 'Maharashtra', reason: 'Demo: technician needed (no JD yet)' },
    { requestType: 'REIMBURSEMENT', status: 'REQUESTED', expenseCategory: 'Travel', expenseSubCategory: 'Local Travel', expenseDate: day(3), amount: 450, payeeName: 'Self', reason: 'Demo: cab fare', billAttachment: requestFile('cab-bill', 'Demo Cab Bill') },
    { requestType: 'REIMBURSEMENT', status: 'APPROVED', expenseCategory: 'Travel', expenseSubCategory: 'Train', expenseDate: day(6), amount: 1200, payeeName: 'Self', reason: 'Demo: train ticket', billAttachment: requestFile('train-bill', 'Demo Train Bill'), approvedById: admin._id, approvedAt: daysAgo(2) },
    { requestType: 'OTHER', status: 'REQUESTED', otherCategory: 'IT Support', otherSubcategory: 'Hardware Support', reason: 'Demo: laptop charger', requestAttachment: requestFile('it-request', 'Demo IT Request') },
    { requestType: 'TRAINING', status: 'APPROVED', traineeContactId: contacts[1]._id, traineeName: contacts[1].name, trainingName: products[0].name, trainingProductId: products[0]._id, reason: 'Demo: device training', approvedById: admin._id, approvedAt: daysAgo(1) },
  ].map((row, i) => ({ requestNumber: `DEMO-REQ-${i + 1}`, requestorId: admin._id, createdAt: daysAgo(i % 4), ...row })));

  // ── Movement One ──
  const goods = (entryType, i, extra) => ({
    entryType, uniqueKey: `DEMO-TXN-${entryType === 'Inward' ? 'R' : 'I'}${i + 1}`, productId: products[1]._id, productName: products[1].name,
    productType: 'Consumable', inventoryType: 'Consumable', qty: 10 * (i + 1), perUnitCost: 420, invoiceAmount: 4200 * (i + 1),
    warehouseId: warehouse?._id || null, city: contacts[i].city, state: 'Maharashtra', recipientName: contacts[i].name, name: contacts[i].name,
    transactionDate: day(i + 1), transactionDateTime: daysAgo(i + 1), remark: 'Demo entry, not counted in stock', createdBy: admin.email, createdById: admin._id, ...extra,
  });
  await add('Movement One: goods receipt', LogisticsInOutEntry, [0, 1, 2].map((i) => goods('Inward', i, { vendor: 'Demo Medi Supplies', invoiceNumber: `DEMO-GR-${i + 1}` })));
  await add('Movement One: goods issue', LogisticsInOutEntry, [['In Transit', ''], ['Delivered', 'Delivered'], ['RTO', 'RTO']].map(([dispatchStatus, deliveryOutcome], i) => goods('Outward', i, {
    dispatchStatus, deliveryOutcome, closedAt: deliveryOutcome ? daysAgo(0) : '', deliveredAt: deliveryOutcome === 'Delivered' ? daysAgo(0) : '',
    logisticsKind: 'Fresh Dispatch', deliveryMode: 'Courier', awbNumber: `DEMOAWB${i + 1}`, courier: 'DTDC', podBookedAt: daysAgo(i + 1),
  })));
  await add('Movement One: usage', LogisticsUsageEntry, [0, 1].map((i) => ({
    hcwId: `DEMO-HCW-${i + 1}`, hcwName: contacts[i].name, clientId: client?._id || null, clientName: client?.name || '', productName: products[1].name,
    inventoryType: 'Consumable', doctorName: 'Demo Doctor', machineCity: contacts[i].city, campDate: day(i + 1), screenCount: 20, usedQty: 20, wastage: 1, remark: 'Demo usage',
  })));

  // ── Finance One ──
  const line = (amount) => [{ description: 'Demo service', hsn: '999312', quantity: 1, rate: amount, amount }];
  await add('Finance One: documents', FinanceCommercialDocument, [
    ['proforma', 'Draft', '', 5000], ['client_invoice', 'Submitted', '', 12000], ['quotation', 'Draft', '', 8000], ['bill_of_supply', 'Issued', 'DEMO-BOS-1', 15000],
  ].map(([documentType, status, documentNumber, amount], i) => ({
    docKey: `DEMO-FD-${i + 1}`, documentType, status, documentNumber, recipientName: 'Demo Client Pvt Ltd', projectName: 'Demo Project', placeOfSupply: 'Maharashtra',
    documentDate: day(i + 1), dueDate: day(-28 + i), paymentTermsDays: 30, lineItems: line(amount), subtotal: amount, grandTotal: amount, amountInWords: '',
    ...byId, ...(status === 'Issued' ? { issuedAt: daysAgo(i), approvedAt: daysAgo(i) } : {}),
  })));
  await add('Finance One: vendor bills (approved ones are in the Payout Queue)', FinanceInvoice, ['draft', 'submitted', 'approved'].map((status, i) => {
    const billNumber = `DEMO-VB-${i + 1}`;
    const storedName = writePdf(billFiles, `bill-${i + 1}`, `Demo Vendor Bill ${i + 1}`);
    const file = { url: `/uploads/finance-vendor-bills/${storedName}`, fileName: `${billNumber}.pdf`, mimeType: 'application/pdf', storedName };
    const at = status === 'draft' ? null : daysAgo(1);
    return {
      invoiceKey: billNumber, invoiceNumber: billNumber, billNumber, vendorName: 'Demo Print Vendor', amount: 2000 * (i + 1), totalAmount: 2000 * (i + 1),
      invoiceDate: day(i + 2), billDate: day(i + 2), dueDate: day(-20), status, expenseCategory: 'Office', remarks: 'Demo bill', attachments: [file],
      attachmentUrl: file.url, attachmentFileName: file.fileName, attachmentMimeType: file.mimeType, attachmentStoredName: storedName,
      submittedAt: at, submittedById: at ? colleague._id : null, submittedByEmail: at ? colleague.email : '', createdById: colleague._id, createdByEmail: colleague.email,
      ...(status === 'approved' ? { verifiedAt: at, verifiedById: colleague._id, verifiedByEmail: colleague.email, approvedAt: at, approvedById: colleague._id, approvedByEmail: colleague.email } : {}),
    };
  }));

  // ── Email Centre, WhatsApp Centre, Buzz and Calendar ──
  await add('Email Centre: emails', EmailDelivery, ['sent', 'failed'].map((status, i) => ({
    status, to: [`person${i + 1}@${MAIL}`], subject: `Demo email ${i + 1}`, html: '<p>Demo email</p>', text: 'Demo email', dedupeKey: `${DEMO_TAG}-${i}`,
    attempts: i ? 3 : 1, sentAt: i ? null : daysAgo(0), lastError: i ? 'Demo: address not found' : '', nextAttemptAt: i ? '2099-01-01T00:00:00.000Z' : null,
  })));
  const wa = { contacts: [], conversations: [], messages: [] };
  ['Demo Anita', 'Demo Rahul'].forEach((displayName, i) => {
    const waContactId = `wct_${DEMO_TAG}_${i + 1}`;
    const conversationId = conversationIdFor('', waContactId);
    const at = daysAgo(i);
    const stamp = { demoTag: DEMO_TAG, createdAt: at, updatedAt: at };
    const text = `Demo message ${i + 1}: what time should I reach?`;
    wa.contacts.push({ _id: waContactId, phoneE164: `+9100000000${i + 1}0`, phoneHash: waContactId, displayName, profileName: '', contactId: null, firstSource: 'inbound', optedOut: false, optedOutAt: null, optOutSource: '', consents: {}, lastInboundAt: at, erasedAt: null, ...stamp });
    wa.conversations.push({ _id: conversationId, phoneNumberId: '', waContactId, lastMessageAt: at, lastMessagePreview: text, lastDirection: 'inbound', lastInboundAt: at, lastInboundWamid: null, serviceWindowExpiresAt: null, unreadCount: 1, status: 'open', assigneeId: null, ...stamp });
    wa.messages.push({ _id: `wmsg_${DEMO_TAG}_${i + 1}`, conversationId, waContactId, direction: 'inbound', type: 'text', status: 'received', renderedBody: text, text: { body: text }, at, ...stamp });
  });
  for (const [name, rows] of [[WA_COLLECTIONS.CONTACTS, wa.contacts], [WA_COLLECTIONS.CONVERSATIONS, wa.conversations], [WA_COLLECTIONS.MESSAGES, wa.messages]]) {
    await saveCollection(name, [...(await loadCollection(name)), ...rows]);
  }
  counts['WhatsApp Centre: chats'] = 2;
  await add('Home: Buzz posts', BuzzPost, [
    { authorId: admin._id, type: 'post', body: 'Demo post: welcome to the Buzz Box.' },
    { authorId: admin._id, type: 'announcement', title: 'Demo announcement', body: 'This is a demo announcement.' },
    { authorId: admin._id, type: 'poll', title: 'Demo poll', body: 'Tea or coffee?', pollOptions: [{ id: 'tea', text: 'Tea' }, { id: 'coffee', text: 'Coffee' }] },
  ]);
  await add('Home: calendar and To-Do', CalendarEvent, ['Demo task: call the vendor', 'Demo task: check the stock', 'Demo block: team meeting'].map((title, i) => ({
    kind: i === 2 ? 'block' : 'task', ownerId: admin._id, title, startAt: daysAgo(-i, 6), endAt: daysAgo(-i, 7), ...by,
  })));

  console.log(`[action-button-demo] Added${removed ? ` (replacing ${removed} earlier rows)` : ''}:`);
  for (const [label, n] of Object.entries(counts)) console.log(`  ${label}: ${n}`);
  return disconnectDb();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
