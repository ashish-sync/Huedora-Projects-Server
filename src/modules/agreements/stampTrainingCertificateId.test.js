import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildCertificateIdStampPatterns,
  stampCertificateIdInText,
} from './stampTrainingCertificateId.js';

describe('stampTrainingCertificateId', () => {
  it('replaces CRTPENDING and PENDING with the CRT Certificate ID', () => {
    const id = 'CRT-000012';
    assert.equal(stampCertificateIdInText('Certificate ID: CRTPENDING', id), `Certificate ID: ${id}`);
    assert.equal(stampCertificateIdInText('Certificate ID: PENDING', id), `Certificate ID: ${id}`);
    assert.equal(stampCertificateIdInText('CRT-PENDING', id), id);
  });

  it('strips a leftover static CRT prefix before CRT-######', () => {
    const id = 'CRT-000012';
    assert.equal(stampCertificateIdInText(`CRT${id}`, id), id);
  });

  it('exposes the pending markers used at fill-preview', () => {
    const markers = buildCertificateIdStampPatterns('CRT-000012');
    assert.ok(markers.includes('CRTPENDING'));
    assert.ok(markers.includes('PENDING'));
  });
});
