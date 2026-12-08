import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { uploadDir } from '../config/paths.js';
import { firstLocalUploadKey, openUploadReadStream } from './serveUpload.js';

test('local camp selfie is served from disk without a registry miss path', async () => {
  const dir = uploadDir('camp-ops');
  fs.mkdirSync(dir, { recursive: true });
  const name = '26-99-0088__AUDITGS.webp';
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.from('audit-selfie'));
  try {
    const hit = firstLocalUploadKey(`camp-ops/${name}`);
    assert.equal(hit?.key, `camp-ops/${name}`);
    const staleJpg = firstLocalUploadKey(`camp-ops/${name.replace(/\.webp$/, '.jpg')}`);
    assert.equal(staleJpg?.key, `camp-ops/${name}`);
    const opened = await openUploadReadStream(`camp-ops/${name}`);
    assert.equal(opened.from, 'disk');
    await new Promise((resolve) => {
      opened.stream.on('close', resolve);
      opened.stream.destroy();
    });
  } finally {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
});
