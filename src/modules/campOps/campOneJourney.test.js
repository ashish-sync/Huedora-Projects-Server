/**
 * Every Camp One message, alert and reply in one made-up week, through the running app: bookings and changes over the
 * API, all sweeps together, sending through the queue to a simulated WhatsApp, answers through the webhook.
 * CAMP_ONE_TRANSCRIPT=<file> also saves what each person received, as JSON.
 */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

// Before the app loads: never real email, real uploads or Zen's own AI.
Object.assign(process.env, {
  SMTP_ENABLED: 'false', UPLOADS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'camp-one-journey-')), ZEN_WHATSAPP_ENABLED: 'false', CAMP_ONE_MESSAGES_ENABLED: 'true', CAMP_ONE_MESSAGES_CLIENTS: 'all', CAMP_WHATSAPP_ENABLED: 'false',
});
const { bothBackends, freshWorld, metaPayload, stopBackends, waitFor } = await import('../whatsapp/testing/harness.js');
const { readMessages, toMetaTemplate } = await import('../../../scripts/submit-whatsapp-templates.mjs');
const { default: jwt } = await import('jsonwebtoken');
const { default: sharp } = await import('sharp');
const { env } = await import('../../config/env.js');
const { ensureUploadDirs } = await import('../../config/paths.js');
const { createApp } = await import('../../app.js');
const { primaryClientOrigin } = await import('../../config/corsOrigins.js');
const { createMockProvider } = await import('../whatsapp/provider/mockProvider.js');
const { setWhatsAppProviderForTests } = await import('../whatsapp/provider/index.js');
const { runWhatsAppTick } = await import('../whatsapp/engine/pump.js');
const { signPayloadForTests } = await import('../whatsapp/webhook/signature.js');
const { syncTemplates } = await import('../whatsapp/templates.service.js');
const { findMany, findOneWhere } = await import('../whatsapp/whatsapp.atomic.js');
const { Notification } = await import('../notifications/notification.model.js');
const { User } = await import('../users/user.model.js');
const { CampOpsCamp, CampOpsClient, CampOpsClientMaster } = await import('./campOps.model.js');
const { recordHcwAssignment } = await import('./campAccountability.js');
const { COORDINATOR_ALERTS, URGENT_TEMPLATE, runCoordinatorAlertSweep } = await import('./campCoordinatorAlerts.js');
const { CAMP_ONE_TEMPLATES } = await import('./campOneTemplates.js');
const { runCampOneSweep } = await import('./campOneMessages.js');
const { runCampClosedSweep } = await import('./campClosedMessages.js');
const { runCampFeedbackSweep } = await import('./campFeedbackMessages.js');
const { REPLIES, startCampOneReplies } = await import('./campOneReplies.js');

const MINUTE = 60_000;
const at = (day, time) => new Date(`2027-01-${day}T${time}:00+05:30`);
mock.timers.enable({ apis: ['Date'], now: at(11, '09:55') });
startCampOneReplies();
ensureUploadDirs();

let server;
let base;
test.before(async () => {
  server = http.createServer(createApp({ checkReady: async () => true }));
  // The clock jumps, so idle connections are not closed by time.
  server.keepAliveTimeout = 0;
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
test.after(async () => {
  mock.timers.reset();
  server.closeAllConnections?.();
  await new Promise((resolve) => { server.close(resolve); });
  await stopBackends();
  fs.rmSync(process.env.UPLOADS_DIR, { recursive: true, force: true });
});

const DOC = new Map(readMessages(fs.readFileSync(new URL('../../../docs/whatsapp-centre/04-messages-for-approval.md', import.meta.url), 'utf8')).map((m) => [m.name, m]));
const ALL = [...Object.values(CAMP_ONE_TEMPLATES), URGENT_TEMPLATE];
const KIND = { ...Object.fromEntries(Object.entries(CAMP_ONE_TEMPLATES).map(([kind, t]) => [t.name, kind])), [URGENT_TEMPLATE.name]: 'urgentAlert' };
const PEOPLE = {
  Vikram: '9876511111', Neha: '9876522222', Rohan: '9876533333', Sana: '9876544444', Kiran: '9876555555', Farah: '9876566666', Gopal: '9876577777', Harsh: '9876588888', Jaya: '9876599999',
  Asha: '9811100001', Bina: '9811100002', Chetan: '9811100003', Devi: '9811100004', Ella: '9811100005', Faiz: '9811100006', Gita: '9811100007', Hari: '9811100008',
  Priya: '9811100009', Boss: '9811100010',
};
const NAME = Object.fromEntries(Object.entries(PEOPLE).map(([name, phone]) => [phone, name]));

/** One full week. Returns the log of everything sent and raised. */
async function week(backend) {
  mock.timers.setTime(at(11, '09:55').getTime());
  await freshWorld(backend, { sync: false });
  const provider = createMockProvider({
    templates: ALL.map(({ name }) => ({ ...toMetaTemplate(DOC.get(name), primaryClientOrigin()), id: name, status: 'APPROVED', category: 'UTILITY' })),
  });
  setWhatsAppProviderForTests(provider);
  await syncTemplates();
  const boss = await User.create({ fullName: 'Boss Mehta', email: 'boss@t.test', phone: PEOPLE.Boss, systemRole: 'User', isActive: true, roleIds: [] });
  const priya = await User.create({
    fullName: 'Priya Nair', email: 'priya@t.test', username: 'priya', phone: PEOPLE.Priya, systemRole: 'User', designation: 'Healthcare Camp Coordinator', reportingManagerId: boss._id, passwordHash: 'x', isActive: true, tokenVersion: 0, roleIds: [], grantedPermissions: ['camps:read', 'camps:request', 'camps:approve'],
  });
  const client = await CampOpsClient.create({ name: 'Intas', code: 'INT', isDeleted: false });
  const clientId = String(client._id);
  await CampOpsClientMaster.create({
    clientId, clientName: 'Intas', programName: 'Aleron', campName: 'BMD', displayName: 'INTAS Aleron', isActive: true, isDeleted: false, assignedUserEmails: ['priya@t.test'],
  });

  // ── The app, as staff, the HCW and the client use it ──
  const authorization = () => `Bearer ${jwt.sign({ sub: String(priya._id), email: priya.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' })}`;
  const request = async (method, route, body, headers = {}) => {
    const form = body instanceof FormData;
    const res = await fetch(base + route, { method, headers: { ...(form || !body ? {} : { 'content-type': 'application/json' }), ...headers }, body: form || !body ? body : JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    assert.ok(res.ok, `${method} ${route}: ${res.status} ${json.error?.message || ''}`);
    return json.data;
  };
  const staff = (method, route, body) => request(method, `/camp-ops${route}`, body, { authorization: authorization() });
  const camps = {};
  const book = async (key, contact, over = {}) => {
    const saved = await staff('POST', '/camps', {
      source: 'dashboard', clientId, clientName: 'Intas', campaignType: 'Aleron', campaignName: 'BMD', doctorName: over.doctorName, doctorCode: `D-${key}`, speciality: 'Orthopaedic',
      campAddress: '12 MG Road, Pune', state: 'Maharashtra', district: 'Pune', city: 'Pune', pincode: '411001', zone: 'West Zone', hq: 'Pune', expectedPatients: 40,
      campDate: '2027-01-13', startTime: '10:30', endTime: '13:30', requestDate: '2027-01-11', contactPersons: [{ level: 'TM', name: contact, phone: PEOPLE[contact] }], ...over,
    });
    camps[key] = String(saved._id);
  };
  const change = async (key, body) => {
    const { updatedAt } = await staff('GET', `/camps/${camps[key]}`);
    return staff('PUT', `/camps/${camps[key]}`, { ...body, lifecycleOnly: true, expectedUpdatedAt: updatedAt });
  };
  const approve = (key) => staff('POST', `/camps/${camps[key]}/approve`);
  const assign = (key, name) => change(key, { editingStage: 'assignment', assignmentDecision: 'assign', hcwCategory: 'Technician', hcwName: name, hcwContact: PEOPLE[name], hcwContactId: `hcw-${name}` });
  const close = (key, closureType, reasonCategory, subReason) => staff('POST', `/camps/${camps[key]}/close`, {
    closureType, reasonCategory, subReason, chargeableStatus: 'Non-Chargeable', cancellationSource: 'Call', cancelledAt: new Date().toISOString(), remarks: 'Internal note, never sent',
  });
  const complete = (key, over = {}) => change(key, {
    editingStage: 'execution', markComplete: true, chargeableStatus: 'Chargeable', anyEscalation: 'No Escalation', attire: 'No Issues', kmRoundTrip: 12, rxCount: 5, ...over,
  });

  // ── What everybody received ──
  const log = [];
  const alertsSeen = new Set();
  const note = (entry) => log.push({ time: new Date(Date.now() + 330 * MINUTE).toISOString().slice(0, 16), ...entry });
  const campKey = (id) => Object.keys(camps).find((key) => camps[key] === String(id)) || '';
  const webhook = async (content) => {
    const raw = JSON.stringify(metaPayload(content));
    const res = await fetch(`${base}/whatsapp/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signPayloadForTests(Buffer.from(raw), process.env.WHATSAPP_APP_SECRET) }, body: raw });
    assert.equal(res.status, 200);
    await waitFor(async () => !(await findMany('whatsapp_webhook_events', { status: { $nin: ['processed', 'done'] } }, { limit: 1 })).data.length);
  };
  let taken = 0;
  /** Lets the queue send, tells the app Meta delivered it, and writes it down. */
  const deliver = async () => {
    for (;;) {
      await runWhatsAppTick();
      const fresh = provider.sent.slice(taken);
      if (!fresh.length) break;
      taken += fresh.length;
      for (const { wamid, payload } of fresh) {
        const m = await findOneWhere('whatsapp_messages', { wamid });
        const phone = String(payload.to).replace(/\D/g, '').slice(-10);
        note({
          what: 'message', to: NAME[phone] || phone, kind: m.template ? KIND[m.template.name] : `reply:${Object.keys(REPLIES).find((k) => REPLIES[k] === m.renderedBody) || '?'}`,
          camp: campKey(m.sourceRef), text: m.renderedBody, wamid, payload, link: m.template?.linkButton?.value || '', button: DOC.get(m.template?.name)?.quickReply || '', choices: payload.interactive?.action?.sections?.[0].rows || null,
        });
      }
      await webhook({ statuses: fresh.flatMap(({ wamid, payload }) => ['sent', 'delivered', 'read'].map((status) => ({ id: wamid, status, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: payload.to }))) });
    }
    for (const n of await Notification.find({ type: { $in: ['CAMP_COORDINATOR_ALERT', 'WHATSAPP_CLIENT_WAITING'] } })) {
      if (alertsSeen.has(String(n._id))) continue;
      alertsSeen.add(String(n._id));
      const user = String(n.userId) === String(boss._id) ? 'Boss' : String(n.userId) === String(priya._id) ? 'Priya' : '?';
      note({ what: 'alert', to: user, kind: n.meta?.event || 'waiting', camp: campKey(n.entityId), text: `${n.title}\n${n.body}` });
    }
  };
  /** Moves the clock in the app's own 5 minute steps. On MongoDB, which is slower, only to when something is expected and 5 minutes after. */
  const moments = Object.keys(WEEK).flatMap((when) => { const ms = at(...when.split(' ')).getTime(); return [ms, ms + 5 * MINUTE]; });
  const isStep = (ms) => backend === 'file' || moments.includes(ms);
  const until = async (day, time) => {
    const end = at(day, time).getTime();
    while (Date.now() < end) {
      const now = new Date(Math.min(end, Date.now() + 5 * MINUTE));
      mock.timers.setTime(now.getTime());
      if (now.getTime() < end && !isStep(now.getTime())) continue;
      let busy = false;
      for (const sweep of [runCampOneSweep, runCampClosedSweep, runCoordinatorAlertSweep, runCampFeedbackSweep]) {
        const result = await sweep({ now });
        assert.equal(result.failed || 0, 0, `${sweep.name} at ${now.toISOString()}`);
        assert.equal(result.blocked || 0, 0, `${sweep.name} at ${now.toISOString()}`);
        busy ||= Boolean(result.queued || result.notified || result.alerts);
      }
      if (busy) await deliver();
    }
  };
  const last = (name, kind, key) => {
    const found = log.filter((e) => e.what === 'message' && e.to === name && e.kind === kind && (!key || e.camp === key)).at(-1);
    assert.ok(found, `${name} got ${kind}`);
    return found;
  };
  let inboundNo = 0;
  const answers = async (name, content) => {
    inboundNo += 1;
    note({ what: 'answer', to: name, kind: content.type, camp: '', text: content.button?.text || content.text?.body || content.interactive.list_reply.title });
    await webhook({ contacts: [{ wa_id: `91${PEOPLE[name]}`, profile: { name } }], messages: [{ from: `91${PEOPLE[name]}`, id: `wamid.IN${inboundNo}`, timestamp: String(Math.floor(Date.now() / 1000)), ...content }] });
    await deliver();
  };
  const tap = async (name, kind) => {
    const message = last(name, kind);
    assert.ok(message.button, `${kind} has a button`);
    await answers(name, { type: 'button', button: { text: message.button, payload: message.button }, context: { id: message.wamid } });
  };
  const types = (name, body) => answers(name, { type: 'text', text: { body } });
  const picks = (name, row) => answers(name, { type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: row.id, title: row.title } } });

  const photo = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#888' } }).jpeg().toBuffer();
  const upload = (name, kind, docType, extra = {}) => {
    const form = new FormData();
    for (const [key, value] of Object.entries({ docType, latitude: '18.52', longitude: '73.85', accuracy: '10', ...extra })) form.set(key, value);
    form.append('documents', new Blob([photo], { type: 'image/jpeg' }), 'photo.jpg');
    return request('POST', `/camp-execute/${last(name, kind).link}/documents`, form);
  };
  const selfieIn = (name, kind, inTime) => upload(name, kind, 'gps_selfie', { inTime });
  const submitForm = async (name, kind, outTime, patients) => {
    await upload(name, kind, 'gps_selfie_out', { outTime });
    await upload(name, kind, 'doctor_form');
    await upload(name, kind, 'patient_form');
    await request('POST', `/camp-execute/${last(name, kind).link}/submit`, { patientsScreened: patients, productCount: 5, outTime });
  };
  const rate = async (name, kind, stars, comment) => {
    const { link } = last(name, kind);
    assert.equal((await request('GET', `/camp-feedback/${link}`)).status, 'open');
    const [punctuality, behaviour, knowledge, equipment, overall] = stars;
    assert.equal((await request('POST', `/camp-feedback/${link}`, { ratings: { punctuality, behaviour, knowledge, equipment, overall }, comment, name })).status, 'answered');
    await deliver();
  };

  // ── Monday 11 January: bookings ──
  await until(11, '10:00');
  await book('smooth', 'Vikram', { doctorName: 'Rao' });
  await book('late', 'Neha', { doctorName: 'Iyer' });
  await book('replaced', 'Rohan', { doctorName: 'Shah' });
  await book('byTylo', 'Sana', { doctorName: 'Khan' });
  await book('byClient', 'Kiran', { doctorName: 'Das', startTime: '14:00', endTime: '17:00' });
  await book('two-am', 'Farah', { doctorName: 'Bose', startTime: '10:00', endTime: '12:00' });
  await book('two-pm', 'Farah', { doctorName: 'Sen', startTime: '15:00', endTime: '17:00' });
  await book('refused', 'Gopal', { doctorName: 'Jain' });
  await book('noHcw', 'Harsh', { doctorName: 'Pillai', campDate: '2027-01-14', startTime: '16:00', endTime: '19:00' });
  // Bookings that came in incomplete, for example by email.
  const plain = { clientId, clientName: 'Intas', campaignType: 'Aleron', campaignName: 'BMD', campAddress: '5 FC Road, Pune', city: 'Pune', campDate: '2027-01-20', startTime: '10:30', endTime: '13:30', isDeleted: false, bulkBooking: true };
  camps.noContact = String((await CampOpsCamp.create({ ...plain, campId: 'IN-1', doctorName: 'Nair', status: 'pending_review', contactPersons: [] }))._id);
  camps.noDate = String((await CampOpsCamp.create({ ...plain, campId: 'IN-2', doctorName: 'Roy', status: 'pending_review', campDateUnconfirmed: true, contactPersons: [{ name: 'Jaya', phone: PEOPLE.Jaya }] }))._id);
  const half = { ...plain, campId: 'IN-3', doctorName: 'Gill', status: 'approved', contactPersons: [{ name: 'Jaya', phone: PEOPLE.Jaya }], lifecycleStage: 'execution', assignmentDecision: 'assign', assignmentStatus: 'Assigned', hcwName: 'Hari', hcwContact: '' };
  camps.noNumber = String((await CampOpsCamp.create(recordHcwAssignment(half, { now: new Date() })))._id);

  await until(11, '11:00');
  for (const key of ['smooth', 'late', 'replaced', 'byTylo', 'byClient', 'two-am', 'two-pm', 'noHcw']) await approve(key);
  for (const [key, name] of [['smooth', 'Asha'], ['late', 'Bina'], ['replaced', 'Chetan'], ['byTylo', 'Ella'], ['byClient', 'Faiz'], ['two-am', 'Gita'], ['two-pm', 'Gita']]) await assign(key, name);
  await until(11, '12:00');
  await close('refused', 'Refused', 'Request Issue', 'short_notice');
  await until(11, '22:30');
  await book('night', 'Jaya', { doctorName: 'Verma', campDate: '2027-01-21' });

  // ── Tuesday 12: the day before ──
  await until(12, '09:00');
  await tap('Chetan', 'campAssigned');
  await until(12, '09:10');
  await assign('replaced', 'Devi');
  await until(12, '09:30');
  await tap('Chetan', 'campAssigned');
  await until(12, '12:00');
  await tap('Gita', 'dayBeforeList2');
  await picks('Gita', last('Gita', 'reply:whichCamp').choices[1]);
  await until(12, '12:20');
  await staff('POST', `/camps/${camps['two-pm']}/hcw-backout/still-coming`);
  await until(12, '15:00');
  await close('byTylo', 'Cancelled by Tylo', 'Resource Issue', 'hcw_unavailability');
  await until(12, '15:10');
  await tap('Sana', 'cancelledByTylo');
  await tap('Sana', 'cancelledByTylo');
  await tap('Ella', 'hcwCancelled');
  await tap('Ella', 'dayBefore');

  // ── Wednesday 13: camp day ──
  await until(13, '09:55');
  await selfieIn('Gita', 'startSoon', '09:55');
  await until(13, '10:20');
  await tap('Bina', 'startSoon');
  await until(13, '10:25');
  await selfieIn('Asha', 'startSoon', '10:25');
  await selfieIn('Devi', 'startSoon', '10:28');
  await tap('Asha', 'startSoon');
  await until(13, '10:55');
  await selfieIn('Bina', 'startSoon', '10:55');
  await until(13, '12:00');
  await submitForm('Gita', 'startSoon', '12:00', 25);
  await close('byClient', 'Cancelled by Client', 'Client Decision', 'client_cancelled');
  await until(13, '13:40');
  await submitForm('Asha', 'dayBefore', '13:35', 42);
  await submitForm('Devi', 'startSoon', '13:35', 30);
  await until(13, '14:55');
  await selfieIn('Gita', 'startSoon', '14:55');
  await until(13, '15:40');
  await tap('Bina', 'formPending');
  await complete('smooth');
  await complete('replaced', { anyEscalation: 'HCW Backout' });
  await until(13, '17:10');
  await submitForm('Gita', 'startSoon', '17:00', 20);
  await complete('two-am');
  await complete('two-pm', { chargeableStatus: 'Partial' });

  // ── Thursday 14 ──
  await until(14, '09:00');
  await assign('noHcw', 'Hari');
  await until(14, '09:40');
  await submitForm('Bina', 'formPending', '13:30', 35);
  await complete('late');
  await until(14, '10:30');
  await rate('Vikram', 'feedbackSmooth', [5, 5, 4, 5, 5], 'Very good camp');
  await until(14, '12:00');
  await rate('Neha', 'feedbackLate', [2, 4, 4, 4, 3], 'Came late');
  await until(14, '14:00');
  await types('Hari', "Sorry sir, I can't come today");
  await until(14, '16:10');
  await close('noHcw', 'Cancelled by Tylo', 'Resource Issue', 'hcw_backout');
  await until(15, '11:00');
  return { log, camps };
}

/** "day time": what each person got, in order. */
const WEEK = {
  '11 10:05': ['Vikram received (smooth)', 'Neha received (late)', 'Rohan received (replaced)', 'Sana received (byTylo)', 'Kiran received (byClient)', 'Farah received (two-am)', 'Gopal received (refused)', 'Farah received (two-pm)', 'Harsh received (noHcw)', 'Jaya received (noNumber)', 'Priya contactMissing (noContact)', 'Priya dateUnread (noDate)', 'Priya detailsMissing (noNumber)'],
  '11 11:05': ['Vikram hcwAssigned (smooth)', 'Asha campAssigned (smooth)', 'Neha hcwAssigned (late)', 'Bina campAssigned (late)', 'Rohan hcwAssigned (replaced)', 'Chetan campAssigned (replaced)', 'Sana hcwAssigned (byTylo)', 'Ella campAssigned (byTylo)', 'Kiran hcwAssigned (byClient)', 'Faiz campAssigned (byClient)', 'Farah hcwAssigned (two-am)', 'Gita campAssigned (two-am)', 'Farah hcwAssigned (two-pm)', 'Gita campAssigned (two-pm)'],
  '11 12:05': ['Gopal cancelledByTylo (refused)'],
  '12 08:00': ['Jaya received (night)'],
  '12 09:00': ['Chetan button', 'Priya urgentAlert (replaced)', 'Chetan reply:cannotAttend', 'Priya cannotAttend (replaced)'],
  '12 09:15': ['Devi campAssigned (replaced)', 'Chetan hcwReleased (replaced)'],
  '12 09:30': ['Chetan button', 'Chetan reply:released'],
  '12 10:00': ['Asha dayBefore (smooth)', 'Bina dayBefore (late)', 'Ella dayBefore (byTylo)', 'Faiz dayBefore (byClient)', 'Gita dayBeforeList2 (two-am)'],
  '12 11:30': ['Vikram hcwDetails (smooth)', 'Neha hcwDetails (late)', 'Rohan hcwDetails (replaced)', 'Sana hcwDetails (byTylo)', 'Kiran hcwDetails (byClient)', 'Farah hcwDetailsList2 (two-am)'],
  '12 12:00': ['Gita button', 'Gita reply:whichCamp', 'Priya waiting', 'Gita interactive', 'Priya urgentAlert (two-pm)', 'Gita reply:cannotAttend', 'Priya cannotAttend (two-pm)'],
  '12 15:05': ['Sana cancelledByTylo (byTylo)', 'Ella hcwCancelled (byTylo)'],
  '12 15:10': ['Sana button', 'Sana reply:asked', 'Priya waiting', 'Sana button', 'Sana reply:askedAlready', 'Ella button', 'Ella reply:asked', 'Priya waiting', 'Ella button', 'Ella reply:cancelled'],
  '13 09:40': ['Gita startSoon (two-am)'],
  '13 10:10': ['Asha startSoon (smooth)', 'Bina startSoon (late)', 'Devi startSoon (replaced)'],
  '13 10:20': ['Bina button', 'Priya urgentAlert (late)', 'Bina reply:runningLate', 'Priya runningLate (late)'],
  '13 10:25': ['Asha button', 'Asha reply:started'],
  '13 10:45': ['Priya urgentAlert (late)', 'Priya noInSelfie (late)'],
  '13 11:30': ['Priya urgentAlert (noHcw)', 'Priya noHcw (noHcw)'],
  '13 12:05': ['Kiran cancelledByClient (byClient)', 'Faiz hcwCancelled (byClient)', 'Priya urgentAlert (byClient)', 'Priya cancelledLate (byClient)'],
  '13 14:40': ['Gita startSoon (two-pm)'],
  '13 15:30': ['Bina formPending (late)'],
  '13 15:40': ['Bina button', 'Bina reply:asked', 'Priya waiting'],
  '13 15:45': ['Priya problemCamp (replaced)'],
  '13 17:15': ['Priya confirmFeedback (two-pm)'],
  '14 09:00': ['Priya notCompleted'],
  '14 09:05': ['Harsh hcwAssigned (noHcw)', 'Hari campAssigned (noHcw)'],
  '14 09:20': ['Harsh hcwDetails (noHcw)'],
  '14 10:00': ['Neha feedbackLate (late)', 'Vikram feedbackSmooth (smooth)', 'Rohan feedbackProblem (replaced)', 'Farah feedbackSmooth (two-am)'],
  '14 12:00': ['Farah feedbackNeutral (two-pm)', 'Priya urgentAlert (late)', 'Priya lowRating (late)', 'Boss urgentAlert (late)', 'Boss lowRating (late)'],
  '14 14:00': ['Hari text', 'Priya urgentAlert (noHcw)', 'Hari reply:cannotAttend', 'Priya cannotAttend (noHcw)'],
  '14 14:15': ['Boss urgentAlert (noHcw)', 'Boss backoutUnsettled (noHcw)'],
  '14 16:15': ['Priya urgentAlert (noHcw)', 'Priya cancelledAfterStart (noHcw)'],
};
/** The doctors each person may read about. */
const DOCTORS = {
  Vikram: ['Rao'], Neha: ['Iyer'], Rohan: ['Shah'], Sana: ['Khan'], Kiran: ['Das'], Farah: ['Bose', 'Sen'], Gopal: ['Jain'], Harsh: ['Pillai'], Jaya: ['Verma', 'Gill'],
  Asha: ['Rao'], Bina: ['Iyer'], Chetan: ['Shah'], Devi: ['Shah'], Ella: ['Khan'], Faiz: ['Das'], Gita: ['Bose', 'Sen'], Hari: ['Pillai'],
};
const CONTACTS = new Set(['Vikram', 'Neha', 'Rohan', 'Sana', 'Kiran', 'Farah', 'Gopal', 'Harsh', 'Jaya']);

test('a made-up week: every message, alert and reply', { timeout: 600_000 }, (t) => bothBackends(t, 'week', async (backend) => {
  const { log } = await week(backend);
  if (process.env.CAMP_ONE_TRANSCRIPT && backend === 'file') fs.writeFileSync(process.env.CAMP_ONE_TRANSCRIPT, JSON.stringify(log.map(({ payload, ...e }) => e), null, 1));

  const kinds = new Set(log.map((e) => e.kind));
  // The larger combined messages are in campOneMessages.test.js.
  assert.deepEqual([...Object.keys(CAMP_ONE_TEMPLATES).filter((kind) => !/List[34]$/.test(kind)), 'urgentAlert', ...Object.keys(REPLIES).map((k) => `reply:${k}`), ...Object.keys(COORDINATOR_ALERTS)]
    // Every form is in by 10 AM the next day this week, and no doctor is booked again; the alert and feedback tests have those.
    .filter((kind) => !kinds.has(kind)), ['formMissing', 'lowRatedDoctor'], 'never happened in this week');

  // Sorted within a moment: the order of camps in one sweep does not matter.
  const got = {};
  for (const e of log) (got[e.time.slice(8).replace('T', ' ')] ||= []).push(`${e.to} ${e.kind}${e.camp ? ` (${e.camp})` : ''}`);
  const sorted = (moments) => Object.fromEntries(Object.entries(moments).map(([when, list]) => [when, [...list].sort()]));
  assert.deepEqual(sorted(got), sorted(WEEK));

  const sent = log.filter((e) => e.what === 'message');
  const seen = new Set();
  for (const e of sent) {
    const what = `${e.time} ${e.to} ${e.kind}`;
    assert.doesNotMatch(e.text, /\{\{|undefined|null|NaN|\[object| {2}|Dr\. Dr|Not given|Internal note/i, what);
    assert.ok(e.text.length <= 1024, what);
    const once = `${e.to}|${e.kind}|${e.camp}`;
    if (!e.kind.startsWith('reply:') && e.to !== 'Priya') assert.equal(seen.has(once), false, `${what} twice`);
    seen.add(once);
    if (e.kind.startsWith('reply:')) continue;

    const hour = Number(e.time.slice(11, 13));
    const greeting = hour < 12 ? 'Good Morning' : hour < 17 ? 'Good Afternoon' : 'Good Evening';
    assert.match(e.text, new RegExp(`^${greeting}, ${e.to}\\b.*!\n`), what);
    assert.ok(e.text.endsWith('– Zen, your Tylo Assistant'), what);
    assert.equal(Boolean(e.link), Boolean(DOC.get(e.payload.template.name).link), what);
    for (const component of e.payload.template.components || []) {
      for (const p of component.parameters || []) if (p.type === 'text') assert.match(p.text, /^\S(?:[^\n\t]*\S)?$/, `${what}: a value Meta refuses`);
    }
    if (e.kind !== 'urgentAlert') {
      const doctors = [...e.text.matchAll(/Dr\. (\w+)/g)].map((m) => m[1]);
      assert.ok(doctors.length && doctors.every((name) => DOCTORS[e.to].includes(name)), `${what}: ${doctors}`);
      assert.ok(CONTACTS.has(e.to) ? hour >= 8 && hour < 21 : hour >= 6 && hour < 22, what);
    }
  }
  assert.match(log.find((e) => e.kind === 'dateUnread').text, /\nDr\. Roy, Date to be confirmed, /, 'not the guessed date');
  const text = (to, kind) => sent.find((e) => e.to === to && e.kind === kind).text;
  assert.match(text('Rohan', 'hcwDetails'), /\*HCW Name:\* Devi\n\*HCW Number:\* 9811100004\n/, 'the new HCW, not the one who backed out');
  assert.match(text('Farah', 'hcwDetailsList2'), /\*Camp 1\*\n\*Doctor:\* Dr\. Bose\n\*Camp Time:\* 10:00 AM – 12:00 PM\n\*Location:\* Pune\n\*HCW Name:\* Gita\n\*HCW Number:\* 9811100007\n[\s\S]*\*Camp 2\*\n\*Doctor:\* Dr\. Sen\n/);
  assert.match(text('Gopal', 'cancelledByTylo'), /\*Reason:\* Request Issue\n/);
  assert.match(text('Sana', 'cancelledByTylo'), /\*Reason:\* Resource Issue\n/);
  assert.match(text('Vikram', 'feedbackSmooth'), /and 42 people were screened/);
  assert.match(text('Neha', 'feedbackLate'), /reached 25 minutes late/);
  assert.match(text('Harsh', 'hcwAssigned'), /contact number with you shortly\./);
}));
