import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cloneQieAnalysisFields,
  pruneSupersededQiePayload,
  QIE_ANALYSIS_COMPLETE_STATUSES,
} from './qieHash.js';
import { QIE_STATUSES, deriveQieIndicator, QIE_INDICATORS, QIE_HR_ACTIONS } from './qieStatus.js';

test('cloneQieAnalysisFields copies machine analysis and marks reuse without hrDecision', () => {
  const prior = {
    extracted: { holderName: 'Dr Ada', institution: 'AIIMS' },
    ocr: { engine: 'tesseract.js', accuracyScore: 0.8 },
    forensic: {
      findings: [{ code: 'X', severity: 'low' }],
      authenticityScore: 88,
      previewRegions: [{ code: 'X' }],
    },
    credentialVerification: { passed: true, cleanScanInsufficient: true },
    risk: { score: 20, assessmentOutcome: 'low_risk' },
    forensicMode: 'deep',
    hrDecision: { action: 'approve', adminOverride: false },
    status: QIE_STATUSES.VERIFIED,
  };

  const cloned = cloneQieAnalysisFields(prior);
  assert.equal(cloned.analysisReused, true);
  assert.equal(cloned.extracted.holderName, 'Dr Ada');
  assert.equal(cloned.credentialVerification.passed, true);
  assert.equal(cloned.forensicMode, 'deep');
  assert.equal(cloned.forensic.authenticityScore, 88);
  assert.equal('hrDecision' in cloned, false);

  // Mutating clone must not mutate prior
  cloned.extracted.holderName = 'Mutated';
  assert.equal(prior.extracted.holderName, 'Dr Ada');
});

test('hash-reuse path never yields green without a fresh HR approve', () => {
  const reused = {
    storedPath: '/uploads/cert.pdf',
    status: QIE_STATUSES.HR_REVIEW,
    credentialVerification: { passed: true },
    hrDecision: {},
    analysisReused: true,
  };
  assert.equal(deriveQieIndicator(reused), QIE_INDICATORS.AMBER);

  reused.status = QIE_STATUSES.VERIFIED;
  reused.hrDecision = { action: QIE_HR_ACTIONS.APPROVE };
  assert.equal(deriveQieIndicator(reused), QIE_INDICATORS.GREEN);
});

test('pruneSupersededQiePayload strips bulky forensic/ocr blobs', () => {
  const row = {
    forensic: {
      findings: [{ code: 'ELA', severity: 'medium' }],
      previewRegions: [{ code: 'ELA' }],
      authenticityScore: 70,
      analyzedAt: '2026-01-01T00:00:00.000Z',
    },
    ocr: { engine: 'tesseract.js', accuracyScore: 0.7, rawTextSnippet: 'long text…' },
    extracted: {
      holderName: 'Dr Ada',
      institution: 'AIIMS',
      qualification: 'MBBS',
      rawTextSnippet: 'huge',
    },
    hrDecision: { action: 'approve' },
    history: [{ action: 'QIE.QUEUED' }],
  };

  pruneSupersededQiePayload(row);
  assert.equal(row.forensic.pruned, true);
  assert.deepEqual(row.forensic.findings, []);
  assert.deepEqual(row.forensic.previewRegions, []);
  assert.equal(row.forensic.authenticityScore, 70);
  assert.equal(row.ocr.pruned, true);
  assert.equal(row.extracted.pruned, true);
  assert.equal(row.extracted.holderName, 'Dr Ada');
  assert.equal(row.hrDecision.action, 'approve');
  assert.equal(row.history.length, 1);
});

test('QIE_ANALYSIS_COMPLETE_STATUSES includes HR outcomes used for reuse', () => {
  assert.ok(QIE_ANALYSIS_COMPLETE_STATUSES.has(QIE_STATUSES.HR_REVIEW));
  assert.ok(QIE_ANALYSIS_COMPLETE_STATUSES.has(QIE_STATUSES.VERIFIED));
  assert.ok(QIE_ANALYSIS_COMPLETE_STATUSES.has(QIE_STATUSES.DISCREPANCY));
  assert.equal(QIE_ANALYSIS_COMPLETE_STATUSES.has(QIE_STATUSES.QUEUED), false);
  assert.equal(QIE_ANALYSIS_COMPLETE_STATUSES.has(QIE_STATUSES.PROCESSING), false);
});
