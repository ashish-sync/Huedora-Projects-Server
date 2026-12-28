import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

// Before anything reads the settings: a temporary folder, and never the real file storage.
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-camp-files-'));
Object.assign(process.env, { UPLOADS_DIR: uploads, R2_ENABLED: 'false', R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '', R2_BUCKET: '' });

const { default: sharp } = await import('sharp');
const { bothBackends, freshWorld, inboundText, metaPayload, stopBackends, SYSTEM_ACTOR, userActor } = await import('../whatsapp/testing/harness.js');
const { env } = await import('../../config/env.js');
const { CampOpsCamp, CampOpsClientMaster } = await import('../campOps/campOps.model.js');
const { ClientOneAccess } = await import('../clientOne/clientOne.model.js');
const { sendMessage } = await import('../whatsapp/engine/messagingEngine.js');
const { dispatchDue } = await import('../whatsapp/engine/dispatcher.js');
const { createMetaCloudClient } = await import('../whatsapp/provider/metaCloudClient.js');
const { persistWebhookEvent, processWebhookEventById } = await import('../whatsapp/webhook/webhook.service.js');
const { findMany } = await import('../whatsapp/whatsapp.atomic.js');
const { updateSettings } = await import('../whatsapp/whatsapp.model.js');
const { askedFiles, campFiles } = await import('./zen.campFiles.js');

const START = Date.parse('2027-01-12T15:30:00+05:30');
const SPOC = '9820000002';
const PDF = Buffer.from('%PDF-1.4 demo');
mock.timers.enable({ apis: ['Date'], now: START });
test.before(async () => {
  env.zenWhatsAppEnabled = true;
  fs.mkdirSync(path.join(uploads, 'camp-ops'), { recursive: true });
  const photo = await sharp({ create: { width: 2600, height: 1200, channels: 3, background: '#336699' } })
    .withExif({ IFD3: { GPSLatitudeRef: 'N' } }).webp().toBuffer();
  for (const name of ['1__RAOGS.webp', '1__RAOGO.webp', '1__RAOPF.webp', '3__SHAHGS.webp']) fs.writeFileSync(path.join(uploads, 'camp-ops', name), photo);
  for (const name of ['1__RAODF.pdf', '1__RAODF-2.pdf']) fs.writeFileSync(path.join(uploads, 'camp-ops', name), PDF);
});
test.after(async () => {
  env.zenWhatsAppEnabled = false;
  mock.timers.reset();
  await stopBackends();
  fs.rmSync(uploads, { recursive: true, force: true });
});

const doc = (docType, storedName) => ({ docType, storedName, fileName: storedName.split('__')[1], url: `/uploads/camp-ops/${storedName}`, uploadedAt: `2027-01-12T05:00:0${storedName.length % 10}.000Z` });
const camp = (over) => CampOpsCamp.create({
  clientId: 'c1', clientName: 'Demo Pharma', campaignType: 'Bone Health', campaignName: 'BMD', city: 'Pune', state: 'Maharashtra',
  campDate: '2027-01-12', startTime: '10:00', status: 'approved', lifecycleStage: 'execution', assignmentStatus: 'Assigned',
  assignmentDecision: 'assign', isDeleted: false, hcwName: 'Asha', hcwContact: '9000000001', ...over,
});

let clock;
let n = 0;
async function world(backend = 'file', { features } = {}) {
  clock = START;
  mock.timers.setTime(clock);
  const { provider } = await freshWorld(backend);
  const master = await CampOpsClientMaster.create({
    clientId: 'c1', clientName: 'Demo Pharma', programName: 'Bone Health', campName: 'BMD', isActive: true, isDeleted: false, spocName: 'Meera Nair', spocNumber: SPOC,
  });
  if (features) {
    await ClientOneAccess.create({
      clientMasterId: master._id, clientId: 'c1', clientName: 'Demo Pharma', programName: 'Bone Health', campName: 'BMD', accessId: 'A1', isActive: true, features,
    });
  }
  const rao = await camp({
    campId: 'BMD-0101', doctorName: 'Rao', inTimeSelfieUrl: '/uploads/camp-ops/1__RAOGS.webp',
    executionDocuments: [
      doc('gps_selfie', '1__RAOGS.webp'), doc('gps_selfie_out', '1__RAOGO.webp'), doc('doctor_form', '1__RAODF.pdf'), doc('doctor_form', '1__RAODF-2.pdf'),
      doc('patient_form', '1__RAOPF.webp'), doc('other', '1__RAOOT.pdf'),
    ],
  });
  await camp({ campId: 'BMD-0102', doctorName: 'Mehta', campDate: '2027-01-11' });
  await camp({ campId: 'BMD-0103', doctorName: 'Shah', campDate: '2027-01-10', executionDocuments: [doc('gps_selfie', '3__SHAHGS.webp'), doc('doctor_form', '3__MISSING.pdf')] });
  const secret = await camp({ campId: 'OTH-0001', doctorName: 'Secret', clientId: 'c2', clientName: 'Other Pharma', executionDocuments: [doc('gps_selfie', '1__RAOGS.webp')] });
  /** What reached the person: text of each message, and the file it carried. */
  const say = async (text, choice = null) => {
    clock += 60_000;
    mock.timers.setTime(clock);
    n += 1;
    const tapped = choice && { type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: choice, title: text } } };
    const payload = metaPayload({ messages: [{ ...inboundText({ from: `91${SPOC}`, id: `wamid.F${n}`, text, ts: Math.floor(clock / 1000) }), ...tapped }] });
    const { id } = await persistWebhookEvent(Buffer.from(JSON.stringify(payload)), payload);
    const before = provider.sent.length;
    await processWebhookEventById(id);
    await dispatchDue();
    return provider.sent.slice(before).map(({ payload: p }) => ({
      type: p.type, text: p.text?.body || p.interactive?.body.text || p[p.type]?.caption, mediaId: p[p.type]?.id, filename: p.document?.filename,
      options: p.interactive?.action.buttons?.map((b) => b.reply) || p.interactive?.action.sections?.flatMap((s) => s.rows) || [], raw: p,
    }));
  };
  return { provider, rao, secret, say };
}
const labels = (sent) => sent.map((m) => m.text.split('\n')[0]);

test('a client opens a camp and gets its photos and forms', (t) => bothBackends(t, 'files', async (backend) => {
  const { provider, say } = await world(backend);
  const [card] = await say('Dr Rao');
  assert.deepEqual(card.options.map((o) => o.title), ['Photos and forms', 'My camps', 'Ask coordinator']);

  const [menu] = await say('Photos and forms', card.options[0].id);
  assert.equal(menu.text, '*Dr. Rao*, Tuesday, 12-01-2027\n\n*Ready:* In Selfie, Out Selfie, Doctor Form (DF)');
  assert.deepEqual(menu.options.map((o) => o.title), ['In Selfie', 'Out Selfie', 'Doctor Form (DF)', 'All of these']);

  const [selfie, ...none] = await say('In Selfie', menu.options[0].id);
  assert.equal(none.length, 0);
  assert.deepEqual([selfie.type, selfie.mediaId, selfie.text], ['image', 'MOCKMEDIA1', '*In Selfie*\nDr. Rao, Tuesday, 12-01-2027\nCamp ID: BMD-0101']);
  assert.equal(selfie.raw.upload, undefined, 'our own file path never goes to Meta');
  const meta = await sharp(provider.uploads[0].data).metadata();
  assert.deepEqual([provider.uploads[0].mimeType, meta.format, meta.width, meta.exif], ['image/jpeg', 'jpeg', 2048, undefined]);

  const forms = await say('DF bhejo');
  assert.deepEqual(forms.map((m) => [m.type, m.filename, m.text.split('\n')[0]]), [
    ['document', 'RAODF.pdf', '*Doctor Form (DF) 1 of 2*'], ['document', 'RAODF-2.pdf', '*Doctor Form (DF) 2 of 2*'],
  ]);
  assert.ok(provider.uploads.at(-1).data.equals(PDF));
  assert.equal((await say('All of these', menu.options[3].id)).length, 4);

  const { data } = await findMany('whatsapp_messages', { sourceModule: 'zen', type: 'image' }, { limit: 10 });
  assert.deepEqual(data[0].file.name && data[0].providerPayload, undefined);
}));

test('Patient Forms need an admin to allow them, however they are asked for', async () => {
  const { provider, rao, say } = await world();
  for (const [text, choice] of [['PF Dr Rao'], ['patient form of BMD-0101'], ['Patient Form (PF)', `zen:files:pf:${rao._id}`]]) {
    const sent = await say(text, choice);
    assert.equal(sent.length, 1, text);
    assert.match(sent[0].text, /^Patient Forms have patients' personal details, so I cannot send them here/);
  }
  const all = await say('all files of Dr Rao');
  assert.deepEqual(labels(all).filter((l) => /Patient/.test(l)), []);
  assert.match(all.at(-1).text, /Patient Forms have/);
  assert.ok(!provider.sent.some(({ payload }) => /Patient Form \(PF\)/.test(JSON.stringify(payload))));

  await updateSettings({ patientFormsAllowed: true });
  assert.deepEqual(labels(await say('PF Dr Rao')), ['*Patient Form (PF)*']);
});

test('missing files, other clients and switched-off programmes', async () => {
  const { secret, say } = await world();
  // Nothing uploaded yet
  assert.match((await say('Dr Mehta selfie'))[0].text, /\*Dr\. Mehta\*, Monday, 11-01-2027\n\n\*Not received yet:\* In Selfie, Out Selfie$/);
  assert.ok(!(await say('Dr Mehta'))[0].options.some((o) => o.title === 'Photos and forms'));
  // One file is there, one is gone from storage
  const shah = await say('send all files of Dr Shah');
  assert.deepEqual(shah.map((m) => m.type), ['image', 'interactive']);
  assert.match(shah[1].text, /Not received yet:\* Out Selfie\nI could not open one file\. Your Tylo coordinator can share it\./);
  // Another client's camp
  for (const [text, choice] of [['selfie Dr Secret'], ['In Selfie', `zen:files:in:${secret._id}`]]) {
    const sent = await say(text, choice);
    assert.ok(sent.every((m) => m.type !== 'image' && !/Secret/.test(m.text)), text);
  }
  assert.match((await say('is the selfie of Dr Rao received'))[0].text, /^\*Dr\. Rao\*, [\s\S]*GPS selfie was received/);

  const off = await world('file', { features: { clinicInsights: false } });
  assert.ok(!(await off.say('Dr Rao'))[0].options.some((o) => o.title === 'Photos and forms'));
  const refused = await off.say('In Selfie', `zen:files:in:${off.rao._id}`);
  assert.deepEqual(refused.map((m) => m.type), ['interactive']);
  assert.match(refused[0].text, /not switched on for your programme/);
});

test('asked without a camp, Zen asks which one and then sends it', async () => {
  const { say } = await world();
  await camp({ campId: 'BMD-0104', doctorName: 'Iyer' }); // a second camp today, with no files yet
  assert.match((await say('PF'))[0].text, /^Patient Forms have/);
  const [list] = await say('selfie bhejo');
  assert.match(list.text, /^\*Which Camp\?\*\n1\. Today, 10:00 AM, Dr\. Rao, Pune\n2\. Sun, 10-01-2027, 10:00 AM, Dr\. Shah, Pune\n\n/);
  assert.deepEqual(labels(await say('1')), ['*In Selfie*', '*Out Selfie*']);
  // The number is not taken as another file request afterwards
  assert.deepEqual(labels(await say('out selfie')), ['*Out Selfie*']);
});

test('a failed upload is tried again and never leaves a half-sent message', async () => {
  const { provider, say } = await world();
  provider.failNext({ op: 'uploadMedia', kind: 'ambiguous', code: 'TIMEOUT' });
  assert.deepEqual(await say('in selfie dr rao'), []);
  const { data: [waiting] } = await findMany('whatsapp_messages', { type: 'image' }, { limit: 5 });
  assert.equal(waiting.status, 'queued');
  mock.timers.setTime(clock += 60_000);
  await dispatchDue();
  assert.equal(provider.sent.at(-1).payload.type, 'image');
});

test('only Tylo One itself can send files, and only from the camp folder', async () => {
  await world();
  const request = { idempotencyKey: 'k1', to: { phone: SPOC }, type: 'file', file: { key: 'camp-ops/1__RAOGS.webp', name: 'a.webp' } };
  await assert.rejects(sendMessage({ ...request, actor: userActor() }), /type must be/);
  await assert.rejects(sendMessage({ ...request, actor: SYSTEM_ACTOR, file: { key: 'camp-ops/run.exe', name: 'run.exe' } }), /does not accept/);
  for (const url of ['/uploads/contacts/pan.pdf', '/uploads/camp-ops/../contacts/pan.pdf', 'https://example.com/a.jpg', '']) {
    assert.deepEqual(campFiles({ inTimeSelfieUrl: url, executionDocuments: [{ docType: 'doctor_form', url }] }), [], url);
  }
});

test('files are uploaded to Meta as a form, with our key only in the header', async () => {
  let call;
  const client = createMetaCloudClient({ accessToken: 'secret-key', phoneNumberId: '55', fetch: async (url, options) => { call = { url, ...options }; return Response.json({ id: 'M1' }); } });
  assert.equal(await client.uploadMedia({ data: PDF, mimeType: 'application/pdf', name: 'RAODF.pdf' }), 'M1');
  assert.match(call.url, /\/55\/media$/);
  assert.equal(call.headers['Content-Type'], undefined);
  assert.deepEqual([call.body.get('messaging_product'), call.body.get('type'), call.body.get('file').name, call.body.get('file').size], ['whatsapp', 'application/pdf', 'RAODF.pdf', PDF.length]);
});

test('which file someone means', () => {
  const kinds = (q) => { const a = askedFiles(q); return a && `${a.kinds.join('+')}${a.menu ? '?' : ''}`; };
  for (const [question, expected] of [
    ['in selfie', 'in'], ['out selfie bhejo', 'out'], ['selfie', 'in+out'], ['send photo of dr rao', 'in+out'], ['df and pf', 'df+pf'],
    ['doctor form 15 jan', 'df'], ['forms', 'df+pf'], ['all files', 'in+out+df+pf'], ['documents', '?'], ['df aaya kya', 'df?'],
    ['selfie aaya kya', null], ['hcw kaun hai', null], ['dr mehta', null], ['patients kitne aaye', null], ['kal', null],
  ]) assert.equal(kinds(question), expected, question);
});
