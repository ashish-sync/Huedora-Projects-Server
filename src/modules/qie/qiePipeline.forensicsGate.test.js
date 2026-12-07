import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldRunDeepForensics, hasAiOrEditMarkers } from './qiePipeline.js';

test('clean text-rich PDF with matched identity skips deep forensics', () => {
  assert.equal(shouldRunDeepForensics({
    forceDeep: false,
    ext: '.pdf',
    qualityStatus: 'good',
    identityStatus: 'matched',
    lightVisual: { findings: [{ code: 'DEEP_FORENSICS_SKIPPED', category: 'integrity', severity: 'low' }] },
    textRichPdf: true,
  }), false);
});

test('image uploads always run deep forensics', () => {
  assert.equal(shouldRunDeepForensics({
    forceDeep: false,
    ext: '.jpg',
    qualityStatus: 'good',
    identityStatus: 'matched',
    lightVisual: { findings: [] },
    textRichPdf: false,
  }), true);
});

test('AI metadata markers escalate to deep forensics', () => {
  const lightVisual = {
    findings: [{
      code: 'AI_PROVIDER_METADATA',
      category: 'ai_metadata',
      severity: 'medium',
    }],
  };
  assert.equal(hasAiOrEditMarkers(lightVisual), true);
  assert.equal(shouldRunDeepForensics({
    forceDeep: false,
    ext: '.pdf',
    qualityStatus: 'good',
    identityStatus: 'matched',
    lightVisual,
    textRichPdf: true,
  }), true);
});

test('degraded extraction or identity mismatch forces deep forensics', () => {
  assert.equal(shouldRunDeepForensics({
    ext: '.pdf',
    qualityStatus: 'degraded',
    identityStatus: 'matched',
    lightVisual: { findings: [] },
    textRichPdf: true,
  }), true);
  assert.equal(shouldRunDeepForensics({
    ext: '.pdf',
    qualityStatus: 'good',
    identityStatus: 'mismatch',
    lightVisual: { findings: [] },
    textRichPdf: true,
  }), true);
});

test('forceDeep (reanalyze) always runs deep forensics', () => {
  assert.equal(shouldRunDeepForensics({
    forceDeep: true,
    ext: '.pdf',
    qualityStatus: 'good',
    identityStatus: 'matched',
    lightVisual: { findings: [] },
    textRichPdf: true,
  }), true);
});
