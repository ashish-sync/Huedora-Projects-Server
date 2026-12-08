import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { configurePersistence } from '../../store/persistence.js';
import { CampOpsClientMaster } from '../campOps/campOps.model.js';
import { ClientOneAccess, ClientOneMember } from './clientOne.model.js';
import { createMember, ensureSpocMemberForAccess } from './clientOne.members.js';
import {
  CLIENT_ONE_DEFAULT_PASSWORD,
  changeClientOnePassword,
  hashClientOnePin,
  signClientOneSession,
  verifyClientOnePassword,
  verifyClientOnePin,
} from './clientOne.service.js';

describe('Client One default password', () => {
  let dataDirectory;

  before(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'c1-password-'));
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

  async function programme() {
    const master = await CampOpsClientMaster.create({
      clientId: 'client-pw',
      clientName: 'Acme',
      programName: 'Oncology',
      campName: 'BMD',
      spocName: 'SPOC',
      spocEmail: 'spoc@example.com',
      spocNumber: '9000000001',
      isDeleted: false,
    });
    const access = await ClientOneAccess.create({
      clientMasterId: master._id,
      clientId: 'client-pw',
      clientName: 'Acme',
      programName: 'Oncology',
      campName: 'BMD',
      accessId: 'PWACCESS1',
      pinHash: hashClientOnePin('445566'),
      isActive: true,
      revokedAt: null,
    });
    return { master, access };
  }

  it('gives a new User Base member the starting password and requires a change', async () => {
    const { access } = await programme();
    const created = await createMember(access, { access, member: null, isPreview: false }, {
      fullName: 'Zonal User',
      mobile: '9876500001',
      designation: 'Zonal',
    });
    const row = await ClientOneMember.findOne({ _id: created.id });
    assert.equal(row.mustChangePassword, true);
    assert.equal(await verifyClientOnePassword(CLIENT_ONE_DEFAULT_PASSWORD, row.passwordHash), true);
    assert.equal(created.password, undefined);
    assert.equal(created.passwordHash, undefined);

    const verified = await verifyClientOnePin({
      identifier: '9876500001',
      password: CLIENT_ONE_DEFAULT_PASSWORD,
    });
    const session = signClientOneSession(verified.access, { member: verified.member });
    assert.equal(session.member.mustChangePassword, true);

    await assert.rejects(
      () => changeClientOnePassword(verified.member, {
        currentPassword: CLIENT_ONE_DEFAULT_PASSWORD,
        newPassword: CLIENT_ONE_DEFAULT_PASSWORD,
      }),
      (err) => err.code === 'VALIDATION_ERROR',
    );

    await changeClientOnePassword(verified.member, {
      currentPassword: CLIENT_ONE_DEFAULT_PASSWORD,
      newPassword: 'new-secret-1',
    });
    const updated = await ClientOneMember.findOne({ _id: created.id });
    assert.equal(updated.mustChangePassword, false);
    assert.equal(await verifyClientOnePassword('new-secret-1', updated.passwordHash), true);
  });

  it('keeps a custom create password without forcing a reset', async () => {
    const { access } = await programme();
    const created = await createMember(access, { access, member: null, isPreview: false }, {
      fullName: 'Custom User',
      mobile: '9876500002',
      designation: 'Zonal',
      password: 'custom-pass',
    });
    const row = await ClientOneMember.findOne({ _id: created.id });
    assert.equal(row.mustChangePassword, false);
    assert.equal(await verifyClientOnePassword('custom-pass', row.passwordHash), true);
    assert.equal(await verifyClientOnePassword(CLIENT_ONE_DEFAULT_PASSWORD, row.passwordHash), false);
  });

  it('sets the starting password on an existing SPOC row that has none', async () => {
    const { master, access } = await programme();
    const existing = await ClientOneMember.create({
      clientMasterId: master._id,
      clientId: 'client-pw',
      accessId: access.accessId,
      fullName: 'Old SPOC',
      mobile: '9000000001',
      email: 'spoc@example.com',
      designation: 'Zonal',
      level: 'zonal',
      pinHash: access.pinHash,
      passwordHash: '',
      mustChangePassword: false,
      status: 'active',
      source: 'client_master_spoc',
    });

    const row = await ensureSpocMemberForAccess(access, master, { pinHash: access.pinHash });
    assert.equal(String(row._id), String(existing._id));
    assert.equal(row.mustChangePassword, true);
    assert.equal(await verifyClientOnePassword(CLIENT_ONE_DEFAULT_PASSWORD, row.passwordHash), true);

    const verified = await verifyClientOnePin({
      identifier: 'spoc@example.com',
      pin: '445566',
    });
    const session = signClientOneSession(verified.access, { member: verified.member });
    assert.equal(session.member.mustChangePassword, true);
  });

  it('does not flag a staff preview session', () => {
    const session = signClientOneSession({
      accessId: 'preview:1',
      clientMasterId: 'master-1',
      clientId: 'client-pw',
      clientName: 'Acme',
      programName: 'Oncology',
      campName: 'BMD',
      isActive: true,
      revokedAt: null,
    }, { preview: true });
    assert.equal(session.mode, 'preview');
    assert.equal(session.member, null);
  });
});
