import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendClientNameHistory,
  applyLiveClientName,
  applyLiveClientNamesToRows,
  buildLiveClientNameById,
  normalizeClientId,
  resolveClientIdFromLegacyName,
  propagateClientRename,
} from './clientMaster.liveResolve.js';

test('buildLiveClientNameById maps permanent ids to live names', () => {
  const map = buildLiveClientNameById([
    { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Acme Pharma' },
    { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'Beta Labs' },
  ]);
  assert.equal(map.get('aaaaaaaaaaaaaaaaaaaaaaaa'), 'Acme Pharma');
  assert.equal(map.get('bbbbbbbbbbbbbbbbbbbbbbbb'), 'Beta Labs');
});

test('applyLiveClientName overlays live name when clientId present', () => {
  const map = buildLiveClientNameById([{ _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'New Brand' }]);
  const row = { clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', clientName: 'Old Brand' };
  applyLiveClientName(row, map);
  assert.equal(row.clientName, 'New Brand');
});

test('applyLiveClientName leaves name-only legacy rows unchanged', () => {
  const map = buildLiveClientNameById([{ _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'New Brand' }]);
  const row = { clientId: null, clientName: 'Orphan Name' };
  applyLiveClientName(row, map);
  assert.equal(row.clientName, 'Orphan Name');
});

test('resolveClientIdFromLegacyName matches current and previous names uniquely', () => {
  const clients = [
    {
      _id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      name: 'New Brand',
      nameHistory: [{ name: 'Old Brand', renamedTo: 'New Brand' }],
    },
    { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'Other Co', nameHistory: [] },
  ];
  assert.equal(
    resolveClientIdFromLegacyName('Old Brand', clients),
    normalizeClientId('aaaaaaaaaaaaaaaaaaaaaaaa'),
  );
  assert.equal(
    resolveClientIdFromLegacyName('New Brand', clients),
    normalizeClientId('aaaaaaaaaaaaaaaaaaaaaaaa'),
  );
  assert.equal(resolveClientIdFromLegacyName('Missing', clients), null);
});

test('resolveClientIdFromLegacyName returns null when ambiguous', () => {
  const clients = [
    { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Shared', nameHistory: [] },
    { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'Other', nameHistory: [{ name: 'Shared' }] },
  ];
  assert.equal(resolveClientIdFromLegacyName('Shared', clients), null);
});

test('appendClientNameHistory records old→new with actor metadata', () => {
  const client = { name: 'New', nameHistory: [] };
  const ok = appendClientNameHistory(client, {
    previousName: 'Old',
    nextName: 'New',
    actorId: 'u1',
    actorEmail: 'Ops@Tylo.Local',
    at: '2026-12-01T12:00:00.000Z',
  });
  assert.equal(ok, true);
  assert.equal(client.nameHistory.length, 1);
  assert.deepEqual(client.nameHistory[0], {
    name: 'Old',
    renamedTo: 'New',
    renamedAt: '2026-12-01T12:00:00.000Z',
    renamedById: 'u1',
    renamedByEmail: 'ops@tylo.local',
  });
  assert.equal(appendClientNameHistory(client, { previousName: 'Same', nextName: 'Same' }), false);
});

test('propagateClientRename updates operational caches and skips unchanged', async () => {
  const saved = [];
  function makeDoc(fields) {
    return {
      ...fields,
      async save() {
        saved.push({ ...this });
      },
    };
  }
  const masters = [
    makeDoc({ clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', clientName: 'Old' }),
    makeDoc({ clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', clientName: 'New' }),
  ];
  const camps = [
    makeDoc({ clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', clientName: 'Old' }),
  ];
  const models = {
    CampOpsClientMaster: {
      find: async () => masters,
    },
    CampOpsCamp: {
      find: async () => camps,
    },
    CampOpsCampaign: {
      find: async () => [],
    },
    ClientOneAccess: {
      find: async () => [
        makeDoc({ clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', clientName: 'Old' }),
      ],
    },
    LogisticsUsageEntry: {
      find: async () => [
        makeDoc({ clientName: 'Old' }),
      ],
    },
    AssetRequest: {
      find: async () => [
        makeDoc({ clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', clientName: 'Old', isDeleted: false }),
      ],
    },
  };

  const counts = await propagateClientRename({
    clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    previousName: 'Old',
    nextName: 'New',
    models,
  });

  assert.equal(counts.clientMasters, 1);
  assert.equal(counts.camps, 1);
  assert.equal(counts.clientOneAccess, 1);
  assert.equal(counts.logisticsUsage, 1);
  assert.equal(counts.assetRequests, 1);
  assert.equal(masters[0].clientName, 'New');
  assert.equal(camps[0].clientName, 'New');
});

test('applyLiveClientNamesToRows batch updates export-ready rows', () => {
  const map = buildLiveClientNameById([{ _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Live' }]);
  const rows = [
    { clientId: 'aaaaaaaaaaaaaaaaaaaaaaaa', clientName: 'Stale' },
    { clientId: '', clientName: 'Legacy Only' },
  ];
  applyLiveClientNamesToRows(rows, map);
  assert.equal(rows[0].clientName, 'Live');
  assert.equal(rows[1].clientName, 'Legacy Only');
});
