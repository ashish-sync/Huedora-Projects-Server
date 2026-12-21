import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeUpload } from '../../utils/uploadSafety.js';
import { VENDOR_FILE_TYPES, vendorFileRef } from './vendorDocument.js';

const PDF = Buffer.from('%PDF-1.7 demo body');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);

describe('vendorDocument', () => {
  const ok = (originalname, mimetype, buffer) =>
    assertSafeUpload({ originalname, mimetype, buffer, size: buffer.length }, { allowedExt: VENDOR_FILE_TYPES }).ok;

  it('accepts a PDF or an image, and nothing else', () => {
    assert.equal(ok('gst.pdf', 'application/pdf', PDF), true);
    assert.equal(ok('pan.PNG', 'image/png', PNG), true);
    assert.equal(ok('pan.jpg', 'image/jpeg', JPG), true);
    assert.equal(ok('list.xlsx', 'application/zip', Buffer.from([0x50, 0x4b, 3, 4, 0, 0])), false);
    assert.equal(ok('fake.png', 'image/png', PDF), false);
  });

  it('builds a stored vendor file reference', () => {
    assert.deepEqual(
      vendorFileRef({ filename: 'abc123.png', originalname: 'PAN Card.png', mimetype: 'image/png' }),
      { filename: 'abc123.png', name: 'PAN Card.png', url: '/uploads/logistics/vendors/abc123.png', mimeType: 'image/png' }
    );
    assert.equal(vendorFileRef(null), null);
  });
});
