import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import {
  IMAGE_MAX_BYTES,
  shrinkImageBuffer,
  shrinkStoredImage,
  withImageSizeLimit,
} from './enforceImageMaxBytes.js';

/** Random noise does not compress, so these reliably start well above 1 MB. */
async function noisyImage(format, width = 2400, height = 1800) {
  const raw = crypto.randomBytes(width * height * 3);
  const img = sharp(raw, { raw: { width, height, channels: 3 } });
  if (format === 'jpeg') return img.jpeg({ quality: 95 }).toBuffer();
  if (format === 'webp') return img.webp({ quality: 95 }).toBuffer();
  return img.png().toBuffer();
}

for (const [format, mime] of [['jpeg', 'image/jpeg'], ['webp', 'image/webp'], ['png', 'image/png']]) {
  test(`${format} over 1 MB is compressed under 1 MB and keeps its format`, async () => {
    const input = await noisyImage(format);
    assert.ok(input.length > IMAGE_MAX_BYTES, `fixture is ${input.length} bytes`);
    const out = await shrinkImageBuffer(input, mime);
    assert.ok(out, 'returns a buffer');
    assert.ok(out.length <= IMAGE_MAX_BYTES, `output is ${out.length} bytes`);
    const meta = await sharp(out).metadata();
    assert.equal(meta.format, format);
  });
}

test('images already under 1 MB and non-image types are left alone', async () => {
  const small = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#3366ff' } })
    .jpeg()
    .toBuffer();
  assert.equal(await shrinkImageBuffer(small, 'image/jpeg'), null);
  assert.equal(await shrinkImageBuffer(Buffer.alloc(2 * IMAGE_MAX_BYTES), 'application/pdf'), null);
  assert.equal(await shrinkImageBuffer(Buffer.alloc(2 * IMAGE_MAX_BYTES), 'image/gif'), null);
});

test('storage wrapper shrinks the stored file and reports the new size', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'img-1mb-'));
  const filePath = path.join(dir, 'upload.jpg');
  const input = await noisyImage('jpeg');
  await fs.writeFile(filePath, input);
  const fakeDisk = {
    _handleFile: (_req, _file, cb) => cb(null, { path: filePath, size: input.length }),
    _removeFile: (_req, _file, cb) => cb(null),
  };
  const info = await new Promise((resolve, reject) => {
    withImageSizeLimit(fakeDisk)._handleFile({}, { mimetype: 'image/jpeg' }, (err, i) => (err ? reject(err) : resolve(i)));
  });
  const stat = await fs.stat(filePath);
  assert.ok(stat.size <= IMAGE_MAX_BYTES);
  assert.equal(info.size, stat.size);
  assert.equal(await shrinkStoredImage(filePath, 'image/jpeg', stat.size), null);
  await fs.rm(dir, { recursive: true, force: true });
});
