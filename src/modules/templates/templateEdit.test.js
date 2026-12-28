import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Set before anything loads the config: files go to a temporary folder and never to cloud storage.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-template-'));
process.env.UPLOADS_DIR = dir;
for (const key of Object.keys(process.env)) if (key.startsWith('R2_')) delete process.env[key];
for (const key of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_REQUIRED']) process.env[key] = '';

const { default: JSZip } = await import('jszip');
const { default: cookieParser } = await import('cookie-parser');
const { default: express } = await import('express');
const { default: jwt } = await import('jsonwebtoken');
const { env } = await import('../../config/env.js');
const { errorHandler } = await import('../../middleware/error.js');
const { clearPersistenceCache, configurePersistence } = await import('../../store/persistence.js');
const { isObjectStoreEnabled } = await import('../../storage/objectStore.js');
const { SignatureMaster } = await import('../signatures/signature.model.js');
const { User } = await import('../users/user.model.js');
const { DocumentTemplate } = await import('./template.model.js');
const { default: templateRoutes } = await import('./template.routes.js');

const TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

async function word(text) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${TYPE}.main+xml"/></Types>`);
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function setup(t) {
  assert.equal(isObjectStoreEnabled(), false);
  configurePersistence({ backend: 'file', dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-template-db-')) });
  clearPersistenceCache();
  const addUser = (email, grantedPermissions) =>
    User.create({ email, username: email, fullName: email, passwordHash: 'x', systemRole: 'User', grantedPermissions });
  const editor = await addUser('editor@example.com', ['masters:people:read', 'masters:people:write']);
  const reader = await addUser('reader@example.com', ['masters:people:read']);
  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/t', templateRoutes);
  app.use(errorHandler);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => server.close());
  return (user) => async (method, url, fields, file) => {
    const form = new FormData();
    if (file) form.append('file', new Blob([file.data], { type: TYPE }), file.name);
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    const token = jwt.sign({ sub: String((user === 'reader' ? reader : editor)._id), tv: editor.tokenVersion }, env.jwtAccessSecret);
    const res = await fetch(`http://127.0.0.1:${server.address().port}/t${url}`, { method, headers: { Authorization: `Bearer ${token}` }, body: form });
    return { status: res.status, body: await res.json() };
  };
}

test('editing a template saves its details, keeps or replaces the Word file, and can clear the signature', async (t) => {
  const as = await setup(t);
  const send = as('editor');
  const signature = await SignatureMaster.create({ name: 'Signer', roleLabel: 'HR', signatureType: 'TYPED', signatureData: 'Signer', isActive: true });
  const made = await send('POST', '/upload', { name: 'Lease', documentType: 'LEASE', signingType: 'SIGNING', defaultSenderSignatureId: signature._id }, { name: 'a.docx', data: await word('Dear [name]') });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const first = made.body.data;
  assert.equal(first.placeholders.length, 1);
  assert.equal(first.defaultSenderSignature.name, 'Signer');

  // The signature is retired later: an edit that leaves it alone still saves.
  await SignatureMaster.findByIdAndUpdate(signature._id, { $set: { isActive: false } });
  const details = await send('PATCH', `/${first._id}`, { name: ' Lease 2 ', documentType: 'LETTER', signingType: 'NON_SIGNING', defaultSenderSignatureId: signature._id });
  assert.equal(details.status, 200, JSON.stringify(details.body));
  assert.equal(details.body.data.name, 'Lease 2');
  assert.equal(details.body.data.documentType, 'LETTER');
  assert.equal(details.body.data.agreementType, 'LETTER');
  assert.equal(details.body.data.signingType, 'NON_SIGNING');
  assert.equal(details.body.data.description, 'Non-signing · LETTER');
  assert.equal(details.body.data.storageKey, first.storageKey);
  assert.equal(details.body.data.placeholders.length, 1);

  const replaced = await send('PATCH', `/${first._id}`, { defaultSenderSignatureId: '' }, { name: 'b.docx', data: await word('No fields here') });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  const saved = await DocumentTemplate.findById(first._id);
  assert.equal(saved.originalFileName, 'b.docx');
  assert.notEqual(saved.storageKey, first.storageKey);
  assert.match(saved.bodyHtml, /No fields here/);
  assert.equal((saved.placeholders || []).length, 0);
  assert.equal(saved.defaultSenderSignatureId || null, null);
  assert.equal(saved.defaultSenderSignature || null, null);
  assert.ok(fs.existsSync(path.join(dir, 'templates', first.storageKey)), 'the old file is kept');
});

test('a blank name, a file that is not Word, and a read-only user are refused', async (t) => {
  const as = await setup(t);
  const tpl = await DocumentTemplate.create({ name: 'Keep', bodyHtml: 'x' });
  assert.equal((await as('editor')('PATCH', `/${tpl._id}`, { name: '  ' })).status, 400);
  assert.equal((await as('editor')('PATCH', `/${tpl._id}`, { name: 'New' }, { name: 'a.docx', data: Buffer.from('not a word file') })).status, 400);
  assert.equal((await as('reader')('PATCH', `/${tpl._id}`, { name: 'New' })).status, 403);
  assert.equal((await DocumentTemplate.findById(tpl._id)).name, 'Keep');
});
