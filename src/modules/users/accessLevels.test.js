import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tylo-access-levels-'));
process.env.DATA_DIR = dir;
const { configurePersistence } = await import('../../store/persistence.js');
configurePersistence({ backend: 'file', dataDirectory: dir });
const { ROLE_PERMISSIONS } = await import('../../config/constants.js');
const { Role } = await import('./role.model.js');
const { User } = await import('./user.model.js');
const { consolidateLegacyRoles } = await import('./role.consolidation.js');
const { applyDesignationAccessRoles } = await import('./designationAccess.js');
const { keepCampOneAccess, separateMasterOneAccess, withMasterOnePermissions } = await import('./accessLevels.migration.js');
const { MODULE_ACCESS_CATALOG } = await import('./permission.catalog.js');

const roles = {};
const person = (name, fields) => User.create({ fullName: name, email: `${name}@d.test`, isActive: true, ...fields });
const restart = async () => {
  await consolidateLegacyRoles();
  await applyDesignationAccessRoles(User, Role);
  await separateMasterOneAccess();
  await keepCampOneAccess();
};
const access = async (name) => {
  const user = await User.findOne({ email: `${name}@d.test` });
  return { roles: user.roleIds.map(String), granted: [...user.grantedPermissions].sort() };
};

before(async () => {
  for (const [name, permissions] of Object.entries({
    ...ROLE_PERMISSIONS,
    AssetManager: ['assets:read'],
    'Stores team': ['logistics:write'],
  })) {
    roles[name] = String((await Role.create({ name, permissions }))._id);
  }
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a restart leaves roles and hand-picked access as they were set', async () => {
  await person('coordinator', { roleIds: [roles['Camp Coordinator']] });
  await person('custom', { roleIds: [roles['Stores team']] });
  await person('picked', { designation: 'Camp Coordinator', grantedPermissions: ['asset-requests:request'] });
  await person('campViewer', { systemRole: 'User', roleIds: [roles.Viewer] });
  await person('campPicked', { systemRole: 'User', grantedPermissions: ['camps:read'] });
  await person('nothing', { systemRole: 'User' });
  await person('retired', { roleIds: [roles.AssetManager] });
  await restart();
  await restart();
  assert.deepEqual((await access('coordinator')).roles, [roles['Camp Coordinator']]);
  assert.deepEqual((await access('custom')).roles, [roles['Stores team']]);
  assert.deepEqual(await access('picked'), { roles: [], granted: ['asset-requests:request'] });
  assert.deepEqual((await access('nothing')).roles, []);
  assert.deepEqual((await access('retired')).roles, [roles.Editor]);
  assert.ok((await Role.findOne({ name: 'Stores team' })).permissions.includes('masters:products:write'));
});

test('Camp One: whoever could open it keeps everything they could do, once', async () => {
  const camps = ['camps:approve', 'camps:read', 'camps:request'];
  assert.deepEqual((await access('campViewer')).granted, ['camps:approve', 'camps:request']);
  assert.deepEqual((await access('campPicked')).granted, camps);
  assert.deepEqual((await access('nothing')).granted, []);
  assert.equal((await Role.findOne({ name: 'Viewer' })).permissions.includes('camps:approve'), false);
  await User.updateOne({ email: 'campPicked@d.test' }, { $set: { grantedPermissions: ['camps:read'] } });
  await person('newViewer', { systemRole: 'User', roleIds: [roles.Viewer] });
  await restart();
  assert.deepEqual((await access('campPicked')).granted, ['camps:read']);
  assert.deepEqual((await access('newViewer')).granted, []);
});

test('access taken away after the change does not come back on a restart', async () => {
  await person('movement', { grantedPermissions: ['logistics:read', 'logistics:write'] });
  await restart();
  assert.deepEqual((await access('movement')).granted, ['logistics:read', 'logistics:write']);
});

test('old access maps to the same Master One access, no more', () => {
  const added = (...keys) => withMasterOnePermissions(keys).filter((k) => !keys.includes(k)).sort();
  assert.deepEqual(added('logistics:read'), ['masters:products:read']);
  assert.deepEqual(added('agreements:write'), ['masters:people:read', 'masters:people:write']);
  assert.deepEqual(added('assets:write', 'camps:read'), []);
  assert.deepEqual(added('*'), []);
});

test('no module shares View, Request or Edit with another module', () => {
  const seen = new Map();
  for (const module of MODULE_ACCESS_CATALOG) {
    for (const action of ['view', 'request', 'add']) {
      for (const key of module.actions[action] || []) {
        assert.ok(!seen.has(key) || seen.get(key) === module.id, `${key} is in ${seen.get(key)} and ${module.id}`);
        seen.set(key, module.id);
      }
    }
  }
});
