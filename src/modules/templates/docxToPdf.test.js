import test from 'node:test';
import assert from 'node:assert/strict';
import {
  convertDocxBufferToPdf,
  docxPdfEngineLabel,
  microsoftWordAvailable,
  preferredDocxPdfEngines,
  WINWORD_CANDIDATES,
} from './docxToPdf.js';

test('docxPdfEngineLabel is one of the known engines', () => {
  assert.ok(['msword', 'libreoffice', 'pdfkit'].includes(docxPdfEngineLabel()));
});

test('preferredDocxPdfEngines defaults to LibreOffice first for speed', () => {
  const prev = process.env.DOCX_PDF_ENGINE;
  delete process.env.DOCX_PDF_ENGINE;
  assert.deepEqual(preferredDocxPdfEngines(), ['libreoffice', 'msword']);
  process.env.DOCX_PDF_ENGINE = 'msword';
  assert.deepEqual(preferredDocxPdfEngines(), ['msword', 'libreoffice']);
  if (prev === undefined) delete process.env.DOCX_PDF_ENGINE;
  else process.env.DOCX_PDF_ENGINE = prev;
});

test('tiny buffers are not converted', async () => {
  assert.equal(await convertDocxBufferToPdf(Buffer.from('x')), null);
});

test('WINWORD candidates are absolute Windows paths', () => {
  assert.ok(WINWORD_CANDIDATES.length > 0);
  for (const p of WINWORD_CANDIDATES) {
    assert.match(p, /WINWORD\.EXE$/i);
  }
  assert.equal(typeof microsoftWordAvailable(), 'boolean');
});
