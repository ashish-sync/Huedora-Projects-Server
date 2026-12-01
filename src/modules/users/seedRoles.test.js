import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { planSystemRoleSeed, shouldApplyDesignationRoleIds } from './seedRoles.js';

describe('seedRoles (RBAC-08 / W0.6)', () => {
  it('creates missing system roles from template', () => {
    const plan = planSystemRoleSeed(null, 'Editor', ['finance:write', 'assets:read']);
    assert.deepEqual(plan.create.permissions, ['finance:write', 'assets:read']);
    assert.equal(plan.create.isSystem, true);
  });

  it('does not overwrite Camp Coordinator / Editor custom permissions', () => {
    assert.equal(
      planSystemRoleSeed(
        { name: 'Camp Coordinator', permissions: ['camps:read', 'custom:x'], isSystem: true, isDeleted: false },
        'Camp Coordinator',
        ['camps:read', 'camps:request', 'finance:write']
      ),
      null
    );
    assert.equal(
      planSystemRoleSeed(
        { name: 'Editor', permissions: ['assets:read'], isSystem: true, isDeleted: false },
        'Editor',
        ['assets:read', 'finance:pay']
      ),
      null
    );
  });

  it('repairs soft-deleted system role metadata without wiping permissions', () => {
    const plan = planSystemRoleSeed(
      { name: 'Viewer', permissions: ['assets:read'], isSystem: false, isDeleted: true },
      'Viewer',
      ['assets:read', 'camps:read']
    );
    assert.deepEqual(plan.patch, { isDeleted: false, isSystem: true });
    assert.equal(plan.patch.permissions, undefined);
  });

  it('restores Admin * if missing', () => {
    const plan = planSystemRoleSeed(
      { name: 'Admin', permissions: ['users:read'], isSystem: true, isDeleted: false },
      'Admin',
      ['*']
    );
    assert.deepEqual(plan.patch.permissions, ['*']);
  });

  it('applies designation roleIds only when user has none', () => {
    assert.equal(shouldApplyDesignationRoleIds([]), true);
    assert.equal(shouldApplyDesignationRoleIds(null), true);
    assert.equal(shouldApplyDesignationRoleIds(['role-a']), false);
    assert.equal(shouldApplyDesignationRoleIds([{ _id: 'role-a' }]), false);
  });
});
