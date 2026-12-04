import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { configurePersistence } from '../../store/persistence.js';
import { CampOpsClientMaster } from '../campOps/campOps.model.js';
import { ClientOneAccess, ClientOneMember } from './clientOne.model.js';
import {
  ensureSpocMemberForAccess,
  findAccessBySpocIdentifierAndPinHash,
} from './clientOne.members.js';
import {
  hashClientOnePin,
  mintOrRotateClientOneAccess,
  verifyClientOnePin,
} from './clientOne.service.js';

describe('Client One SPOC login bridge', () => {
  let dataDirectory;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'c1-spoc-'));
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
    await Promise.all([
      CampOpsClientMaster.deleteMany({}),
      ClientOneAccess.deleteMany({}),
      ClientOneMember.deleteMany({}),
    ]);
  });

  it('ensures SPOC member and accepts SPOC email + programme PIN at login', async () => {
    const master = await CampOpsClientMaster.create({
      clientId: 'client-1',
      clientName: 'Acme',
      programName: 'Oncology',
      campName: 'BMD',
      spocName: 'Ashish Singh',
      spocEmail: 'ashish.singh@tylocare.com',
      spocNumber: '9876543210',
      isDeleted: false,
    });

    const minted = await mintOrRotateClientOneAccess(master, { email: 'ops@tylo.test' }, {
      rotate: false,
      pin: '821589',
    });
    assert.equal(minted.created, true);
    assert.equal(minted.pin, '821589');

    const members = await ClientOneMember.find({ clientMasterId: master._id });
    assert.equal(members.length, 1);
    assert.equal(members[0].email, 'ashish.singh@tylocare.com');
    assert.equal(members[0].source, 'client_master_spoc');
    assert.equal(members[0].pinHash, hashClientOnePin('821589'));

    const session = await verifyClientOnePin({
      identifier: 'ashish.singh@tylocare.com',
      pin: '821589',
    });
    assert.equal(String(session.access._id), String(minted.access._id));
    assert.equal(session.member.email, 'ashish.singh@tylocare.com');
  });

  it('logs in via SPOC fallback when User Base member was missing', async () => {
    const master = await CampOpsClientMaster.create({
      clientId: 'client-2',
      clientName: 'Beta',
      programName: 'Cardiology',
      campName: 'BMD',
      spocName: 'Ops Lead',
      spocEmail: 'ops.lead@example.com',
      spocNumber: '',
      isDeleted: false,
    });
    const access = await ClientOneAccess.create({
      clientMasterId: master._id,
      clientId: 'client-2',
      clientName: 'Beta',
      programName: 'Cardiology',
      campName: 'BMD',
      accessId: 'TESTACCESS',
      pinHash: hashClientOnePin('112233'),
      isActive: true,
      revokedAt: null,
    });

    const matched = await findAccessBySpocIdentifierAndPinHash('ops.lead@example.com', access.pinHash);
    assert.ok(matched);
    assert.equal(String(matched.access._id), String(access._id));

    const session = await verifyClientOnePin({
      identifier: 'ops.lead@example.com',
      pin: '112233',
    });
    assert.equal(String(session.access._id), String(access._id));
    const ensured = await ClientOneMember.find({ clientMasterId: master._id });
    assert.equal(ensured.length, 1);
    assert.equal(ensured[0].source, 'client_master_spoc');
  });

  it('updates SPOC member contact when ensure is re-run', async () => {
    const master = await CampOpsClientMaster.create({
      clientId: 'client-3',
      clientName: 'Gamma',
      programName: 'Neuro',
      campName: 'BMD',
      spocName: 'Old Name',
      spocEmail: 'old@example.com',
      spocNumber: '9000000001',
      isDeleted: false,
    });
    const access = await ClientOneAccess.create({
      clientMasterId: master._id,
      clientId: 'client-3',
      accessId: 'GAMMA1',
      pinHash: hashClientOnePin('445566'),
      isActive: true,
      revokedAt: null,
    });
    await ensureSpocMemberForAccess(access, master, { pinHash: access.pinHash });

    master.spocName = 'New Name';
    master.spocEmail = 'new@example.com';
    master.spocNumber = '9000000002';
    await master.save();

    const updated = await ensureSpocMemberForAccess(access, master, { pinHash: access.pinHash });
    assert.equal(updated.fullName, 'New Name');
    assert.equal(updated.email, 'new@example.com');
    assert.equal(updated.mobile, '9000000002');
  });
});
