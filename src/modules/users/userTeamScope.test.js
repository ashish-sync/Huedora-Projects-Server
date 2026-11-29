import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isTeamLeaderUser,
  requiresTeamDataScope,
  assertActorMayManageTeamMember,
} from './userTeamScope.js';
import { AppError } from '../../utils/helpers.js';

test('isTeamLeaderUser matches designation and excludes Super Admin', () => {
  assert.equal(isTeamLeaderUser({ designation: 'Team Leader', systemRole: 'Admin' }), true);
  assert.equal(isTeamLeaderUser({ designation: 'Team Leader', systemRole: 'Super Admin' }), false);
  assert.equal(isTeamLeaderUser({ designation: 'Ops. Manager', systemRole: 'Admin' }), false);
  assert.equal(requiresTeamDataScope({ designation: 'Team Leader', systemRole: 'Admin' }), true);
  assert.equal(requiresTeamDataScope({ designation: 'Business Head', systemRole: 'Super Admin' }), false);
});

test('assertActorMayManageTeamMember allows self and blocks outsiders for Team Leaders', async () => {
  const leader = { _id: 'tl-1', designation: 'Team Leader', systemRole: 'Admin' };
  await assertActorMayManageTeamMember(leader, 'tl-1');

  let blocked = false;
  try {
    await assertActorMayManageTeamMember(leader, 'outsider-99');
  } catch (err) {
    blocked = err instanceof AppError && err.status === 403;
  }
  assert.equal(blocked, true);

  // Super Admin / non-TL: no team restriction
  await assertActorMayManageTeamMember(
    { _id: 'sa-1', designation: 'Business Head', systemRole: 'Super Admin' },
    'anyone',
  );
});
