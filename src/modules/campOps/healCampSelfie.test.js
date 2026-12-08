import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { uploadDir } from '../../config/paths.js';
import {
  alternateCampOpsGpsSelfieKeys,
  campIdFromCampOpsObjectKey,
  healCampSelfieRefs,
  isCampOpsGpsSelfieObjectKey,
  listLocalCampOpsGpsSelfieKeys,
  resetCampOpsUploadDirCache,
  storedFileQueryForCampSelfies,
} from './healCampSelfie.js';

test('campIdFromCampOpsObjectKey extracts semantic camp id', () => {
  assert.equal(
    campIdFromCampOpsObjectKey('camp-ops/26-12-0001__ADIGS.webp'),
    '26-12-0001',
  );
  assert.equal(campIdFromCampOpsObjectKey('camp-ops/po__20261201-aa__x.webp'), '');
  assert.equal(isCampOpsGpsSelfieObjectKey('camp-ops/26-12-0001__ADIGS.webp'), true);
  assert.equal(isCampOpsGpsSelfieObjectKey('camp-ops/26-12-0001__ADIPF.webp'), false);
});

test('listLocalCampOpsGpsSelfieKeys finds GS masters for a camp', async () => {
  const dir = uploadDir('camp-ops');
  fs.mkdirSync(dir, { recursive: true });
  const a = path.join(dir, '26-99-0001__DOCGS.webp');
  const b = path.join(dir, '26-99-0001__DOCGS-2.webp');
  const other = path.join(dir, '26-99-0001__DOCPF.webp');
  fs.writeFileSync(a, Buffer.from('selfie-a'));
  fs.writeFileSync(b, Buffer.from('selfie-b'));
  fs.writeFileSync(other, Buffer.from('not-selfie'));
  try {
    resetCampOpsUploadDirCache();
    const keys = await listLocalCampOpsGpsSelfieKeys('26-99-0001');
    assert.ok(keys.includes('camp-ops/26-99-0001__DOCGS.webp'));
    assert.ok(keys.includes('camp-ops/26-99-0001__DOCGS-2.webp'));
    assert.equal(keys.some((k) => k.includes('PF')), false);

    const alts = await alternateCampOpsGpsSelfieKeys(
      'camp-ops/26-99-0001__MISSINGGS.webp',
    );
    assert.ok(alts.includes('camp-ops/26-99-0001__DOCGS.webp'));
  } finally {
    for (const f of [a, b, other]) {
      try { fs.unlinkSync(f); } catch { /* ignore */ }
    }
  }
});

test('selfie registry lookup is prefix-scoped and never a full collection scan', () => {
  const query = storedFileQueryForCampSelfies('26-12-0001');
  assert.equal(query.isDeleted, false);
  assert.equal(query.objectKey.$regex, '^camp-ops/26-12-0001__');
  assert.equal(storedFileQueryForCampSelfies(''), null);
  assert.equal(storedFileQueryForCampSelfies('not-a-camp'), null);
});

test('healCampSelfieRefs reconnects stale jpg URL to local webp GS master', async () => {
  const dir = uploadDir('camp-ops');
  fs.mkdirSync(dir, { recursive: true });
  const webp = path.join(dir, '26-99-0002__ANITAGS.webp');
  fs.writeFileSync(webp, Buffer.from('ok-selfie'));
  try {
    const camp = {
      campId: '26-99-0002',
      inTimeSelfieUrl: '/uploads/camp-ops/26-99-0002__ANITAGS.jpg',
      executionDocuments: [
        {
          docType: 'gps_selfie',
          url: '/uploads/camp-ops/26-99-0002__ANITAGS.jpg',
          storedName: '26-99-0002__ANITAGS.jpg',
          uploadedAt: '2026-12-08T04:00:00.000Z',
        },
      ],
    };

    const result = await healCampSelfieRefs(camp);
    assert.equal(result.changed, true);
    assert.equal(camp.inTimeSelfieUrl, '/uploads/camp-ops/26-99-0002__ANITAGS.webp');
  } finally {
    try { fs.unlinkSync(webp); } catch { /* ignore */ }
  }
});
