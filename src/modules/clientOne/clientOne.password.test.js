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
  CLIENT_ONE_RETIRED_PASSWORD,
  changeClientOnePassword,
  hashClientOnePassword,
  hashClientOnePin,
  signClientOneSession,
  verifyClientOnePassword,
  verifyClientOnePin,
  verifyClientOneSessionToken,
} from './clientOne.service.js';

describe('Client One first password', () => {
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

  it('a new member signs in with their own PIN, then chooses a password', async () => {
    const { access } = await programme();
    const created = await createMember(access, { access, member: null, isPreview: false }, {
      fullName: 'Zonal User',
      mobile: '9876500001',
      designation: 'Zonal',
    });
    const row = await ClientOneMember.findOne({ _id: created.id });
    assert.equal(row.mustChangePassword, true);
    assert.equal(row.passwordHash, '');
    assert.match(created.pin, /^\d{6}$/);
    assert.equal(created.passwordHash, undefined);

    const verified = await verifyClientOnePin({ identifier: '9876500001', pin: created.pin });
    const session = signClientOneSession(verified.access, verified);
    assert.equal(session.member.mustChangePassword, true);
    assert.equal(session.member.hasPassword, false);
    assert.equal(verifyClientOneSessionToken(session.token).signedInWithPin, true);

    await assert.rejects(
      () => changeClientOnePassword(verified.member, { newPassword: 'new-secret-1' }),
      { code: 'PIN_REQUIRED' },
    );
    await assert.rejects(
      () => changeClientOnePassword(verified.member, {
        newPassword: CLIENT_ONE_RETIRED_PASSWORD, signedInWithPin: true,
      }),
      { code: 'VALIDATION_ERROR' },
    );
    await changeClientOnePassword(verified.member, { newPassword: 'new-secret-1', signedInWithPin: true });
    const updated = await ClientOneMember.findOne({ _id: created.id });
    assert.equal(updated.mustChangePassword, false);
    assert.equal(await verifyClientOnePassword('new-secret-1', updated.passwordHash), true);

    const byPassword = await verifyClientOnePin({ identifier: '9876500001', password: 'new-secret-1' });
    assert.equal(byPassword.member.mustChangePassword, false);
    assert.equal(byPassword.signedInWithPin, false);
    // Once they have a password, a PIN session alone cannot replace it.
    await assert.rejects(
      () => changeClientOnePassword(updated, { newPassword: 'new-secret-2', signedInWithPin: true }),
      { code: 'INVALID_PASSWORD' },
    );
  });

  it('refuses the retired shared password for everyone, but the PIN still lets its owner in', async () => {
    const { access } = await programme();
    const created = await createMember(access, { access, member: null, isPreview: false }, {
      fullName: 'Old User', mobile: '9876500003', designation: 'Zonal',
    });
    const row = await ClientOneMember.findOne({ _id: created.id });
    row.passwordHash = await hashClientOnePassword(CLIENT_ONE_RETIRED_PASSWORD);
    row.mustChangePassword = false;
    await row.save();

    for (const identifier of ['9876500003', '9876500999']) {
      await assert.rejects(
        () => verifyClientOnePin({ identifier, password: CLIENT_ONE_RETIRED_PASSWORD }),
        { code: 'STARTING_PASSWORD_BLOCKED' },
      );
    }
    // A session opened with it before the update cannot set a new password either.
    await assert.rejects(
      () => changeClientOnePassword(row, {
        currentPassword: CLIENT_ONE_RETIRED_PASSWORD, newPassword: 'new-secret-1',
      }),
      { code: 'PIN_REQUIRED' },
    );

    const { member } = await verifyClientOnePin({ identifier: '9876500003', pin: created.pin });
    const saved = await ClientOneMember.findOne({ _id: member._id });
    assert.equal(saved.passwordHash, '');
    assert.equal(saved.mustChangePassword, true);

    const asRetired = { fullName: 'X', mobile: '9876500004', designation: 'Zonal', password: CLIENT_ONE_RETIRED_PASSWORD };
    await assert.rejects(
      () => createMember(access, { access, member: null, isPreview: false }, asRetired),
      { code: 'VALIDATION_ERROR' },
    );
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
  });

  it('asks an existing SPOC without a password to choose one', async () => {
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
    assert.equal(row.passwordHash, '');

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
