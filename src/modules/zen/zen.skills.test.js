import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import {
  clearPersistenceCache,
  configurePersistence,
  hydratePersistence,
} from '../../store/persistence.js';
import { User } from '../users/user.model.js';
import { CampOpsClient, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { Asset } from '../assets/asset.model.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { FinanceCommercialDocument, FinanceInvoice } from '../finance/finance.model.js';
import zenRoutes from './zen.routes.js';
import { buildGeminiRequest } from './zen.service.js';
import { ZEN_SKILLS, matchZenSkill, planZenSkills, runZenSkill } from './skills/index.js';
import { extractCampIdentifier } from './skills/campLookup.js';
import { summarizeSchedule } from './skills/campSchedule.js';
import { summarizeMonitoring } from './skills/sabTheek.js';
import { extractProgramClientName } from './skills/clientPrograms.js';
import { readOnly, zenData } from './skills/readOnlyData.js';
import { extractContactName } from './skills/clientContacts.js';
import { currentMonthRange, summarizePipelineBoard } from './skills/campPipeline.js';
import { extractAssetIdentifier } from './skills/assetLookup.js';
import { summarizeAssets } from './skills/assetCounts.js';
import { financeSections, summarizeClientInvoices, summarizeVendorBills } from './skills/financeSummary.js';
import { inr } from './skills/financeShared.js';

const SKILLS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'skills');

let tempDir = '';
let allowedToken = '';
let deniedToken = '';
const realFetch = globalThis.fetch;
const saved = {
  openai: env.openaiApiKey,
  gemini: env.geminiApiKey,
  enabled: env.zenAiEnabled,
  provider: env.zenProvider,
};

async function makeUser(tag, grantedPermissions, extra = {}) {
  const email = `zen-skill-${tag}-${Date.now()}@tylo.local`;
  const user = await User.create({
    email,
    username: email,
    fullName: `Zen ${tag}`,
    passwordHash: 'x',
    isActive: true,
    tokenVersion: 0,
    roleIds: [],
    grantedPermissions,
    ...extra,
  });
  return jwt.sign({ sub: user._id.toString(), email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
}

test.before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-skills-'));
  configurePersistence({ backend: 'file', dataDirectory: tempDir });
  await hydratePersistence();
  const client = await CampOpsClient.create({ name: 'Demo Pharma Limited', code: 'DPL' });
  await CampOpsClientMaster.create({
    clientId: String(client._id),
    clientName: 'Demo Pharma Limited',
    programName: 'Bone Health',
    spocName: 'Priya Sharma',
    spocNumber: '9876543210',
    spocEmail: 'priya@demopharma.example',
  });
  await Asset.create({
    deviceNameSnapshot: 'BMD Scanner',
    serialNumber: 'TY-BMD-0012',
    assetTag: 'TAG-77',
    status: 'Repair',
    agreementStatus: 'Under Repairs',
    custody: 'Individual',
    custodianName: 'Ravi Kumar',
    custodianContact: '9123456780',
    deviceValue: 250000,
    location: { city: 'Pune' },
  });
  await Asset.create({ deviceNameSnapshot: 'BP Monitor', serialNumber: 'BP-001', status: 'Available', agreementStatus: 'Tylo Office', custody: 'Tylo Office' });
  await FinanceCommercialDocument.create({
    documentType: 'client_invoice',
    documentNumber: 'TYLO/25-26/0012',
    recipientName: 'Demo Pharma Limited',
    status: 'Issued',
    paymentStatus: 'Unpaid',
    grandTotal: 118000,
    paidAmount: 0,
    documentDate: '2026-11-01',
    dueDate: '2026-12-01',
  });
  await FinanceInvoice.create({ billNumber: 'VB-104', vendorName: 'Quick Couriers', status: 'approved', totalAmount: 5000, paidAmount: 1000, dueDate: '2099-01-01' });
  await CampOpsCamp.create({
    campId: 'CAMP-2026-0031',
    clientName: 'Demo Pharma Limited',
    hcwName: 'Asha Patil',
    hcwContact: '9988776655',
    transactionId: 'UTR123456789',
    submittedToFinanceAt: '2026-12-02T10:00:00.000Z',
    paymentSubmitStatus: 'payment_hold',
    financePaymentStatus: 'not_paid',
    paidAmount: 0,
  });
  await CampOpsCamp.create({
    campId: '26-12-0012',
    clientName: 'Demo Pharma Limited',
    programName: 'Bone Health',
    campDate: '2026-12-20',
    startTime: '09:00',
    endTime: '13:00',
    city: 'Pune',
    status: 'approved',
    assignmentStatus: 'Assigned',
    hcwName: 'Asha Patil',
    hcwContact: '9988776655',
  });
  allowedToken = await makeUser('allowed', ['finance:read', 'dashboards:read', 'assets:read'], { systemRole: 'Super Admin' });
  // Signed in with an unrelated module only: reaches Zen, but not the data its skills read.
  deniedToken = await makeUser('denied', ['agreements:read']);
});

test.after(() => {
  clearPersistenceCache();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

test.afterEach(() => {
  env.openaiApiKey = saved.openai;
  env.geminiApiKey = saved.gemini;
  env.zenAiEnabled = saved.enabled;
  env.zenProvider = saved.provider;
  globalThis.fetch = realFetch;
});

function postChat(content, token) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/zen', zenRoutes);
  app.use(errorHandler);
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const payload = JSON.stringify({ messages: Array.isArray(content) ? content : [{ role: 'user', content }], context: { module: 'Home' } });
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: server.address().port,
          path: '/api/v1/zen/chat',
          method: 'POST',
          headers: { connection: 'close', 'content-type': 'application/json', authorization: `Bearer ${token}` },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
          });
        },
      );
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
      req.write(payload);
      req.end();
    });
  });
}

test('questions are routed to the right skill without any AI call', () => {
  const cases = [
    ["What's the SPOC Number for Demo Pharma Ltd?", 'client_contacts', 'Demo Pharma Ltd'],
    ['Demo Pharma SPOC email', 'client_contacts', 'Demo Pharma'],
    ['phone of the client Acme Labs please', 'client_contacts', 'Acme Labs'],
    ['count of pending confirmations', 'camp_pipeline_counts'],
    ['How many camps are pending confirmation?', 'camp_pipeline_counts'],
    ['number of camps executed this month', 'camp_pipeline_counts'],
    ['How do I add a camp?', null],
    ['What is the status of asset TY-BMD-0012?', 'asset_lookup'],
    ['who has serial SN12345', 'asset_lookup'],
    ['How many devices are under repair?', 'asset_counts'],
    ['asset summary', 'asset_counts'],
    ['How do I add an asset?', null],
    ['How many payouts are pending?', 'finance_summary'],
    ['vendor bills awaiting payment', 'finance_summary'],
    ['Status of invoice TYLO/25-26/0012?', 'finance_lookup'],
    ['payout for camp CAMP-2026-0031', 'finance_lookup'],
    ['How do I raise a client bill?', null],
    ['What is the status of camp 26-12-0012?', 'camp_lookup'],
    ['What is tomorrow’s camp schedule?', 'camp_schedule'],
    ['Give me today’s Sab Theek summary', 'sab_theek_today'],
    ['Any GPS mismatch today?', 'sab_theek_today'],
    ['What programmes does Demo Pharma have?', 'client_programs'],
    ['PO balance for Demo Pharma Ltd', 'client_programs'],
    ['How do I create a camp request?', null],
    ['Explain keyboard & voice controls', null],
  ];
  for (const [q, id, name] of cases) {
    const m = matchZenSkill(q);
    assert.equal(m?.skill.id ?? null, id, q);
    if (name) assert.equal(m.params.name, name, q);
  }
  assert.equal(extractContactName('What is the contact number?'), '');
  assert.equal(extractAssetIdentifier('status of asset TY-BMD-0012?'), 'TY-BMD-0012');
  assert.equal(extractAssetIdentifier('where is my device'), '');
});

test('read-only: data facades expose read methods only and are frozen', () => {
  const fake = { find() {}, findOne() {}, countDocuments() {}, create() {}, updateOne() {}, deleteMany() {}, save() {} };
  const facade = readOnly(fake);
  assert.deepEqual(Object.keys(facade).sort(), ['countDocuments', 'find', 'findOne']);
  assert.ok(Object.isFrozen(facade));
  for (const col of Object.values(zenData)) {
    for (const write of ['create', 'insertMany', 'updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'deleteMany', 'replaceOne', 'save']) {
      assert.equal(col[write], undefined, `zenData must not expose ${write}`);
    }
  }
});

test('read-only: skill files reach data only through readOnlyData.js and never write', () => {
  const WRITE_RE = /\.(create|insertMany|insertOne|updateOne|updateMany|findOneAndUpdate|findByIdAndUpdate|findOneAndDelete|deleteOne|deleteMany|replaceOne|save|remove|bulkWrite)\s*\(/;
  for (const file of fs.readdirSync(SKILLS_DIR).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(SKILLS_DIR, file), 'utf8');
    assert.doesNotMatch(src, WRITE_RE, `${file} must not call write methods`);
    if (file === 'readOnlyData.js') continue;
    const imports = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    for (const spec of imports) {
      assert.ok(
        spec.startsWith('./') || spec.startsWith('../../../utils/'),
        `${file} imports ${spec}; skills may only import ./readOnlyData.js, sibling skills and shared utils`,
      );
    }
  }
  for (const skill of ZEN_SKILLS) {
    assert.ok(['server_only', 'ai_context'].includes(skill.privacy), `${skill.id} declares privacy`);
    assert.equal(typeof skill.canUse, 'function', `${skill.id} declares a permission check`);
  }
});

test('skills refuse users without the screen permission', async () => {
  for (const skill of ZEN_SKILLS) {
    const out = await runZenSkill({ skill, params: { name: 'Demo Pharma' } }, { user: { email: 'x@y.z' }, permissions: new Set() });
    assert.equal(out.status, 'forbidden', skill.id);
    assert.equal(out.card ?? null, null);
  }
});

test('pipeline summary is compact, uses Home labels and carries the date range', () => {
  const range = currentMonthRange(new Date(2026, 11, 18));
  assert.equal(range.dateFrom, '2026-12-01');
  assert.equal(range.dateTo, '2026-12-31');
  const text = summarizePipelineBoard(
    {
      total: 9,
      stages: [{ id: 'financial', statuses: [{ value: 'payment_not_checked', count: 2 }, { value: 'payment_done', count: 7 }] }],
    },
    range,
  );
  assert.match(text, /Financial: Pending Confirmation 2, Payment Done 7/);
  assert.match(text, /Total camps: 9/);
  assert.match(text, /2026/);
  const body = buildGeminiRequest({ messages: [{ role: 'user', content: 'hi' }], context: { module: 'Home' }, liveData: text });
  assert.match(body.systemInstruction.parts[0].text, /Live data \(read-only[\s\S]*Pending Confirmation 2/);
  const none = buildGeminiRequest({ messages: [{ role: 'user', content: 'hi' }], context: { module: 'Home' } });
  assert.doesNotMatch(none.systemInstruction.parts[0].text, /Live data \(/);
});

test('route: SPOC lookup answers from the server with a card and never calls the AI', async () => {
  env.geminiApiKey = 'test-key';
  env.zenAiEnabled = true;
  let aiCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (/googleapis|openai/.test(String(url))) aiCalls += 1;
    return realFetch(url, init);
  };
  const res = await postChat("What's the SPOC Number for Demo Pharma Ltd?", allowedToken);
  assert.equal(res.status, 200);
  const done = JSON.parse(res.body.trim());
  assert.equal(done.type, 'done');
  assert.equal(done.source, 'data');
  assert.equal(done.card.kind, 'client_contacts');
  assert.equal(done.card.items[0].spocNumber, '9876543210');
  assert.equal(done.card.items[0].clientName, 'Demo Pharma Limited');
  assert.equal(aiCalls, 0, 'contact details must never be sent to the AI');

  const denied = JSON.parse((await postChat("What's the SPOC Number for Demo Pharma Ltd?", deniedToken)).body.trim());
  assert.equal(denied.card, null);
  assert.match(denied.text, /don’t have access/);

  const missing = JSON.parse((await postChat('SPOC number for Nobody Labs', allowedToken)).body.trim());
  assert.equal(missing.card, null);
  assert.match(missing.text, /couldn’t find/);
});

test('route: SPOC lookup works even when the AI is switched off', async () => {
  env.geminiApiKey = '';
  env.openaiApiKey = '';
  env.zenAiEnabled = false;
  const res = await postChat('SPOC for Demo Pharma', allowedToken);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body.trim()).card.items[0].spocName, 'Priya Sharma');
});

test('route: count questions add live counts to the single AI request', async () => {
  env.zenProvider = 'gemini';
  env.geminiApiKey = 'test-key';
  env.zenAiEnabled = true;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('googleapis')) return realFetch(url, init);
    sent.push(JSON.parse(init.body));
    const event = { candidates: [{ content: { parts: [{ text: 'You have 0 camps pending confirmation.' }] } }] };
    return new Response(`data: ${JSON.stringify(event)}\r\n\r\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const res = await postChat('count of pending confirmations', allowedToken);
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1, 'exactly one AI request');
  const system = sent[0].systemInstruction.parts[0].text;
  assert.match(system, /Live data \(read-only/);
  assert.match(system, /Pending Confirmation \d+/);
  assert.doesNotMatch(system, /9876543210|priya@/i);

  sent.length = 0;
  await postChat('count of pending confirmations', deniedToken);
  assert.match(sent[0].systemInstruction.parts[0].text, /does not have access to Camp Pipeline counts/);
});

test('route: asset lookup answers from the server, never calls the AI, and hides value and phone', async () => {
  env.geminiApiKey = 'test-key';
  env.zenAiEnabled = true;
  let aiCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (/googleapis|openai/.test(String(url))) aiCalls += 1;
    return realFetch(url, init);
  };
  const res = await postChat('What is the status of asset ty-bmd-0012?', allowedToken);
  const done = JSON.parse(res.body.trim());
  assert.equal(done.source, 'data');
  assert.equal(done.card.kind, 'assets');
  assert.equal(done.card.items[0].status, 'Repair');
  assert.equal(done.card.items[0].custodianName, 'Ravi Kumar');
  assert.match(done.text, /BMD Scanner \(TY-BMD-0012\) is Repair, asset status Under Repairs/);
  assert.doesNotMatch(res.body, /250000|9123456780/);
  assert.equal(aiCalls, 0);

  const denied = JSON.parse((await postChat('status of asset TY-BMD-0012', deniedToken)).body.trim());
  assert.equal(denied.card, null);
  assert.match(denied.text, /don’t have access to Asset One/);
});

test('route: asset count questions send only counts to the single AI request', async () => {
  env.zenProvider = 'gemini';
  env.geminiApiKey = 'test-key';
  env.zenAiEnabled = true;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('googleapis')) return realFetch(url, init);
    sent.push(JSON.parse(init.body));
    const event = { candidates: [{ content: { parts: [{ text: '1 device is under repair.' }] } }] };
    return new Response(`data: ${JSON.stringify(event)}\r\n\r\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  await postChat('How many devices are under repair?', allowedToken);
  assert.equal(sent.length, 1);
  const system = sent[0].systemInstruction.parts[0].text;
  assert.match(system, /2 total/);
  assert.match(system, /Lifecycle status: (Repair 1, Available 1|Available 1, Repair 1)/);
  assert.match(system, /Asset Status: .*Under Repairs 1/);
  assert.doesNotMatch(system, /Ravi|TY-BMD|250000|9123456780/);
  assert.equal(summarizeAssets([]), 'Asset One inventory: no active assets.');
});

test('finance summaries: sections, Indian rupee format, outstanding and overdue', () => {
  assert.deepEqual(financeSections('How many payouts are on hold?'), ['payouts']);
  assert.deepEqual(financeSections('total invoices'), ['client', 'vendor']);
  assert.deepEqual(financeSections('what is outstanding'), ['payouts', 'client', 'vendor']);
  assert.equal(inr(1234567.5), '₹12,34,567.5');
  const now = new Date(2026, 11, 18);
  const client = summarizeClientInvoices(
    [
      { status: 'Issued', paymentStatus: 'Unpaid', grandTotal: 100000, dueDate: '2026-12-01' },
      { status: 'Issued', paymentStatus: 'Paid', grandTotal: 50000, paidAmount: 50000 },
      { status: 'Draft', grandTotal: 999 },
    ],
    now,
  );
  assert.match(client, /Outstanding on issued documents: ₹1,00,000; overdue past due date: 1 \(₹1,00,000\)/);
  const vendor = summarizeVendorBills([{ status: 'Open', totalAmount: 5000, paidAmount: 1000, dueDate: '2026-12-10' }], now);
  assert.match(vendor, /Approved 1/);
  assert.match(vendor, /awaiting payment: ₹4,000; overdue past due date: 1 \(₹4,000\)/);
});

test('route: finance lookups answer from the server with no AI call and no bank, UTR or HCW details', async () => {
  env.geminiApiKey = 'test-key';
  env.zenAiEnabled = true;
  let aiCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (/googleapis|openai/.test(String(url))) aiCalls += 1;
    return realFetch(url, init);
  };
  const inv = JSON.parse((await postChat('Status of invoice tylo/25-26/0012?', allowedToken)).body.trim());
  assert.equal(inv.card.kind, 'finance_docs');
  assert.equal(inv.card.items[0].docType, 'client_invoice');
  assert.match(inv.text, /Client invoice TYLO\/25-26\/0012 \(Demo Pharma Limited\) is Issued, Unpaid, total ₹1,18,000/);

  const bill = JSON.parse((await postChat('Is vendor bill VB-104 paid?', allowedToken)).body.trim());
  assert.match(bill.text, /Vendor bill VB-104 \(Quick Couriers\) is Approved, total ₹5,000, paid ₹1,000/);

  const payoutRes = await postChat('payout for camp CAMP-2026-0031', allowedToken);
  const payout = JSON.parse(payoutRes.body.trim());
  assert.equal(payout.card.items[0].status, 'Not Paid');
  assert.equal(payout.card.items[0].paymentStatus, 'Payment On Hold');
  assert.doesNotMatch(payoutRes.body, /Asha|9988776655|UTR123456789/);
  assert.equal(aiCalls, 0);

  const denied = JSON.parse((await postChat('Is vendor bill VB-104 paid?', deniedToken)).body.trim());
  assert.equal(denied.card, null);
  assert.match(denied.text, /don’t have access to Finance One/);
});

test('route: finance totals go to one AI request as numbers only', async () => {
  env.zenProvider = 'gemini';
  env.geminiApiKey = 'test-key';
  env.zenAiEnabled = true;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('googleapis')) return realFetch(url, init);
    sent.push(JSON.parse(init.body));
    const event = { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
    return new Response(`data: ${JSON.stringify(event)}\r\n\r\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  await postChat('What is outstanding across payouts, client invoices and vendor bills?', allowedToken);
  assert.equal(sent.length, 1);
  const system = sent[0].systemInstruction.parts[0].text;
  assert.match(system, /Camp payouts .*1 camps/);
  assert.match(system, /Payment On Hold 1/);
  assert.match(system, /Client invoices .*1 documents/);
  assert.match(system, /Vendor bills .*1 bills/);
  assert.doesNotMatch(system, /Demo Pharma|Quick Couriers|Asha|9988776655|UTR123456789|TYLO\/25-26/);
});

test('camp IDs that look like dates are still treated as camp IDs; real dates are not', () => {
  assert.equal(extractCampIdentifier('status of camp 26-12-0012?'), '26-12-0012');
  assert.equal(extractCampIdentifier('camps on 18-12-2026'), '');
  assert.equal(extractCampIdentifier('camps on 2026-12-18'), '');
  assert.equal(extractProgramClientName('What programmes does Demo Pharma have?'), 'Demo Pharma');
  assert.equal(extractProgramClientName('PO balance for Demo Pharma Ltd'), 'Demo Pharma Ltd');
});

test('overlapping count questions combine at most two summaries; lookups stand alone', () => {
  const both = planZenSkills('How many camps were cancelled this month?');
  assert.equal(both.serverOnly, null);
  assert.deepEqual(both.aiContext.map((m) => m.skill.id), ['camp_pipeline_counts', 'camp_schedule']);
  const lookup = planZenSkills('status of camp 26-12-0012');
  assert.equal(lookup.serverOnly.skill.id, 'camp_lookup');
  assert.deepEqual(lookup.aiContext, []);
});

test('schedule and Sab Theek summaries are counts only', () => {
  const schedule = summarizeSchedule({
    dates: { today: '2026-12-18', tomorrow: '2026-12-19', dayAfter: '2026-12-20', restOfMonthFrom: '2026-12-21', restOfMonthTo: '2026-12-31' },
    rows: [{ campSlot: 'Morning', today: 2, tomorrow: 1, dayAfter: 0, restOfMonth: 4 }, { campSlot: 'Evening', today: 1, tomorrow: 0, dayAfter: 0, restOfMonth: 0 }],
    totals: { today: 3, tomorrow: 1, dayAfter: 0, restOfMonth: 4 },
  });
  assert.match(schedule, /Today \(18-12-2026\): 3 camps \(Morning 2, Evening 1\)/);
  assert.match(schedule, /Rest of month \(21-12-2026 to 31-12-2026\): 4 camps/);
  const monitoring = summarizeMonitoring({
    date: '2026-12-18',
    summary: { total: 3, selfiesUploaded: 1, awaitingUpload: 2, attentionRequired: 1, byException: { gps_mismatch: 1, gps_unavailable: 0, poor_punctuality: 0, missing_in_selfie: 1 } },
    rows: [{ attendanceLabel: 'On Time', hcwName: 'Asha' }, { attendanceLabel: 'Late' }, { attendanceLabel: 'Awaiting' }],
  });
  assert.match(monitoring, /camps with an assigned HCW that are not cancelled: 3/);
  assert.match(monitoring, /selfies uploaded: 1; awaiting upload: 2/);
  assert.match(monitoring, /Attendance: On Time 1, Late 1, Awaiting 1/);
  assert.match(monitoring, /GPS Mismatch 1/);
  assert.doesNotMatch(monitoring, /Asha/);
});

test('route: camp lookup shows stage and HCW on a card, never calls the AI, hides HCW phone', async () => {
  env.geminiApiKey = 'test-key';
  env.zenAiEnabled = true;
  let aiCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (/googleapis|openai/.test(String(url))) aiCalls += 1;
    return realFetch(url, init);
  };
  const res = await postChat('What is the status of camp 26-12-0012?', allowedToken);
  const done = JSON.parse(res.body.trim());
  assert.equal(done.card.kind, 'camps');
  const camp = done.card.items[0];
  assert.equal(camp.campId, '26-12-0012');
  assert.equal(camp.hcwName, 'Asha Patil');
  assert.equal(camp.time, '09:00 – 13:00');
  assert.ok(camp.stage, 'camp sits in a pipeline column');
  assert.match(done.text, /Camp 26-12-0012 \(Demo Pharma Limited\) is at /);
  assert.doesNotMatch(res.body, /9988776655/);
  assert.equal(aiCalls, 0);

  const missing = JSON.parse((await postChat('status of camp ZZ-999', allowedToken)).body.trim());
  assert.equal(missing.card, null);
});

test('route: programmes card lists the client programme from Master One', async () => {
  const done = JSON.parse((await postChat('What programmes does Demo Pharma have?', allowedToken)).body.trim());
  assert.equal(done.card.kind, 'client_programs');
  assert.equal(done.card.items[0].programName, 'Bone Health');
  assert.match(done.text, /Demo Pharma Limited has 1 programme in Master One/);
  const denied = JSON.parse((await postChat('What programmes does Demo Pharma have?', deniedToken)).body.trim());
  assert.equal(denied.card, null);
});

test('route: schedule and Sab Theek questions add counts to one AI request', async () => {
  env.zenProvider = 'gemini';
  env.geminiApiKey = 'test-key';
  env.zenAiEnabled = true;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('googleapis')) return realFetch(url, init);
    sent.push(JSON.parse(init.body));
    const event = { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
    return new Response(`data: ${JSON.stringify(event)}\r\n\r\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  await postChat('What is tomorrow’s camp schedule?', allowedToken);
  await postChat('Give me today’s Sab Theek summary', allowedToken);
  assert.equal(sent.length, 2);
  assert.match(sent[0].systemInstruction.parts[0].text, /Camp Schedule for this user[\s\S]*Tomorrow/);
  assert.match(sent[1].systemInstruction.parts[0].text, /Sab Theek for today/);
  for (const body of sent) assert.doesNotMatch(body.systemInstruction.parts[0].text, /Asha|9988776655|26-12-0012/);
});

test('route: follow-up dates reuse the last question, and a summary that is not a client goes to the AI', async () => {
  env.zenProvider = 'gemini';
  env.geminiApiKey = 'test-key';
  env.zenAiEnabled = true;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('googleapis')) return realFetch(url, init);
    sent.push(JSON.parse(init.body));
    const event = { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
    return new Response(`data: ${JSON.stringify(event)}\r\n\r\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  await postChat(
    [
      { role: 'user', content: 'How many camps were executed this month?' },
      { role: 'assistant', content: '2 camps.' },
      { role: 'user', content: 'And in November 2025?' },
    ],
    allowedToken,
  );
  assert.equal(sent.length, 1);
  assert.match(sent[0].systemInstruction.parts[0].text, /Camp Pipeline for this user, camp dates 01-11-2025 to 30-11-2025/);

  const other = JSON.parse((await postChat('Summary for the Diwali festival', allowedToken)).body.trim().split('\n').pop());
  assert.equal(other.text, 'ok');
  assert.equal(sent.length, 2, 'answered by the AI, once');

  const client = JSON.parse((await postChat('Summary for Demo Pharma', allowedToken)).body.trim());
  assert.equal(client.source, 'data');
  assert.equal(client.card.kind, 'records');
  assert.equal(sent.length, 2, 'client figures never reach the AI');
});
