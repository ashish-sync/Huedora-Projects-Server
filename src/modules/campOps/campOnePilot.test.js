import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { readMessages, toMetaTemplate } from '../../../scripts/submit-whatsapp-templates.mjs';
import { bothBackends, freshWorld, stopBackends } from '../whatsapp/testing/harness.js';
import { setWhatsAppProviderForTests } from '../whatsapp/provider/index.js';
import { createMockProvider } from '../whatsapp/provider/mockProvider.js';
import { syncTemplates } from '../whatsapp/templates.service.js';
import { findMany } from '../whatsapp/whatsapp.atomic.js';
import { getSettings } from '../whatsapp/whatsapp.model.js';
import { handleInbound } from '../whatsapp/webhook/webhook.service.js';
import { whatsapp } from '../whatsapp/index.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { env } from '../../config/env.js';
import { Notification } from '../notifications/notification.model.js';
import { User } from '../users/user.model.js';
import { recordHcwAssignment } from './campAccountability.js';
import { applyCampClosure } from './campOps.closure.js';
import { CampOpsCamp, CampOpsClientMaster } from './campOps.model.js';
import { runCampClosedSweep } from './campClosedMessages.js';
import { URGENT_TEMPLATE, runCoordinatorAlertSweep } from './campCoordinatorAlerts.js';
import { FEEDBACK } from './campFeedback.js';
import { runCampFeedbackSweep } from './campFeedbackMessages.js';
import { isBackoutOpen } from './campHcwBackout.js';
import { runCampOneSweep, startCampOneMessages } from './campOneMessages.js';
import { isMessagedCamp, messagedClients } from './campOnePilot.js';
import { answerCampOneReply } from './campOneReplies.js';
import { CAMP_ONE_TEMPLATES } from './campOneTemplates.js';

const at = (day, time) => new Date(`2027-01-${day}T${time}:00+05:30`);
mock.timers.enable({ apis: ['Date'], now: at(12, '09:00') });
whatsapp.registerReplyHandler((reply) => answerCampOneReply(reply, { enabled: true }));
test.afterEach(() => { env.campOneMessagesClients = ''; });
test.after(async () => {
  mock.timers.reset();
  await stopBackends();
});

const DOC = readMessages(fs.readFileSync(new URL('../../../docs/whatsapp-centre/04-messages-for-approval.md', import.meta.url), 'utf8'));
const messages = async () => (await findMany('whatsapp_messages', { direction: 'outbound' }, { limit: 300 })).data;
const campIds = (rows, field) => [...new Set(rows.map((row) => String(row[field])))].sort();

async function world(backend = 'file') {
  mock.timers.setTime(at(11, '09:00').getTime());
  await freshWorld(backend, { sync: false });
  setWhatsAppProviderForTests(createMockProvider({
    templates: [...Object.values(CAMP_ONE_TEMPLATES), URGENT_TEMPLATE].map(({ name }) => (
      { ...toMetaTemplate(DOC.find((m) => m.name === name), primaryClientOrigin()), id: name, status: 'APPROVED', category: 'UTILITY' })),
  }));
  await syncTemplates();
  await User.create({ fullName: 'Priya', email: 'priya@t.test', phone: '9000000003', systemRole: 'User' });
  for (const [clientId, clientName] of [['c1', 'Intas'], ['c2', 'Intas Oncology']]) {
    await CampOpsClientMaster.create({ clientId, clientName, assignedUserEmails: ['priya@t.test'] });
  }
}

const PILOT = { clientId: 'c1', clientName: 'Intas' };
const OTHER = { clientId: 'c2', clientName: 'Intas Oncology' };
let n = 0;
async function camp(client, over = {}, hcw = { hcwName: 'asha patil', hcwContact: '9876543210' }) {
  mock.timers.setTime(at(11, '10:00').getTime());
  n += 1;
  const row = await CampOpsCamp.create({
    campId: `CMP-${n}`, ...client, doctorName: `Dr. RAO ${n}`, campAddress: '12 MG Road, Pune', city: 'Pune', campDate: '2027-01-13', startTime: '10:30', endTime: '13:30',
    contactPersons: [{ name: 'vikram shah', phone: '98765 11111' }], status: 'approved', lifecycleStage: 'execution', assignmentDecision: hcw ? 'assign' : '',
    assignmentStatus: hcw ? 'Assigned' : '', isDeleted: false, ...over,
  });
  if (hcw) await change(row, 11, '10:00', (c) => Object.assign(c, hcw));
  return row;
}
async function change(row, day, time, apply) {
  mock.timers.setTime(at(day, time).getTime());
  const before = row.toObject();
  apply(row);
  recordHcwAssignment(row, { before, now: at(day, time) });
  await row.save({ clearKeys: ['hcwContactId', 'hcwName', 'hcwContact'] });
}
async function sweepAll(day, time) {
  mock.timers.setTime(at(day, time).getTime());
  for (const run of [runCampOneSweep, runCampClosedSweep, runCampFeedbackSweep, runCoordinatorAlertSweep]) {
    assert.equal((await run({ now: at(day, time), enabled: true })).failed, 0);
  }
}

/** One camp for each kind of message: normal, no HCW, cancelled after everyone was told, and completed. */
async function week(client) {
  const rows = [await camp(client), await camp(client, {}, null), await camp(client), await camp(client)];
  await sweepAll(11, '10:05');
  await change(rows[2], 11, '12:00', (c) => applyCampClosure(c, {
    closureType: 'Cancelled by Client', reasonCategory: 'Client Decision', subReason: 'client_rescheduled', chargeableStatus: 'Non-Chargeable', cancellationSource: 'Call',
  }));
  await sweepAll(11, '12:06');
  await sweepAll(12, '11:30');
  await sweepAll(13, '10:12');
  await change(rows[3], 13, '14:00', (c) => Object.assign(c, {
    status: 'executed', markedCompleteAt: at(13, '14:00').toISOString(), inTime: '10:30', outTime: '13:30', actualPatients: 9, chargeableStatus: 'Chargeable', anyEscalation: 'No Escalation',
  }));
  await sweepAll(13, '14:06');
  await sweepAll(14, '10:00'); // the feedback request goes the next day
  return rows.map((row) => String(row._id)).sort();
}

test('the setting: whole names or ids, "all", and nobody when empty', () => {
  const on = (setting, row) => isMessagedCamp(row, messagedClients(setting));
  for (const empty of ['', ' ', ';', ' ; ', undefined, null]) assert.equal(on(empty, PILOT), false, `"${empty}"`);
  for (const setting of ['Intas', ' intas ', 'Other; INTAS', 'c1', 'Intas;']) assert.deepEqual([on(setting, PILOT), on(setting, OTHER)], [true, false], setting);
  assert.equal(on('Sun Pharma, Ltd.; Intas', { clientName: 'Sun  Pharma, Ltd.' }), true, 'a comma is part of a name');
  assert.equal(on('all', OTHER), true);
  assert.equal(on('Intas; all', OTHER), false, '"all" counts only by itself');
  assert.equal(on('Inta', PILOT), false, 'part of a name');
  for (const blank of [{}, { clientId: null, clientName: '' }]) assert.equal(on('Intas', blank), false, 'a camp without a client');
});

test('nothing starts until clients are chosen', (t) => {
  const before = env.campOneMessagesEnabled;
  env.campOneMessagesEnabled = true;
  t.after(() => { env.campOneMessagesEnabled = before; });
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(startCampOneMessages(), false);
  assert.match(warn.mock.calls[0].arguments[0], /no clients chosen/);
});

test('every message and alert: only for the chosen client', (t) => bothBackends(t, 'pilot', async (backend) => {
  await world(backend);
  env.campOneMessagesClients = 'Intas';
  await week(OTHER);
  assert.deepEqual(await messages(), [], 'the other client gets no message');
  assert.equal((await Notification.find({ type: 'CAMP_COORDINATOR_ALERT' })).length, 0, 'and no alert');
  assert.deepEqual((await findMany(FEEDBACK, {}, { limit: 10 })).data, [], 'and no feedback request');

  const mine = await week(PILOT);
  const sent = await messages();
  assert.ok(campIds(sent, 'sourceRef').every((id) => mine.includes(id)));
  assert.ok(campIds(await Notification.find({ type: 'CAMP_COORDINATOR_ALERT' }), 'entityId').every((id) => mine.includes(id)));
  const names = new Set(sent.map((m) => m.template.name));
  for (const kind of ['received', 'hcwAssigned', 'campAssigned', 'cancelledByClient', 'hcwCancelled', 'startSoon', 'feedbackSmooth']) {
    assert.ok(names.has(CAMP_ONE_TEMPLATES[kind].name), `${kind} went to the chosen client`);
  }
  assert.ok(names.has(URGENT_TEMPLATE.name), 'and its coordinator is alerted');
}));

test('with no clients chosen, nobody gets anything even when the messages are on', async () => {
  await world();
  await week(PILOT);
  assert.deepEqual(await messages(), []);
  assert.equal((await Notification.find({ type: 'CAMP_COORDINATOR_ALERT' })).length, 0);
});

test('"I can\'t come": noted only when it can only mean a camp of the chosen client', async () => {
  const write = async (content) => {
    n += 1;
    mock.timers.setTime(at(12, '09:30').getTime());
    await handleInbound({ from: '919876543210', phoneNumberId: 'pn1', wamid: `wamid.P${n}`, at: at(12, '09:30').toISOString(), contextWamid: '', content: { text: '', interactive: null, ...content } }, await getSettings());
  };
  const open = async (row) => isBackoutOpen((await CampOpsCamp.findOne({ _id: row._id })).toObject());
  const text = { type: 'text', text: "I can't come" };

  await world();
  env.campOneMessagesClients = 'Intas';
  const other = await camp(OTHER);
  await write(text);
  await write({ type: 'interactive', text: 'x', interactive: { id: `zen:absent:${other._id}` } });
  assert.equal(await open(other), false, 'a camp of another client');

  const pilot = await camp(PILOT);
  await write(text);
  await write({ type: 'interactive', text: 'x', interactive: { id: 'zen:absent:all:2027-01-13' } });
  assert.deepEqual([await open(other), await open(pilot)], [false, false], 'camps of both: not guessed');

  await write({ type: 'interactive', text: 'x', interactive: { id: `zen:absent:${pilot._id}` } });
  assert.deepEqual([await open(other), await open(pilot)], [false, true], 'the chosen client\'s camp, picked');
});
