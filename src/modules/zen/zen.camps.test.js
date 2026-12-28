/** Camp intelligence in Zen: staff answers, the opening brief, and what a client may see. */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';
import { env } from '../../config/env.js';
import { errorHandler } from '../../middleware/error.js';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { CampOpsCamp, CampOpsClientMaster } from '../campOps/campOps.model.js';
import { ClientOneAccess, ClientOneMember } from '../clientOne/clientOne.model.js';
import { signClientOneSession } from '../clientOne/clientOne.service.js';
import { User } from '../users/user.model.js';
import { WeatherForecast } from '../weather/weatherCache.js';
import { planZenSkills, runZenSkill } from './skills/index.js';
import { staffCampBrief } from './zen.brief.js';
import { answerClientQuestion, clientCampBrief } from './zen.client.js';
import { clearNameIndex } from './zen.mask.js';
import zenRoutes from './zen.routes.js';

const NOW = new Date('2026-12-24T10:45:00+05:30');
const ALL = new Set(['*']);
const SPOC = '9000000441';
let dir;
let admin;
let coordinator;
let master;
let access;
const members = {};
const saved = { ai: env.zenAiEnabled, gemini: env.geminiApiKey, openai: env.openaiApiKey, provider: env.zenProvider, fetch: globalThis.fetch };

const camp = (campId, over = {}) => CampOpsCamp.create({
  campId, clientId: 'c1', clientName: 'Demo Pharma', campaignType: 'Bone Health', campaignName: 'BMD', city: 'Pune', state: 'Maharashtra',
  campDate: '2026-12-24', startTime: '10:00', status: 'approved', lifecycleStage: 'execution', assignmentStatus: 'Assigned', hcwName: 'asha patil',
  hcwContact: '9000000001', isDeleted: false, remarks: 'internal remark', chargeableStatus: 'Non-Chargeable', latitude: 18.52, longitude: 73.85, ...over,
});

test.before(async () => {
  mock.timers.enable({ apis: ['Date'], now: NOW.getTime() });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-camps-'));
  configurePersistence({ backend: 'file', dataDirectory: dir });
  await hydratePersistence();
  admin = await User.create({ email: 'admin@tylo.test', fullName: 'Admin', systemRole: 'Super Admin', isActive: true });
  coordinator = await User.create({ email: 'coord@tylo.test', fullName: 'Coord', systemRole: 'User', isActive: true, grantedPermissions: ['camps:read'] });
  master = await CampOpsClientMaster.create({
    clientId: 'c1', clientName: 'Demo Pharma', programName: 'Bone Health', campName: 'BMD', isActive: true, isDeleted: false,
    spocName: 'Test Spoc', spocNumber: SPOC, assignedUserEmails: ['coord@tylo.test'],
  });
  access = await ClientOneAccess.create({ clientMasterId: master._id, clientId: 'c1', clientName: 'Demo Pharma', programName: 'Bone Health', campName: 'BMD', accessId: 'A1', isActive: true });
  const member = (key, over) => ClientOneMember.create({ clientMasterId: master._id, clientId: 'c1', accessId: 'A1', fullName: `Test ${key}`, status: 'active', ...over }).then((m) => { members[key] = m; });
  await member('ho', { level: 'zonal' });
  await member('nagpur', { level: 'territory', locations: ['Nagpur'] });
  await member('newcomer', { level: 'zonal', mustChangePassword: true });

  await camp('BMD-1', { doctorName: 'Rao', inTime: '10:02', executorGps: { capturedAt: '2026-12-24T04:32:00.000Z', withinRadius: true, distanceMeters: 30 } });
  await camp('BMD-2', { doctorName: 'Mehta', city: 'Nagpur' });
  await camp('BMD-3', { doctorName: 'Kulkarni', campDate: '2026-12-25', hcwName: '', assignmentStatus: 'Pending', lifecycleStage: 'assignment' });
  await camp('BMD-4', { doctorName: 'Joshi', campDate: '2026-12-26' });
  await camp('BMD-5', { doctorName: 'Iyer', campDate: '2026-12-10', status: 'executed', inTime: '10:00', actualPatients: 30 });
  await camp('BMD-6', { doctorName: 'Desai', campDate: '2026-12-22' });
  await camp('BMD-7', { doctorName: 'Shah', campDate: '2026-11-10', status: 'executed', inTime: '10:00', actualPatients: 25 });
  await camp('BMD-8', { doctorName: 'Bose', campDate: '2026-12-26', status: 'pending_review', requestReviewStatus: 'information_requested', hcwName: '', assignmentStatus: '' });
  await camp('SEC-1', { doctorName: 'Secret', clientId: 'c2', clientName: 'Other Pharma', campaignType: 'Heart', hcwName: 'Hidden Person' });
  await camp('SEC-2', { doctorName: 'Secret', campaignType: 'Another Division', campDate: '2026-12-10', status: 'executed', actualPatients: 999 });
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, time: `2026-12-26 ${String(hour).padStart(2, '0')}:00`, tempC: 25, precipMm: 9, chanceOfRain: 95, condition: { code: 1195, text: 'Heavy rain' } }));
  await WeatherForecast.create({ _id: 'geo_18.52_73.85', fetchedAt: NOW.toISOString(), expiresAt: NOW.toISOString(), forecast: { days: [{ date: '2026-12-26', totalPrecipMm: 70, hours }], alerts: [] } });
});

test.after(() => {
  Object.assign(env, { zenAiEnabled: saved.ai, geminiApiKey: saved.gemini, openaiApiKey: saved.openai, zenProvider: saved.provider });
  globalThis.fetch = saved.fetch;
  mock.timers.reset();
  clearNameIndex();
  clearPersistenceCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

const plan = (q) => planZenSkills(q).serverOnly;
const ask = async (q, user = admin) => {
  const found = plan(q);
  assert.ok(found, `no skill for: ${q}`);
  return { id: found.skill.id, ...(await runZenSkill(found, { user, permissions: ALL, now: NOW })) };
};
const titles = (r) => (r.card?.items || []).map((i) => i.title);
const client = (question, key = 'ho', over = {}) => answerClientQuestion({ question, session: { access: { ...access.toObject(), ...over }, member: key ? members[key] : null }, now: NOW });

test('questions reach camp intelligence, and other modules keep their own', () => {
  const cases = [
    ['What needs attention?', 'camp_attention'], ['Which camps need attention tomorrow?', 'camp_attention'], ['Any camps at risk in Pune?', 'camp_attention'],
    ['Which camps have rain tomorrow?', 'camp_attention'], ['Any problems with today’s camps?', 'camp_attention'],
    ['Show today’s camps live', 'camp_live'], ['Which HCWs have not reached yet?', 'camp_live'], ['How many HCWs have arrived?', 'camp_live'],
    ['How are our camps doing this month?', 'camp_insights'], ['Compare camps this month and last month', 'camp_insights'], ['Camp insights for Pune', 'camp_insights'],
    ['Which camps are unassigned this month?', 'camp_search'], ['What is the status of camp BMD-2?', 'camp_lookup'],
  ];
  for (const [q, id] of cases) assert.equal(plan(q)?.skill.id, id, q);
  for (const q of ['Any goods issues today?', 'Which payouts need attention?', 'How do I fix a camp problem?', 'Compare camps in Pune and Nagpur', 'Has the stock arrived?', 'How many camps were cancelled last month?']) {
    assert.doesNotMatch(plan(q)?.skill.id || '', /camp_(attention|live|insights)/, q);
  }
});

test('team: what needs attention, with the reason, next step and a link', async () => {
  const r = await ask('What needs attention?');
  assert.deepEqual(titles(r), ['Camp BMD-2', 'Camp SEC-1', 'Camp BMD-3', 'Camp BMD-4', 'Camp BMD-8']);
  assert.match(r.text, /^6 camps need attention, 3 urgent/);
  assert.equal(r.card.more, 1);
  const [first] = r.card.items;
  assert.equal(first.badge.text, 'Urgent');
  assert.equal(first.to, '/camp-one/manage?findCampId=BMD-2');
  assert.equal(first.fields.find((f) => f.label === 'Do next').value, 'Call the HCW, then update the client');
  assert.deepEqual(titles(await ask('Which camps need attention tomorrow?')), ['Camp BMD-3']);
  assert.deepEqual(titles(await ask('Any camps at risk in Nagpur?')), ['Camp BMD-2']);
  const rain = await ask('Which camps have weather risk?');
  assert.deepEqual(titles(rain), ['Camp BMD-4']);
  assert.match(rain.card.items[0].fields[0].value, /Heavy rain expected in 2 days/);
  assert.doesNotMatch(JSON.stringify(r), /9000000001|internal remark/);
});

test('team: live view, results and one camp', async () => {
  const live = await ask('Show today’s camps live');
  assert.match(live.text, /Today at 10:45 AM: 3 camps, HCW reached at 1/);
  assert.deepEqual(titles(await ask('Who has not reached yet?')), ['Camp BMD-2', 'Camp SEC-1']);
  const month = await ask('How are our camps doing this month?');
  assert.match(month.text, /01-12-2026 to 24-12-2026, compared with 01-11-2026 to 24-11-2026/);
  assert.match(month.text, /Completed: 2 of 3 camps \(67%\), was 1 of 1 \(100%\)/);
  assert.match(month.text, /1 camp is over but not marked executed/);
  assert.match((await ask('What is the status of camp BMD-3?')).text, /no HCW is assigned\. Do next: Assign an HCW\./);
});

/** Everything in an answer except record ids, which are random and may contain any digits. */
const shown = (answer) => JSON.stringify(answer).replace(/[0-9a-f]{24}/g, 'ID');

test('team: a coordinator sees only their own programmes, and no one without camp access sees any', async () => {
  for (const q of ['What needs attention?', 'Show today’s camps live', 'How are our camps doing this month?']) {
    assert.doesNotMatch(shown(await ask(q, coordinator)), /SEC-|Hidden Person|999|1,029/, q);
  }
  const brief = await staffCampBrief({ user: coordinator, now: NOW });
  assert.deepEqual(brief.tiles.map((t) => [t.key, t.value]), [['today', 2], ['reached', 1], ['attention', 5], ['tomorrow', 1]]);
  assert.equal(brief.top[0].title, 'Camp BMD-2, Nagpur');
  assert.equal((await staffCampBrief({ user: admin, now: NOW })).tiles[0].value, 3);
  assert.equal(await staffCampBrief({ user: { email: 'x@y.z' }, now: NOW }), null);
  // Every tile opens an answer
  for (const item of [...brief.tiles, ...brief.top]) assert.ok(plan(item.ask), item.ask);
});

test('client: sees only their own programme and area, in plain words', async () => {
  const attention = await client('Which camps need attention?');
  assert.deepEqual(titles(attention), ['Dr. Mehta', 'Dr. Kulkarni', 'Dr. Joshi', 'Dr. Bose']);
  assert.equal(attention.card.items[0].to, undefined, 'no staff links');
  assert.match((await client('How are our camps doing this month?')).text, /People screened: 30, up from 25/);
  assert.deepEqual(titles(await client('Show my camps tomorrow')), ['Dr. Kulkarni']);
  assert.deepEqual(titles(await client('Dr Rao')), ['Dr. Rao']);
  assert.deepEqual(titles(await client('status of camp BMD-5')), ['Dr. Iyer']);
  assert.match((await client('Show completed camps this month')).text, /1 camp completed/);

  // A field person limited to Nagpur
  assert.match((await client('Show today’s camps live', 'nagpur')).text, /1 camp, HCW reached at 0/);
  assert.match((await client('status of camp BMD-1', 'nagpur')).text, /couldn’t find camp/);
  assert.match((await client('status of camp SEC-1')).text, /couldn’t find camp/);

  const everything = shown(await Promise.all([
    'Which camps need attention?', 'Show today’s camps live', 'How are our camps doing this month?', 'Show all camps this month', 'Show camps for Other Pharma', 'Dr Secret', 'status of camp BMD-6',
  ].map((q) => client(q))));
  assert.doesNotMatch(everything, /SEC-|Hidden Person|999|9000000001|internal remark|chargeable|marked executed|camp-one|manager/i);
});

test('client: section switches are respected, and page help still goes to the guides', async () => {
  const off = (features) => ({ features: { ...(access.features || {}), ...features } });
  assert.match((await client('Show my camps', 'ho', off({ campTracker: false }))).text, /does not include/);
  assert.match((await client('Camp summary this month', 'ho', off({ dashboard: false }))).text, /does not include/);
  const noInsights = await client('Which camps need attention?', 'ho', off({ clinicInsights: false }));
  assert.ok(!titles(noInsights).includes('Dr. Mehta'), 'check-in is part of Clinic Insights');
  for (const q of ['How do I export my camps?', 'Where are my invoices?', 'What is in each section?', 'I forgot my PIN', 'thanks', 'Book a camp']) assert.equal(await client(q), null, q);
  assert.equal(await clientCampBrief({ session: { access: { ...access.toObject(), ...off({ campTracker: false }) }, member: members.ho }, now: NOW }), null);
  const brief = await clientCampBrief({ session: { access, member: members.ho }, now: NOW });
  assert.deepEqual(brief.tiles.map((t) => [t.key, t.value]), [['today', 2], ['reached', 1], ['attention', 4], ['month', 1]]);
  for (const item of [...brief.tiles, ...brief.top]) assert.ok(await client(item.ask), item.ask);
});

function call(method, url, pass, body) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/zen', zenRoutes);
  app.use(errorHandler);
  return new Promise((resolve, reject) => {
    const server = http.createServer(app).listen(0, '127.0.0.1', () => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: `/api/v1/zen${url}`, method, headers: { connection: 'close', 'content-type': 'application/json', ...(pass ? { 'x-zen-pass': pass } : {}) } }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, text }); });
      });
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  });
}

test('client: the web address needs a valid sign-in, and camp details never reach the AI', async () => {
  Object.assign(env, { zenAiEnabled: true, geminiApiKey: 'k', openaiApiKey: '', zenProvider: 'gemini' });
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(init.body);
    const event = { candidates: [{ content: { parts: [{ text: 'Open Camps and use Export.' }] } }] };
    return new Response(`data: ${JSON.stringify(event)}\r\n\r\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const { token } = signClientOneSession(access, { master, member: members.ho });
  assert.ok(token);
  const pass = `client-one ${token}`;
  const ends = (r) => JSON.parse(r.text.trim().split('\n').at(-1));

  assert.equal((await call('GET', '/guest/brief', '')).status, 401);
  assert.equal((await call('GET', '/guest/brief', 'client-one forged')).status, 401);
  assert.equal((await call('GET', '/brief', pass)).status, 401, 'a client session is not a staff sign-in');
  assert.equal(JSON.parse((await call('GET', '/guest/brief', pass)).text).data.tiles[0].value, 2);

  const answer = ends(await call('POST', '/guest/chat', pass, { messages: [{ role: 'user', content: 'Which camps need attention?' }] }));
  assert.equal(answer.source, 'data');
  assert.equal(sent.length, 0, 'no AI for camp answers');

  await call('POST', '/guest/chat', pass, { messages: [
    { role: 'user', content: 'Show Dr Mehta' }, { role: 'assistant', content: 'Dr. Mehta, Nagpur, BMD-2' }, { role: 'user', content: 'How do I export camps for Dr. Mehta?' },
  ] });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /Mehta|BMD-2/, 'earlier answers and names are left out');

  const fresh = signClientOneSession(access, { master, member: members.newcomer }).token;
  assert.equal(JSON.parse((await call('GET', '/guest/brief', `client-one ${fresh}`)).text).data, null, 'nothing before the first password is changed');
});
