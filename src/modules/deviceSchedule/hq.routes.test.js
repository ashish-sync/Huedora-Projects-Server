import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { configurePersistence } from '../../store/persistence.js';
import { HqMaster } from './hq.model.js';

describe('HQ Master model (Phase 1)', () => {
  let dataDirectory;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-master-'));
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
  });

  it('stores code, name, and served cities', async () => {
    const row = await HqMaster.create({
      code: 'DEL',
      name: 'Delhi HQ',
      cityIds: ['city-del', 'city-noida'],
      cityNames: ['Delhi', 'Noida'],
      isActive: true,
    });
    const loaded = await HqMaster.findOne({ _id: row._id, isDeleted: false });
    assert.equal(loaded.code, 'DEL');
    assert.equal(loaded.name, 'Delhi HQ');
    assert.deepEqual(loaded.cityIds, ['city-del', 'city-noida']);
    assert.equal(loaded.isActive, true);
  });

  it('supports inactive HQ without deleting the record', async () => {
    const row = await HqMaster.create({
      code: 'BOM',
      name: 'Mumbai HQ',
      cityIds: ['city-bom'],
      isActive: true,
    });
    row.isActive = false;
    await row.save();
    const loaded = await HqMaster.findOne({ _id: row._id });
    assert.equal(loaded.isActive, false);
    assert.equal(loaded.isDeleted, false);
  });
});

describe('HQ Master list pagination shape', () => {
  it('paginated(rows, total, page, limit) keeps total numeric', async () => {
    const { paginated } = await import('../../utils/helpers.js');
    const payload = paginated([{ _id: '1' }], 1, 1, 25);
    assert.equal(typeof payload.meta.total, 'number');
    assert.equal(payload.meta.total, 1);
    assert.equal(payload.meta.page, 1);
    assert.equal(payload.meta.limit, 25);
  });
});
