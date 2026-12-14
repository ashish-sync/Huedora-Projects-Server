import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-dedupe-test-'));
process.env.DATA_DIR = path.join(tmpBase, 'data');
process.env.UPLOADS_DIR = path.join(tmpBase, 'uploads');

const { processUploadedMedia } = await import('./processUpload.js');
const { resolveUploadLocation } = await import('../serveUpload.js');
const { deleteLocalUpload } = await import('../persistUpload.js');
const { StoredFile } = await import('../../modules/files/storedFile.model.js');
const { imageFilePath } = await import('../../modules/assetRequests/productImage.js');

describe('deduplicated image alias resolution & safe deletion', () => {
  before(() => {
    fs.mkdirSync(path.join(process.env.UPLOADS_DIR, 'verifications'), { recursive: true });
    fs.mkdirSync(path.join(process.env.UPLOADS_DIR, 'asset-requests'), { recursive: true });
  });

  after(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it('resolves deduped sourceKey & converted webp alias back to canonical master and protects refCount on delete', async () => {
    const raw = Buffer.alloc(64 * 64 * 3, 128);
    const firstPath = path.join(process.env.UPLOADS_DIR, 'verifications', '20261214-11111111__first.jpg');
    const secondPath = path.join(process.env.UPLOADS_DIR, 'verifications', '20261214-22222222__second.jpg');

    await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } }).jpeg({ quality: 90 }).toFile(firstPath);
    await fs.promises.copyFile(firstPath, secondPath);

    const first = await processUploadedMedia(firstPath, {
      originalName: 'first.jpg',
      mimetype: 'image/jpeg',
    });
    assert.equal(first.objectKey, 'verifications/20261214-11111111__first.webp');

    const second = await processUploadedMedia(secondPath, {
      originalName: 'second.jpg',
      mimetype: 'image/jpeg',
    });
    assert.equal(second.deduped, true);
    assert.equal(second.objectKey, first.objectKey);
    assert.equal(fs.existsSync(secondPath), false);

    // Pre-finalize DB reference saved by ensureUploadCommit routes must resolve seamlessly
    const resolvedBySource = await resolveUploadLocation('/uploads/verifications/20261214-22222222__second.jpg');
    assert.equal(resolvedBySource.objectKey, first.objectKey);
    assert.equal(resolvedBySource.onDisk, true);

    const resolvedByWebp = await resolveUploadLocation('/uploads/verifications/20261214-22222222__second.webp');
    assert.equal(resolvedByWebp.objectKey, first.objectKey);

    // Deleting the second reference must NOT unlink the shared canonical master
    await deleteLocalUpload('verifications/20261214-22222222__second.jpg');
    assert.equal(fs.existsSync(first.absPath), true);
    const canonicalRow = await StoredFile.findOne({ objectKey: first.objectKey, isDeleted: false });
    assert.equal(canonicalRow.refCount, 1);

    // Original path still resolves cleanly
    const resolvedFirst = await resolveUploadLocation('/uploads/verifications/20261214-11111111__first.jpg');
    assert.equal(resolvedFirst.objectKey, first.objectKey);
  });

  it('accepts both UUID and stamped uploaded asset-request filenames', () => {
    const stamped = imageFilePath({ filename: '20261214-a1b2c3d4__sku_photo.jpg' });
    assert.ok(stamped && stamped.endsWith('20261214-a1b2c3d4__sku_photo.jpg'));
    const legacy = imageFilePath({ filename: '550e8400-e29b-41d4-a716-446655440000.png' });
    assert.ok(legacy && legacy.endsWith('550e8400-e29b-41d4-a716-446655440000.png'));
    assert.equal(imageFilePath({ filename: '../secret.png' }), null);
  });
});
