import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { readMessages, toMetaTemplate } from '../../../scripts/submit-whatsapp-templates.mjs';
import { bothBackends, freshWorld, stopBackends } from '../whatsapp/testing/harness.js';
import { setWhatsAppProviderForTests } from '../whatsapp/provider/index.js';
import { createMockProvider } from '../whatsapp/provider/mockProvider.js';
import { syncTemplates } from '../whatsapp/templates.service.js';
import { updateSettings } from '../whatsapp/whatsapp.model.js';
import { findMany } from '../whatsapp/whatsapp.atomic.js';
import { CampOpsCamp, CampOpsClientMaster } from './campOps.model.js';
import { recordHcwAssignment } from './campAccountability.js';
import { clearCampHcwAssignment, HCW_ASSIGNMENT_FIELDS } from './hcwAssignmentGap.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { CAMP_WHATSAPP_TEMPLATES, dueCampMessage, runCampWhatsAppSweep } from './campWhatsAppAlerts.js';

// Saved times and link expiry read the clock too, so the whole file runs on a fixed date.
mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-12T09:00:00+05:30') });
test.after(async () => {
  mock.timers.reset();
  await stopBackends();
});

const istDay = (offset) => `2027-01-${11 + offset}`;
const ist = (offset, time) => new Date(`${istDay(offset)}T${time}:00+05:30`);

const DOC = readMessages(fs.readFileSync(new URL('../../../docs/whatsapp-centre/04-messages-for-approval.md', import.meta.url), 'utf8'));
const asMeta = (name, site = primaryClientOrigin()) => toMetaTemplate(DOC.find((m) => m.name === name), site);

async function world(backend, { status = 'APPROVED', category = 'UTILITY', site } = {}) {
  mock.timers.setTime(ist(1, '09:00').getTime());
  await freshWorld(backend, { sync: false });
  setWhatsAppProviderForTests(createMockProvider({
    templates: Object.values(CAMP_WHATSAPP_TEMPLATES).map(({ name }) => ({ ...asMeta(name, site), id: name, status, category })),
  }));
  await syncTemplates();
  await CampOpsClientMaster.create({ clientId: 'c1', clientName: 'Intas', programName: 'Aleron', campName: 'BMD', displayName: 'INTAS Aleron', isActive: true, isDeleted: false });
}

function campData({ day = 3, assigned = ist(1, '10:00'), ...rest } = {}) {
  const camp = {
    campId: 'CMP-1', campaignType: 'Aleron', campaignName: 'BMD', doctorName: 'Dr. RAO', campAddress: '12 MG Road,\nPune.', campDate: istDay(day), startTime: '10:30',
    status: 'approved', lifecycleStage: 'execution', assignmentDecision: 'assign', assignmentStatus: 'Assigned',
    hcwName: 'Asha', hcwContact: '9876543210', isDeleted: false, ...rest,
  };
  return assigned ? recordHcwAssignment(camp, { now: assigned }) : camp;
}
const messages = async () => (await findMany('whatsapp_messages', {}, { limit: 100 })).data;
const sweep = (now) => {
  mock.timers.setTime(now.getTime());
  return runCampWhatsAppSweep({ now, enabled: true });
};

test('assignment is sent once, with a working link, and again only for a new assignment', (t) =>
  bothBackends(t, 'assignment', async (backend) => {
    await world(backend);
    const camp = await CampOpsCamp.create(campData());
    assert.equal((await sweep(ist(1, '10:10'))).queued, 1);
    const [first] = await messages();
    assert.equal(first.status, 'queued');
    assert.match(first.renderedBody, /^\*New Camp Assigned\*\n\*Programme:\* INTAS Aleron\n\*Doctor Name:\* Dr\. Rao\n\*Clinic Date:\* Thursday, 14-01-2027\n\*Clinic Timing:\* 10:30 AM – 12:00 PM\n\*Clinic Address:\* 12 MG Road, Pune\n\*Contact Person:\* Not given\n/);
    assert.match(first.template.linkButton.value, /^[\w-]+(\.[\w-]+)?$/, 'the button opens this camp');

    camp.campAddress = '12 M.G. Road, Pune';
    await camp.save();
    assert.equal((await sweep(ist(1, '10:20'))).queued, 0, 'same address, typed differently');

    const before = camp.toObject();
    Object.assign(camp, { hcwName: 'Meena', hcwContact: '9876500000' });
    recordHcwAssignment(camp, { before, now: ist(1, '11:00') });
    await camp.save();
    assert.equal((await sweep(ist(1, '11:10'))).queued, 1);
    assert.equal((await messages()).length, 2);
  }));

test('a template whose button opens another site is never sent from here', async () => {
  await world('file', { site: 'https://other.example' });
  await CampOpsCamp.create(campData());
  assert.equal((await sweep(ist(1, '10:10'))).queued || 0, 0);
  assert.equal((await messages()).length, 0);
});

test('reminder goes once, the evening before', (t) => bothBackends(t, 'reminder', async (backend) => {
  await world(backend);
  await CampOpsCamp.create(campData({ day: 2, assigned: null }));
  assert.equal((await sweep(ist(1, '16:55'))).queued, 0);
  assert.equal((await sweep(ist(1, '17:05'))).queued, 1);
  assert.equal((await sweep(ist(1, '17:10'))).queued, 0);
  assert.match((await messages())[0].renderedBody, /^\*Camp Reminder\*\n/);
}));

test('several camps tomorrow make one message, and no single reminders after it', (t) => bothBackends(t, 'day plan', async (backend) => {
  await world(backend);
  const camps = [];
  for (const [campId, startTime, doctorName, city] of [['CMP-1', '15:00', 'Mehta', 'Pune'], ['CMP-2', '10:30', 'Rao', '']]) {
    camps.push(await CampOpsCamp.create(campData({ campId, startTime, doctorName, city, day: 2, assigned: ist(-1, '10:00') })));
  }
  await CampOpsCamp.create(campData({ campId: 'CMP-3', day: 2, assigned: ist(-1, '10:00'), hcwName: 'Meena', hcwContact: '9876500000' }));
  assert.equal((await sweep(ist(1, '17:05'))).queued, 2, 'one plan for Asha, one reminder for Meena');
  const all = await bodies();
  assert.ok(all.some((b) => /^\*Your Camp Schedule\*\n\*Date:\* Wednesday, 13-01-2027\n\*Camps:\* 2\n\*Schedule:\* 10:30 AM Dr\. Rao; 03:00 PM Dr\. Mehta \(Pune\)\n/.test(b)), all.join('\n--\n'));
  camps[0].isDeleted = true;
  await camps[0].save();
  assert.equal((await sweep(ist(1, '17:10'))).queued, 0, 'the remaining camp was already in the plan');
}));

test('nothing is recorded until WhatsApp is on and Meta has approved the templates as Utility', async () => {
  for (const options of [{ status: 'PENDING' }, { category: 'MARKETING' }]) {
    await world('file', options);
    await CampOpsCamp.create(campData());
    assert.deepEqual((await sweep(ist(1, '10:10'))).notReady, Object.keys(CAMP_WHATSAPP_TEMPLATES));
    assert.equal((await messages()).length, 0);
  }
  await world('file');
  await CampOpsCamp.create(campData());
  await updateSettings({ enabled: false });
  await sweep(ist(1, '10:10'));
  assert.equal((await messages()).length, 0);
  await updateSettings({ enabled: true });
  assert.equal((await sweep(ist(1, '10:15'))).queued, 1);
});

test('missing details hold the message; the switch turns everything off', async () => {
  await world('file');
  await CampOpsCamp.create(campData({ doctorName: '' }));
  assert.equal((await sweep(ist(1, '10:10'))).incomplete, 1);
  assert.equal((await messages()).length, 0);
  assert.deepEqual(await runCampWhatsAppSweep({ now: ist(1, '10:10'), enabled: false }), { skipped: 'off' });
});

const bodies = async () => (await messages()).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).map((m) => m.renderedBody);

async function edit(camp, at, change, options = {}) {
  mock.timers.setTime(at.getTime());
  const before = camp.toObject();
  change(camp);
  recordHcwAssignment(camp, { before, now: at, ...options });
  await camp.save({ clearKeys: HCW_ASSIGNMENT_FIELDS });
}

test('a changed address is sent once, and again if it is changed back', (t) => bothBackends(t, 'changed', async (backend) => {
  await world(backend);
  const camp = await CampOpsCamp.create(campData());
  await sweep(ist(1, '10:10'));
  await edit(camp, ist(1, '12:00'), (c) => { c.campAddress = '5 FC Road, Pune'; });
  assert.equal((await sweep(ist(1, '12:02'))).queued, 0, 'may still be edited');
  assert.equal((await sweep(ist(1, '12:06'))).queued, 1);
  assert.equal((await sweep(ist(1, '12:11'))).queued, 0);
  assert.match((await bodies())[1], /^\*Camp Details Changed\*[^]*\*Clinic Address:\* 5 FC Road, Pune\n/);
  await edit(camp, ist(1, '13:00'), (c) => { c.campAddress = '12 MG Road, Pune'; });
  assert.equal((await sweep(ist(1, '13:06'))).queued, 1);
}));

test('a cancelled camp tells the worker who had it', (t) => bothBackends(t, 'cancelled', async (backend) => {
  await world(backend);
  const cancel = (c) => { clearCampHcwAssignment(c); c.status = 'cancelled'; c.cancelledBy = 'brand'; };
  const camp = await CampOpsCamp.create(campData());
  await sweep(ist(1, '10:10'));
  await edit(camp, ist(1, '21:10'), cancel);
  assert.equal((await sweep(ist(1, '21:20'))).queued, 1, 'late evening is allowed for cancellations');
  assert.equal((await sweep(ist(1, '21:25'))).queued, 0);
  assert.match((await bodies())[1], /^\*Camp Cancelled\*\n.*Dr\. Rao\n.*Thursday, 14-01-2027\n/);

  const brief = await CampOpsCamp.create(campData({ campId: 'CMP-2', assigned: ist(2, '10:00') }));
  await edit(brief, ist(2, '10:02'), cancel);
  assert.equal((await sweep(ist(2, '10:10'))).queued, 0, 'never told, so nothing to cancel');
}));

test('a moved camp: the old date is cancelled only for a worker who is not given it again', async () => {
  for (const again of [true, false]) {
    await world('file');
    const camp = await CampOpsCamp.create(campData());
    await sweep(ist(1, '10:10'));
    await edit(camp, ist(1, '11:00'), (c) => { clearCampHcwAssignment(c); c.campDate = istDay(5); }, { endReason: 'rescheduled' });
    assert.equal((await sweep(ist(1, '11:10'))).queued, 0, 'waits for reassignment');
    if (again) {
      await edit(camp, ist(1, '11:15'), (c) => Object.assign(c, {
        assignmentDecision: 'assign', assignmentStatus: 'Assigned', hcwName: 'Asha', hcwContact: '98765 43210',
      }));
    }
    assert.equal((await sweep(ist(1, '11:40'))).queued, 1);
    assert.match((await bodies())[1], again ? /^\*New Camp Assigned[^]*Saturday, 16-01-2027/ : /^\*Camp Cancelled[^]*Thursday, 14-01-2027/);
  }
});

test('pending activity form is chased once, two hours after the camp', (t) => bothBackends(t, 'report', async (backend) => {
  await world(backend);
  const past = { day: 1, assigned: ist(-1, '10:00'), startTime: '10:00', endTime: '13:00', inTime: '10:02' };
  await CampOpsCamp.create(campData(past));
  await CampOpsCamp.create(campData({ ...past, campId: 'CMP-2', executorFormStatus: 'submitted' }));
  await CampOpsCamp.create(campData({ ...past, campId: 'CMP-3', executionStatus: 'Marked Executed' }));
  assert.equal((await sweep(ist(1, '14:55'))).queued, 0);
  assert.equal((await sweep(ist(1, '15:05'))).queued, 1);
  assert.equal((await sweep(ist(1, '15:10'))).queued, 0);
  assert.match((await bodies())[0], /^\*Activity Form Pending\*\n/);
}));

test('messages submitted to Meta match what the code sends', () => {
  const all = DOC;
  const byName = new Map(all.map((m) => [m.name, m]));
  assert.equal(all.length, 58);
  assert.equal(byName.size, all.length);
  assert.equal(all.filter((m) => m.first).length, 9);
  for (const { name, body, paramCount, hasLinkButton = false } of Object.values(CAMP_WHATSAPP_TEMPLATES)) {
    assert.equal(byName.get(name).body, body, name);
    assert.equal(byName.get(name).samples.length, paramCount, name);
    assert.equal(Boolean(byName.get(name).link?.[1].includes('{{1}}')), hasLinkButton, name);
  }
  for (const name of ['camp_consent_link', 'camp_consent_on_record']) {
    const consent = createMockProvider().templates.find((t) => t.name === name);
    assert.equal(byName.get(name).body, consent.components[0].text);
  }
  const meta = toMetaTemplate(byName.get('camp_assigned'), 'https://live.example');
  assert.deepEqual(meta.components[1].buttons, [{ type: 'URL', text: 'Open camp', url: 'https://live.example/e/{{1}}', example: ['https://live.example/e/abc123'] }, { type: 'QUICK_REPLY', text: 'Cannot attend' }]);
});

test('when a message is due', () => {
  const now = ist(1, '10:10');
  assert.equal(dueCampMessage(campData(), now), 'assigned');
  assert.equal(dueCampMessage(campData(), ist(1, '10:02')), null, 'too soon, may be corrected');
  assert.equal(dueCampMessage(campData(), ist(1, '21:00')), null, 'night');
  assert.equal(dueCampMessage(campData({ assigned: ist(1, '20:50') }), ist(2, '08:00')), 'assigned', 'next morning');
  assert.equal(dueCampMessage(campData({ assigned: ist(-1, '10:00') }), now), null, 'old assignment');
  assert.equal(dueCampMessage(campData({ hcwGapOverridePendingApproval: true }), now), null);
  assert.equal(dueCampMessage(campData({ status: 'cancelled' }), now), null);
  assert.equal(dueCampMessage(campData({ day: 1, startTime: '10:00' }), now), null, 'already started');
  assert.equal(dueCampMessage(campData({ day: 2, assigned: ist(1, '16:00') }), ist(1, '17:30')), 'assigned', 'details first');
  assert.equal(dueCampMessage(campData({ day: 2 }), ist(1, '17:30')), 'reminder');
});
