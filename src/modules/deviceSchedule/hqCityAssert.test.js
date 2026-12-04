import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { configurePersistence } from '../../store/persistence.js';
import { HqMaster } from './hq.model.js';
import { assertOperationalHqCityPair } from './hqCityAssert.js';

describe('assertOperationalHqCityPair', () => {
  let dataDirectory;
  let hq;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-city-assert-'));
    configurePersistence({ backend: 'file', dataDirectory });
  });

  after(() => {
    try {
      fs.rmSync(dataDirectory, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  beforeEach(async () => {
    await HqMaster.deleteMany({});
    hq = await HqMaster.create({
      code: 'PNQ',
      name: 'Pune HQ',
      cityIds: ['city-pune', 'city-nashik'],
      cityNames: ['Pune', 'Nashik'],
      isActive: true,
    });
  });

  it('allows empty pair when not required', async () => {
    const result = await assertOperationalHqCityPair({});
    assert.equal(result.hqId, null);
    assert.equal(result.cityId, null);
  });

  it('rejects city not served by HQ', async () => {
    await assert.rejects(
      () => assertOperationalHqCityPair({ hqId: hq._id, cityId: 'city-other' }),
      (err) => err?.code === 'HQ_CITY_NOT_ALLOWED',
    );
  });

  it('accepts served city', async () => {
    const result = await assertOperationalHqCityPair({
      hqId: hq._id,
      cityId: 'city-pune',
    });
    assert.equal(String(result.hqId), String(hq._id));
    assert.equal(result.cityId, 'city-pune');
  });
});
