import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAssignedUserEmails,
  applyClientScopeToFilter,
  applyClientScopeToIdField,
  filterRowsByCampClientScope,
  isClientIdInScope,
  isClientMasterInScope,
  isHealthcareCampCoordinator,
  requiresCampProgramScope,
  resolveCampClientScope,
  assertCampClientAccess,
} from './campOps.clientAccess.js';
import {
  campMatchesProgramAssignment,
  resolveAssignedUserEmailsFromRecords,
  programAssignmentsForAssignedUser,
  applyAssignedUserAssignmentsToFilter,
  buildOpsBoardFilterCatalog,
} from './clientMaster.programScope.js';
import { CampOpsClientMaster } from './campOps.model.js';
import { PERMISSIONS } from '../../config/constants.js';
import { AppError } from '../../utils/helpers.js';

test('isHealthcareCampCoordinator matches designation or Camp Coordinator role', () => {
  assert.equal(isHealthcareCampCoordinator({ designation: 'Healthcare Camp Coordinator' }), true);
  assert.equal(isHealthcareCampCoordinator({ roleIds: [{ name: 'Camp Coordinator' }] }), true);
  assert.equal(isHealthcareCampCoordinator({
    designation: 'Manager',
    roleIds: [{ name: 'Approver', permissions: [PERMISSIONS.CAMPS_APPROVE] }],
  }), false);
});

test('requiresCampProgramScope covers everyone but Super Admin', () => {
  assert.equal(requiresCampProgramScope({ systemRole: 'User' }), true);
  assert.equal(requiresCampProgramScope({ designation: 'Data Analyst' }), true);
  assert.equal(requiresCampProgramScope({ designation: 'Healthcare Camp Coordinator' }), true);
  assert.equal(requiresCampProgramScope({ systemRole: 'Admin' }), true);
  assert.equal(requiresCampProgramScope({ systemRole: 'Super Admin' }), false);
});

test('parseAssignedUserEmails normalizes and dedupes', () => {
  assert.deepEqual(
    parseAssignedUserEmails('Ops@Client.com; ops@client.com\nuser@client.in'),
    ['ops@client.com', 'user@client.in'],
  );
});

test('applyClientScopeToFilter restricts to assigned clientIds', () => {
  const scoped = [{ clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', programName: 'Ortho', campName: 'BMD' }];
  assert.deepEqual(
    applyClientScopeToFilter({ isDeleted: false }, scoped),
    { isDeleted: false, clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa' },
  );
  assert.equal(
    applyClientScopeToFilter({ isDeleted: false, clientId: 'cccccccccccccccccccccccc' }, scoped).clientId,
    '__none__',
  );
  assert.deepEqual(
    applyClientScopeToFilter({ isDeleted: false, clientId: 'AAAAAAAAAAAAAAAAaaaaaaaa' }, scoped),
    { isDeleted: false, clientId: 'AAAAAAAAAAAAAAAAaaaaaaaa' },
  );
  assert.equal(applyClientScopeToFilter({ isDeleted: false }, []).clientId, '__none__');
  assert.deepEqual(applyClientScopeToFilter({ isDeleted: false }, null), { isDeleted: false });
});

test('applyClientScopeToIdField scopes brand _id lists', () => {
  const scoped = [{ clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', programName: 'Ortho', campName: 'BMD' }];
  assert.deepEqual(
    applyClientScopeToIdField({ isDeleted: false }, scoped, '_id'),
    { isDeleted: false, _id: 'aaaaaaaaaaaaaaaaaaaaaaaa' },
  );
});

test('isClientIdInScope compares hex ids case-insensitively', () => {
  const scoped = [{ clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', programName: 'Ortho', campName: 'BMD' }];
  assert.equal(isClientIdInScope(null, 'anything'), true);
  assert.equal(isClientIdInScope(scoped, 'AAAAAAAAAAAAAAAAaaaaaaaa'), true);
  assert.equal(isClientIdInScope(scoped, 'bbbbbbbbbbbbbbbbbbbbbbbb'), false);
});

test('isClientMasterInScope matches client + division + method', () => {
  const scoped = [{ clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', programName: 'Ortho', campName: 'BMD' }];
  assert.equal(isClientMasterInScope(scoped, {
    clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    programName: 'Ortho',
    campName: 'BMD',
  }), true);
  assert.equal(isClientMasterInScope(scoped, {
    clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    programName: 'Cardio',
    campName: 'BMD',
  }), false);
});

test('filterRowsByCampClientScope drops camps outside assigned programs', () => {
  const scoped = [{ clientId: 'abc', programName: 'Ortho', campName: 'BMD' }];
  const rows = [
    { clientId: 'abc', campaignType: 'Ortho', campaignName: 'BMD' },
    { clientId: 'abc', campaignType: 'Ortho', campaignName: 'Screening' },
  ];
  const out = filterRowsByCampClientScope(rows, scoped, { camp: true });
  assert.equal(out.length, 1);
  assert.equal(out[0].campaignName, 'BMD');
});

test('campMatchesProgramAssignment matches camp division and method', () => {
  assert.equal(campMatchesProgramAssignment({
    clientId: 'abc',
    campaignType: 'Ortho',
    campaignName: 'BMD',
  }, {
    clientId: 'abc',
    programName: 'Ortho',
    campName: 'BMD',
  }), true);
  assert.equal(campMatchesProgramAssignment({
    clientId: 'abc',
    campaignType: 'Ortho',
    campaignName: 'Screening',
  }, {
    clientId: 'abc',
    programName: 'Ortho',
    campName: 'BMD',
  }), false);
});

test('resolveAssignedUserEmailsFromRecords unions emails for exact program scope', () => {
  assert.deepEqual(resolveAssignedUserEmailsFromRecords([
    {
      programName: 'Ortho',
      campName: 'BMD',
      assignedUserEmails: ['ops@client.com'],
      isActive: true,
    },
    {
      programName: 'Ortho',
      campName: 'BMD',
      assignedUserEmails: ['ops@client.com', 'user@client.in'],
      isActive: true,
    },
  ], { programName: 'Ortho', campName: 'BMD' }), ['ops@client.com', 'user@client.in']);
});

test('resolveCampClientScope scopes listed Healthcare Camp Coordinators to client + division + method', async (t) => {
  const suffix = Date.now();
  const assignedEmail = `assigned-${suffix}@client.test`;
  const clientId = `aaaaaaaaaaaaaaaaaaaa${String(suffix).slice(-4)}`.slice(0, 24);
  const master = await CampOpsClientMaster.create({
    clientId,
    clientName: `Scoped Client ${suffix}`,
    programName: 'Ortho',
    campName: 'BMD',
    assignedUserEmails: [assignedEmail],
  });
  t.after(async () => {
    master.isDeleted = true;
    master.deletedAt = new Date().toISOString();
    await master.save();
  });

  const scoped = await resolveCampClientScope({
    email: assignedEmail.toUpperCase(),
    designation: 'Healthcare Camp Coordinator',
    roleIds: [{ name: 'Camp Coordinator', permissions: [PERMISSIONS.CAMPS_APPROVE] }],
  });
  assert.ok(Array.isArray(scoped));
  assert.equal(scoped.length, 1);
  assert.equal(isClientIdInScope(scoped, clientId), true);
  assert.equal(isClientMasterInScope(scoped, master.toObject()), true);

  await assert.rejects(
    () => assertCampClientAccess(
      {
        email: assignedEmail,
        designation: 'Healthcare Camp Coordinator',
        roleIds: [{ name: 'Camp Coordinator' }],
      },
      { clientId, campaignType: 'Cardio', campaignName: 'BMD' },
    ),
    (err) => err instanceof AppError && err.status === 403,
  );

  await assertCampClientAccess(
    {
      email: assignedEmail,
      designation: 'Healthcare Camp Coordinator',
      roleIds: [{ name: 'Camp Coordinator' }],
    },
    { clientId, campaignType: 'Ortho', campaignName: 'BMD' },
  );
});

test('resolveCampClientScope scopes Team Leaders to programmes assigned to their team', async (t) => {
  const { User } = await import('../users/user.model.js');
  const suffix = Date.now();
  const leaderEmail = `tl-${suffix}@client.test`;
  const reportEmail = `rep-${suffix}@client.test`;
  const outsiderEmail = `out-${suffix}@client.test`;
  const clientId = `bbbbbbbbbbbbbbbbbbbb${String(suffix).slice(-4)}`.slice(0, 24);

  const leader = await User.create({
    email: leaderEmail,
    fullName: 'Team Leader Test',
    username: `tl${suffix}`,
    designation: 'Team Leader',
    systemRole: 'Admin',
    passwordHash: 'x',
    isActive: true,
  });
  const report = await User.create({
    email: reportEmail,
    fullName: 'Report Test',
    username: `rep${suffix}`,
    designation: 'Healthcare Camp Coordinator',
    systemRole: 'User',
    reportingManagerId: leader._id,
    passwordHash: 'x',
    isActive: true,
  });
  const teamMaster = await CampOpsClientMaster.create({
    clientId,
    clientName: `TL Client ${suffix}`,
    programName: 'Cardio',
    campName: 'BMD',
    assignedUserEmails: [reportEmail],
  });
  const otherMaster = await CampOpsClientMaster.create({
    clientId: `cccccccccccccccccccc${String(suffix).slice(-4)}`.slice(0, 24),
    clientName: `Other Client ${suffix}`,
    programName: 'Ortho',
    campName: 'BMD',
    assignedUserEmails: [outsiderEmail],
  });

  t.after(async () => {
    for (const row of [teamMaster, otherMaster]) {
      row.isDeleted = true;
      row.deletedAt = new Date().toISOString();
      await row.save();
    }
    for (const row of [leader, report]) {
      row.isDeleted = true;
      row.isActive = false;
      await row.save();
    }
  });

  const scoped = await resolveCampClientScope(leader);
  assert.ok(Array.isArray(scoped));
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].programName, 'Cardio');
  assert.equal(String(scoped[0].clientId), String(clientId));
});

test('a reporting manager sees their team\'s programmes without being assigned, whatever their designation', async (t) => {
  const { User } = await import('../users/user.model.js');
  const { moveReportsUp } = await import('../users/user.hierarchy.js');
  const suffix = Date.now();
  const rows = [];
  const person = async (name, designation, reportingManagerId = null) => {
    const row = await User.create({
      email: `${name}-${suffix}@tylo.test`, fullName: name, username: `${name}${suffix}`, designation, systemRole: 'User', reportingManagerId, passwordHash: 'x', isActive: true,
    });
    rows.push(row);
    return row;
  };
  const program = async (letter, programName, owner) => {
    const row = await CampOpsClientMaster.create({
      clientId: `${letter.repeat(16)}${String(suffix).slice(-8)}`, clientName: `${programName} ${suffix}`, programName, campName: 'BMD', assignedUserEmails: [owner.email],
    });
    rows.push(row);
    return row;
  };
  t.after(async () => {
    for (const row of rows) {
      row.isDeleted = true;
      await row.save();
    }
  });
  // Ramesh > Anita > head > leader > ... > top: every level sees his camps, whatever the designation
  let above = null;
  const chain = [];
  for (let level = 20; level > 0; level -= 1) {
    above = await person(`level${level}`, ['Team Leader', 'Data Analyst', 'Business Head', ''][level % 4], above?._id || null);
    chain.push(above);
  }
  const head = await person('head', 'Operations Manager', above._id);
  const anita = await person('anita', 'Operations Manager', head._id);
  const ramesh = await person('ramesh', 'Healthcare Camp Coordinator', anita._id);
  const outsider = await person('outsider', 'Healthcare Camp Coordinator');
  const cardio = await program('d', 'Cardio', ramesh);
  await program('e', 'Ortho', outsider);
  const seen = async (user) => (await resolveCampClientScope(user)).map((row) => row.programName).sort().join();

  assert.equal(await seen(ramesh), 'Cardio');
  assert.equal(await seen(anita), 'Cardio', 'not assigned herself');
  assert.equal(await seen(head), 'Cardio', 'and the manager above her');
  for (const manager of chain) assert.equal(await seen(manager), 'Cardio', `${manager.fullName} (${manager.designation || 'no designation'})`);
  assert.equal(await seen(outsider), 'Ortho', 'nobody else\'s team');
  await assertCampClientAccess(anita, { clientId: cardio.clientId, campaignType: 'Cardio', campaignName: 'BMD' });

  await program('f', 'Neuro', anita);
  assert.equal(await seen(anita), 'Cardio,Neuro', 'her own as well');
  assert.equal(await seen(ramesh), 'Cardio', 'never upwards');

  await moveReportsUp(anita);
  assert.equal(await seen(anita), 'Neuro', 'gone once he no longer reports to her');
  for (const manager of chain) assert.match(await seen(manager), /Cardio/, 'those above her still see it');
});

test('only Super Admin is unrestricted; an Admin sees assigned and team programmes', async (t) => {
  const suffix = Date.now();
  const master = await CampOpsClientMaster.create({
    clientId: `ccccccccccccccc${String(suffix).slice(-8)}`.slice(0, 24),
    clientName: `Other Client ${suffix}`,
    programName: 'Ortho',
    campName: 'BMD',
    assignedUserEmails: [`someone-${suffix}@client.test`],
  });
  t.after(async () => {
    master.isDeleted = true;
    master.deletedAt = new Date().toISOString();
    await master.save();
  });

  const adminScope = await resolveCampClientScope({
    email: `admin-${suffix}@tylo.test`,
    systemRole: 'Admin',
    designation: 'Operations Leader',
    roleIds: [{ name: 'Admin', permissions: [PERMISSIONS.ALL] }],
  });
  assert.deepEqual(adminScope, []);

  const superAdminScope = await resolveCampClientScope({
    email: `super-${suffix}@tylo.test`,
    systemRole: 'Super Admin',
    designation: 'Business Head',
    roleIds: [{ name: 'Admin', permissions: [PERMISSIONS.ALL] }],
  });
  assert.equal(superAdminScope, null);
});

test('resolveCampClientScope scopes System role User to assigned programmes', async (t) => {
  const suffix = Date.now();
  const assignedEmail = `user-${suffix}@client.test`;
  const clientId = `bbbbbbbbbbbbbbbbbbbb${String(suffix).slice(-4)}`.slice(0, 24);
  const master = await CampOpsClientMaster.create({
    clientId,
    clientName: `User Scoped Client ${suffix}`,
    programName: 'Oncology',
    campName: 'BMD',
    assignedUserEmails: [assignedEmail],
  });
  t.after(async () => {
    master.isDeleted = true;
    master.deletedAt = new Date().toISOString();
    await master.save();
  });

  const scoped = await resolveCampClientScope({
    email: assignedEmail,
    systemRole: 'User',
    designation: 'Data Analyst',
    roleIds: [{ name: 'Viewer', permissions: [PERMISSIONS.CAMPS_READ] }],
  });
  assert.ok(Array.isArray(scoped));
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].programName, 'Oncology');
  assert.equal(scoped[0].campName, 'BMD');
  assert.equal(isClientIdInScope(scoped, clientId), true);

  const unassigned = await resolveCampClientScope({
    email: `other-${suffix}@client.test`,
    systemRole: 'User',
    designation: 'Individual Contributor',
    roleIds: [{ name: 'Viewer', permissions: [PERMISSIONS.CAMPS_READ] }],
  });
  assert.ok(Array.isArray(unassigned));
  assert.equal(unassigned.length, 0);
});

test('resolveCampClientScope hides camps from unassigned Healthcare Camp Coordinators', async (t) => {
  const suffix = Date.now();
  const master = await CampOpsClientMaster.create({
    clientId: `ddddddddddddddd${String(suffix).slice(-8)}`.slice(0, 24),
    clientName: `Hidden Client ${suffix}`,
    programName: 'Ortho',
    campName: 'BMD',
    assignedUserEmails: [`owner-${suffix}@client.test`],
  });
  t.after(async () => {
    master.isDeleted = true;
    master.deletedAt = new Date().toISOString();
    await master.save();
  });

  const scope = await resolveCampClientScope({
    email: `coord-${suffix}@client.test`,
    designation: 'Healthcare Camp Coordinator',
    roleIds: [{ name: 'Camp Coordinator', permissions: [PERMISSIONS.CAMPS_READ] }],
  });
  assert.ok(Array.isArray(scope));
  assert.equal(scope.length, 0);
});

test('programAssignmentsForAssignedUser maps Client Master emails to camp program scopes', () => {
  const records = [
    {
      clientId: 'client-1',
      programName: 'Oncology',
      campName: 'BMD',
      assignedUserEmails: ['ops@tylo.test', 'lead@tylo.test'],
      isActive: true,
    },
    {
      clientId: 'client-1',
      programName: 'Cardio',
      campName: 'Dietician',
      assignedUserEmails: ['ops@tylo.test'],
      isActive: true,
    },
    {
      clientId: 'client-2',
      programName: 'Oncology',
      campName: 'BMD',
      assignedUserEmails: ['ops@tylo.test'],
      isActive: true,
    },
  ];

  assert.equal(programAssignmentsForAssignedUser(records, {}), null);
  assert.deepEqual(
    programAssignmentsForAssignedUser(records, { email: 'ops@tylo.test', clientId: 'client-1' }),
    [
      { clientId: 'client-1', programName: 'Oncology', campName: 'BMD' },
      { clientId: 'client-1', programName: 'Cardio', campName: 'Dietician' },
    ],
  );
  assert.deepEqual(
    programAssignmentsForAssignedUser(records, {
      email: 'ops@tylo.test',
      clientId: 'client-1',
      programName: 'Oncology',
      campName: 'BMD',
    }),
    [{ clientId: 'client-1', programName: 'Oncology', campName: 'BMD' }],
  );
  assert.deepEqual(
    programAssignmentsForAssignedUser(records, { email: 'missing@tylo.test', clientId: 'client-1' }),
    [],
  );
});

test('buildOpsBoardFilterCatalog cascades method → division → client and lists assigned users independently', () => {
  const catalog = buildOpsBoardFilterCatalog([
    {
      clientId: 'client-1',
      clientName: 'Acme',
      programName: 'Oncology',
      campName: 'BMD',
      assignedUserEmails: ['ops@tylo.test'],
      isActive: true,
    },
    {
      clientId: 'client-2',
      clientName: 'Beta',
      programName: 'Cardio',
      campName: 'Dietician',
      assignedUserEmails: ['lead@tylo.test'],
      isActive: true,
    },
  ], {
    clients: [
      { _id: 'client-1', name: 'Acme' },
      { _id: 'client-2', name: 'Beta' },
    ],
    users: [
      { email: 'ops@tylo.test', fullName: 'Ops User' },
      { email: 'lead@tylo.test', fullName: 'Lead User' },
    ],
  });

  assert.deepEqual(catalog.methods, ['BMD', 'Dietician']);
  assert.deepEqual(catalog.divisionsByMethod.BMD, ['Oncology']);
  assert.deepEqual(catalog.clientsByMethod.BMD, [{ _id: 'client-1', name: 'Acme' }]);
  assert.deepEqual(catalog.clientsByMethodDivision.BMD.Oncology, [{ _id: 'client-1', name: 'Acme' }]);
  assert.deepEqual(catalog.assignedUsers.map((user) => user.email).sort(), [
    'lead@tylo.test',
    'ops@tylo.test',
  ]);
});

test('applyAssignedUserAssignmentsToFilter scopes camps to assigned programs', () => {
  assert.deepEqual(
    applyAssignedUserAssignmentsToFilter({ isDeleted: false }, null),
    { isDeleted: false },
  );
  assert.equal(
    applyAssignedUserAssignmentsToFilter({ isDeleted: false }, [])._id,
    '__none__',
  );
  const next = applyAssignedUserAssignmentsToFilter(
    { isDeleted: false, clientId: 'client-1' },
    [{ clientId: 'client-1', programName: 'Oncology', campName: 'BMD' }],
  );
  assert.deepEqual(next.$and[0].$or, [
    { clientId: 'client-1', campaignType: 'Oncology', campaignName: 'BMD' },
  ]);
});
