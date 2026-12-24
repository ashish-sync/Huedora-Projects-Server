import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { readMessages, toMetaTemplate } from '../../../scripts/submit-whatsapp-templates.mjs';
import { freshWorld } from '../whatsapp/testing/harness.js';
import { setWhatsAppProviderForTests } from '../whatsapp/provider/index.js';
import { createMockProvider } from '../whatsapp/provider/mockProvider.js';
import { syncTemplates } from '../whatsapp/templates.service.js';
import { updateSettings } from '../whatsapp/whatsapp.model.js';
import { findMany } from '../whatsapp/whatsapp.atomic.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { errorHandler } from '../../middleware/error.js';
import { User } from '../users/user.model.js';
import { Agreement } from './agreement.model.js';
import { DOCUMENT_WHATSAPP_TEMPLATE, whatsappAgreementDocument } from './agreementWhatsApp.js';

const DOC = readMessages(fs.readFileSync(new URL('../../../docs/whatsapp-centre/04-messages-for-approval.md', import.meta.url), 'utf8'));
let server;
let call;

async function world({ status = 'APPROVED' } = {}) {
  await freshWorld('file', { sync: false });
  setWhatsAppProviderForTests(createMockProvider({
    templates: [{
      ...toMetaTemplate(DOC.find((m) => m.name === DOCUMENT_WHATSAPP_TEMPLATE.name), primaryClientOrigin()), id: 'document', status,
    }],
  }));
  await syncTemplates();
  const user = await User.create({
    email: 'admin@example.test', fullName: 'Admin', isActive: true, tokenVersion: 0, roleIds: [],
    systemRole: 'Super Admin', grantedPermissions: ['*'], passwordChangedAt: new Date().toISOString(),
  });
  const token = jwt.sign({ sub: String(user._id), email: user.email, tv: 0 }, env.jwtAccessSecret, { expiresIn: '5m' });
  call = async (path, body = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
}
const messages = async () => (await findMany('whatsapp_messages', {}, { limit: 50 })).data;
const draft = async (extra = {}) => (await call('/', {
  partyName: 'Asha', partyMobile: '9833300000', type: 'TYLO_TRAINING_CERTIFICATE', title: 'Certificate',
  bodyHtml: '<p>x</p>', signingType: 'NON_SIGNING', ...extra,
})).body.data;

test.before(async () => {
  const { default: routes } = await import('./agreement.routes.js');
  const app = express();
  app.use(express.json());
  app.use(routes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
test.after(() => server.close());

test('a document with WhatsApp ticked goes out once a day, with its link', async () => {
  await world();
  const doc = await draft({ deliverWhatsApp: 'true' });
  assert.deepEqual(doc.deliveryChannels, { email: false, whatsapp: true });
  assert.equal((await messages()).length, 0, 'nothing goes out before Send');

  const sent = await call(`/${doc._id}/send`);
  assert.equal(sent.body.data.whatsappDelivery.ok, true, JSON.stringify(sent.body));
  const [message] = await messages();
  assert.equal(message.template.name, 'document_update');
  assert.deepEqual(message.template.params, ['Training Certificate', doc.agreementNumber]);
  assert.match(JSON.stringify(message.providerPayload), new RegExp(sent.body.data.recipientShortCode));

  const again = await call(`/${doc._id}/whatsapp`);
  assert.equal(again.status, 400);
  assert.match(JSON.stringify(again.body), /already sent to this person today/);
  assert.equal((await messages()).length, 1);
  assert.equal((await Agreement.findOne({ _id: doc._id })).deliveryStatus.whatsapp, 'QUEUED');
});

test('the choice at Send wins, and a document to sign uses the same message', async () => {
  await world();
  const quiet = await draft({ deliverWhatsApp: 'true' });
  assert.equal((await call(`/${quiet._id}/send`, { whatsapp: false })).body.data.whatsappDelivery, null);
  assert.equal((await messages()).length, 0);

  const result = await whatsappAgreementDocument({
    agreement: { _id: 'a1', status: 'PARTIALLY_SIGNED', signingType: 'SIGNING', type: 'LEASE', agreementNumber: 'AGR-000009', partyMobile: '9833300000', recipientShortCode: 'abc123' },
  });
  assert.equal(result.ok, true);
  const [message] = await messages();
  assert.equal(message.template.name, 'document_update');
  assert.deepEqual(message.template.params, ['Lease', 'AGR-000009']);
});

test('an email address does not cause an email when Email is not ticked', async () => {
  await world();
  const doc = await draft({ partyEmail: 'asha@example.test', deliverEmail: 'false', deliverWhatsApp: 'true' });
  const sent = await call(`/${doc._id}/send`);
  assert.equal(sent.body.data.emailDelivery, null);
  assert.equal(sent.body.data.whatsappDelivery.ok, true);
});

test('says why when WhatsApp cannot send; the document itself is still sent', async () => {
  await world({ status: 'PENDING' });
  const waiting = await draft({ deliverWhatsApp: 'true' });
  const sent = await call(`/${waiting._id}/send`);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.data.status, 'SENT');
  assert.equal(sent.body.data.whatsappDelivery.reason, 'not_ready');

  await world();
  await updateSettings({ enabled: false });
  const off = await draft({ deliverWhatsApp: 'true' });
  assert.equal((await call(`/${off._id}/send`)).body.data.whatsappDelivery.reason, 'not_ready');
  assert.equal((await call(`/${(await draft())._id}/whatsapp`)).status, 400, 'a draft has no link yet');
  assert.equal((await messages()).length, 0);
});
