/**
 * One-time steps that move people onto separate access levels without changing what they can do.
 *
 * Master One used to borrow Movement One and Document One permissions. It now has its own.
 * This gives everyone the new permissions that match what they could already do, once, so
 * nobody gains or loses access. A Super Admin can then change each module on its own.
 */
import { defineCollection } from '../../store/filedb.js';
import { PERMISSIONS as P } from '../../config/constants.js';
import { Role } from './role.model.js';
import { resolveSystemRole, userIsSuperAdmin } from './systemRole.js';
import { collectUserPermissions } from './userAccess.js';
import { User } from './user.model.js';

export const AccessUpgrade = defineCollection('access_upgrades', { name: '', doneAt: '', updated: 0 });
export const MASTER_ONE_UPGRADE = 'master-one-own-permissions';
export const CAMP_ONE_UPGRADE = 'camp-one-follows-access-control';

const EQUIVALENTS = [
  [P.MASTERS_PRODUCTS_READ, [P.LOGISTICS_READ, P.LOGISTICS_WRITE, P.LOGISTICS_MASTER]],
  [P.MASTERS_PRODUCTS_WRITE, [P.LOGISTICS_WRITE, P.LOGISTICS_MASTER]],
  [P.MASTERS_PEOPLE_READ, [P.AGREEMENTS_READ, P.AGREEMENTS_WRITE]],
  [P.MASTERS_PEOPLE_WRITE, [P.AGREEMENTS_WRITE]],
];

/** The same access, written with Master One's own permissions added. */
export function withMasterOnePermissions(permissions = []) {
  const held = new Set(permissions || []);
  if (held.has(P.ALL)) return [...held];
  const added = EQUIVALENTS.filter(([, from]) => from.some((key) => held.has(key))).map(([key]) => key);
  return [...new Set([...held, ...added])];
}

/** Runs each step once. Running it again would give back access that was later taken away. */
async function once(name, step) {
  if (await AccessUpgrade.findOne({ name })) return 0;
  const updated = await step();
  await AccessUpgrade.create({ name, doneAt: new Date().toISOString(), updated });
  console.log(`[access] ${name}: ${updated} role(s) and user(s) kept their access`);
  return updated;
}

export const separateMasterOneAccess = () => once(MASTER_ONE_UPGRADE, async () => {
  let updated = 0;
  const upgrade = async (row, field) => {
    const before = row[field] || [];
    const after = withMasterOnePermissions(before);
    if (after.length === before.length) return;
    row[field] = after;
    await row.save();
    updated += 1;
  };
  for (const role of await Role.find({})) await upgrade(role, 'permissions');
  for (const user of await User.find({})) await upgrade(user, 'grantedPermissions');
  return updated;
});

const CAMP_LEVELS = [P.CAMPS_READ, P.CAMPS_REQUEST, P.CAMPS_APPROVE];

/**
 * Any one Camp One tick used to open everything in Camp One. Each person who had one gets all three,
 * on the person and not on their role, so a Viewer added later really is view only.
 */
export const keepCampOneAccess = () => once(CAMP_ONE_UPGRADE, async () => {
  let updated = 0;
  for (const user of await User.find({}).populate('roleIds')) {
    if (userIsSuperAdmin(user) || !resolveSystemRole(user)) continue;
    const held = collectUserPermissions(user);
    if (held.has(P.ALL) || !CAMP_LEVELS.some((key) => held.has(key))) continue;
    const missing = CAMP_LEVELS.filter((key) => !held.has(key));
    if (!missing.length) continue;
    await User.updateOne(
      { _id: user._id },
      { $set: { grantedPermissions: [...(user.grantedPermissions || []), ...missing] } },
    );
    updated += 1;
  }
  return updated;
});
